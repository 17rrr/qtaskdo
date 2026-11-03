import { detectNapCat, describeStage, ensureOurClient, listAccounts, readWebuiInfo } from './setup.ts';
import { createNapCatProcess, readQrcodeDataUrl, type NapCatProcess, type NapCatProcessStatus } from './process.ts';
import type { ConfigureResult, NapCatSetup, NapCatStatusView } from '../../web/api.ts';

/**
 * 把 setup.ts / process.ts 的纯函数组装成 API 层要的 `NapCatSetup`。
 *
 * 分开的原因：setup.ts 与 process.ts 只做文件系统与进程操作、可脱离 HTTP 单测；
 * 这里负责把「配置状态」「进程状态」「连接状态」三份信息串成一个对外视图。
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

export function createNapCatSetup(options: CreateNapCatSetupOptions): NapCatSetup {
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
   * - processStatus() 返回硬编码的假「已停止」，而真实进程还在跑；
   * - controlProcess('stop') 抛「找不到安装目录」，用户再也停不掉它。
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
    status(): NapCatStatusView {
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
        stage: described.stage,
        installDir: described.installDir,
        configDir: described.configDir,
        accounts: described.accounts,
        hint: described.hint,
        targetUrl: options.targetUrl,
        // qrcode.png 的路径依赖 NapCat 的 cachePath 配置，我们猜不准；
        // WebUI 是官方保证存在的扫码入口，读不到二维码时用它兜底。
        webui: readWebuiInfo(paths.configDir),
      };
    },

    configure(qq: string | null): ConfigureResult[] {
      const paths = currentPaths();
      const accounts = listAccounts(paths.configDir);

      const targets = qq === null ? accounts : accounts.filter((a) => a.qq === qq);
      const results: ConfigureResult[] = [];

      for (const account of targets) {
        try {
          const written = ensureOurClient(account.configPath, {
            targetUrl: options.targetUrl,
            token: options.token,
          });
          results.push({
            qq: account.qq,
            configPath: account.configPath,
            changed: written.changed,
            backupPath: written.backupPath,
            error: null,
          });
        } catch (error) {
          // 单个账号写失败不影响其它账号，逐个回报原因
          results.push({
            qq: account.qq,
            configPath: account.configPath,
            changed: false,
            backupPath: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return results;
    },

    processStatus(): NapCatProcessStatus {
      const proc = ensureProcess();
      if (proc === null) {
        return {
          state: 'stopped',
          pid: null,
          startedAt: null,
          exitCode: null,
          loginPhase: 'unknown',
          logTail: [],
          hasQrcode: false,
          spawnedAuxCount: 0,
        };
      }
      return proc.status();
    },

    async controlProcess(action: 'start' | 'stop'): Promise<NapCatProcessStatus> {
      const proc = ensureProcess();
      if (proc === null) {
        throw new Error('还没找到 NapCat 安装目录，无法控制进程');
      }
      if (action === 'stop') {
        await proc.stop();
        return proc.status();
      }
      return proc.start();
    },

    qrcode(): string | null {
      const paths = currentPaths();
      if (paths.installDir === null) return null;
      return readQrcodeDataUrl(paths.installDir);
    },
  };
}
