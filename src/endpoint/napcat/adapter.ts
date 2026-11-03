import {
  detectNapCat,
  describeStage,
  ensureOurClient,
  listAccounts,
  readWebuiInfo,
  type NapCatStage,
} from './setup.ts';
import {
  createNapCatProcess,
  readQrcodeDataUrl,
  type LoginPhase,
  type NapCatProcess,
  type NapCatProcessStatus,
} from './process.ts';
import type {
  Capabilities,
  ConfigureResult,
  EndpointAdapter,
  EndpointStatusView,
  ProcessView,
  StageView,
} from '../types.ts';

/**
 * 把 setup.ts / process.ts 的纯函数组装成「协议端」接缝的实现（EndpointAdapter）。
 *
 * 分开的原因：setup.ts 与 process.ts 只做文件系统与进程操作、可脱离 HTTP 单测；
 * 这里负责把「配置状态」「进程状态」「连接状态」三份信息串成一个对外视图，
 * 并把 NapCat 自己的字段名与状态枚举翻译成接缝的通用形状。
 */
export interface CreateNapCatSetupOptions {
  /** 本程序等待 NapCat 连接的地址，如 ws://127.0.0.1:16700 */
  targetUrl: string;
  /** 与 NapCat 侧共享的 token */
  token: string;
  /** 用户手工指定的安装路径（配置项），null 表示自动探测 */
  userProvidedDir: string | null;
  /** 当前 OneBot 服务端是否已有连接；由 main 从状态收集器读 */
  isConnected: () => boolean;
  /** 快登 QQ 号，可选 */
  quickLoginQq?: string | null;
}

/**
 * 阶段 → 面板要显示的东西。
 * 加一个协议端就是新增一张这样的表，面板不需要任何改动。
 */
const STAGES: Record<NapCatStage, StageView> = {
  not_installed: { key: 'not_installed', label: '未检测到', severity: 'muted' },
  no_account: { key: 'no_account', label: '待登录', severity: 'warn' },
  not_configured: { key: 'not_configured', label: '待配置', severity: 'warn' },
  configured_offline: { key: 'configured_offline', label: '待连接', severity: 'warn' },
  connected: { key: 'connected', label: '已连接', severity: 'ok' },
};

const LOGIN_PHASES: Record<LoginPhase, string> = {
  unknown: '未知',
  launching: '启动中',
  waiting_qrcode: '等待扫码',
  qrcode_scanned: '已扫描',
  logged_in: '已登录',
  error: '出错',
};

const NAPCAT_CAPABILITIES: Capabilities = {
  configure: true,
  control: true,
  qrcode: true,
  webui: true,
};

/**
 * 把 NapCat 自己的进程状态映射成接缝视图。两个方法共用，避免两处逻辑分叉。
 *
 * startedAt 的形状不一样：process.ts 给它 ISO8601 字符串（面板历史上直接拿它显示），
 * 而接缝按毫秒时间戳描述。这里转成毫秒，API 层的临时兼容逻辑再转回 ISO 字符串。
 */
function toProcessView(raw: NapCatProcessStatus | null): ProcessView {
  if (raw === null) {
    return {
      state: 'stopped',
      pid: null,
      startedAt: null,
      exitCode: null,
      logTail: [],
      loginPhase: { key: 'unknown', label: LOGIN_PHASES.unknown },
      hasQrcode: false,
      spawnedAuxCount: 0,
    };
  }
  return {
    state: raw.state,
    pid: raw.pid,
    startedAt: toEpochMs(raw.startedAt),
    exitCode: raw.exitCode,
    logTail: raw.logTail,
    loginPhase: { key: raw.loginPhase, label: LOGIN_PHASES[raw.loginPhase] },
    hasQrcode: raw.hasQrcode,
    spawnedAuxCount: raw.spawnedAuxCount,
  };
}

/** ISO8601 → 毫秒时间戳。解析不了按「不知道」处理，绝不抛错。 */
function toEpochMs(iso: string | null): number | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

export function createNapCatSetup(options: CreateNapCatSetupOptions): EndpointAdapter {
  function currentPaths(): ReturnType<typeof detectNapCat> {
    return detectNapCat({ userProvided: options.userProvidedDir });
  }

  // 进程对象延迟创建：只有真正要启动时才需要 installDir
  let process: NapCatProcess | null = null;

  /**
   * 拿到进程对象。
   *
   * 注意：**只要创建过就一直保留**，不因为「现在检测不到安装目录」就丢弃。
   *
   * 早期实现在 installDir 消失时返回 null，于是：
   * - process() 返回硬编码的假「已停止」，而真实进程还在跑；
   * - control('stop') 抛「找不到安装目录」，用户再也停不掉它。
   * 触发面虽窄（需要运行中移动/重命名 NapCat 目录），但一旦发生就是
   * **不可回收的进程**。所以这里必须优先保住「能停掉它」的能力。
   */
  function ensureProcess(): NapCatProcess | null {
    if (process !== null) return process;

    const paths = currentPaths();
    if (paths.installDir === null) return null;

    process = createNapCatProcess({
      installDir: paths.installDir,
      quickLoginQq: options.quickLoginQq ?? null,
    });
    return process;
  }

  return {
    id: 'napcat',
    label: 'NapCat',
    capabilities: NAPCAT_CAPABILITIES,

    detect(): EndpointStatusView {
      const paths = currentPaths();
      const accounts = listAccounts(paths.configDir);
      const described = describeStage({
        paths,
        accounts,
        connected: options.isConnected(),
        targetUrl: options.targetUrl,
        // 传 token 才能判定「已配置」是否为真：
        // 用户自己的客户端可能指向同一地址但 token 不同，那样连不上我们。
        expectedToken: options.token,
      });

      return {
        // 面板只渲染 label 与 severity；key 给测试与日志
        stage: STAGES[described.stage],
        hint: described.hint,
        targetUrl: options.targetUrl,
        installDir: described.installDir,
        configDir: described.configDir,
        // 内部仍叫 qq（setup.ts 的语义），只在这个边界映射成通用 id
        accounts: described.accounts.map((a) => ({ id: a.qq, configPath: a.configPath })),
        // qrcode.png 的路径依赖 NapCat 的 cachePath 配置，我们猜不准；
        // WebUI 是官方保证存在的扫码入口，读不到二维码时用它兜底。
        webui: readWebuiInfo(paths.configDir),
      };
    },

    configure(account: string | null): ConfigureResult[] {
      const paths = currentPaths();
      const accounts = listAccounts(paths.configDir);

      const targets = account === null ? accounts : accounts.filter((a) => a.qq === account);
      const results: ConfigureResult[] = [];

      for (const target of targets) {
        try {
          const written = ensureOurClient(target.configPath, {
            targetUrl: options.targetUrl,
            token: options.token,
          });
          results.push({
            account: target.qq,
            configPath: target.configPath,
            changed: written.changed,
            backupPath: written.backupPath,
            error: null,
          });
        } catch (error) {
          // 单个账号写失败不影响其它账号，逐个回报原因
          results.push({
            account: target.qq,
            configPath: target.configPath,
            changed: false,
            backupPath: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return results;
    },

    process(): ProcessView {
      const proc = ensureProcess();
      return toProcessView(proc === null ? null : proc.status());
    },

    async control(action: 'start' | 'stop'): Promise<ProcessView> {
      const proc = ensureProcess();
      if (proc === null) {
        throw new Error('还没找到 NapCat 安装目录，无法控制进程');
      }
      if (action === 'stop') {
        await proc.stop();
      } else {
        await proc.start();
      }
      // 动作完成后再取一次状态，与 process() 共用同一套映射，避免两处逻辑分叉
      return toProcessView(proc.status());
    },

    qrcode(): string | null {
      const paths = currentPaths();
      if (paths.installDir === null) return null;
      return readQrcodeDataUrl(paths.installDir);
    },
  };
}
