import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * NapCat 进程管理。
 *
 * 边界（与维护者确认）：只负责「启动 / 停止 / 看日志 / 读二维码」，
 * 不下载、不打包、不修改 NapCat。
 *
 * 依据 NapCat 源码事实（packages/napcat-shell/base.ts）：
 * - 登录二维码会写到 `<cachePath>/qrcode.png`，所以面板可以直接显示图片，
 *   不必解析控制台里的 ASCII 二维码。
 * - 控制台会打印若干固定文案，可用来推断登录阶段。
 * - 快登支持 `launcher.bat <QQ号>`。
 */

export type ProcessState = 'stopped' | 'starting' | 'running' | 'exited';

/** 登录阶段：从日志与二维码文件推断 */
export type LoginPhase =
  | 'unknown'
  | 'launching'
  | 'waiting_qrcode'
  | 'qrcode_scanned'
  | 'logged_in'
  | 'error';

export interface NapCatProcessStatus {
  state: ProcessState;
  /** 子进程 pid，未运行为 null */
  pid: number | null;
  /** 启动时间（ISO8601），未运行 null */
  startedAt: string | null;
  /** 退出码，仅在 exited 时有意义 */
  exitCode: number | null;
  loginPhase: LoginPhase;
  /** 最近若干行日志（已按行切好） */
  logTail: string[];
  /** 二维码文件是否存在（存在时前端可直接取图） */
  hasQrcode: boolean;
}

export interface NapCatProcessOptions {
  /** NapCat 安装目录 */
  installDir: string;
  /** 快登 QQ 号，可选；不传则走扫码 */
  quickLoginQq?: string | null;
  /** 最多保留多少行日志 */
  logLimit?: number;
}

/** 不同平台/版本的启动方式 */
export interface LaunchCommand {
  command: string;
  args: string[];
  /** 用 shell 解析 .bat，Windows 必需 */
  useShell: boolean;
  /** 人可读的说明，用于日志 */
  label: string;
}

/**
 * 决定怎么启动 NapCat。
 *
 * 顺序依据官方文档：
 * - Windows 手动装：`launcher.bat`（Win10 用 `launcher-win10.bat`）
 * - Windows 一键装后：`napcat.bat`
 * - Linux：`napcat.sh` 或 `launcher.sh`
 */
export function resolveLaunchCommand(
  installDir: string,
  options: { platform?: NodeJS.Platform; quickLoginQq?: string | null } = {},
): LaunchCommand | null {
  const platform = options.platform ?? process.platform;
  const qq = options.quickLoginQq ?? null;
  const has = (name: string): boolean => existsSync(join(installDir, name));

  const withQq = (base: string[]): string[] => (qq === null || qq === '' ? base : [...base, qq]);

  if (platform === 'win32') {
    // 一键安装包解压后的目录用 napcat.bat，优先它
    if (has('napcat.bat')) {
      return { command: 'napcat.bat', args: withQq([]), useShell: true, label: 'napcat.bat' };
    }
    if (has('launcher.bat')) {
      return { command: 'launcher.bat', args: withQq([]), useShell: true, label: 'launcher.bat' };
    }
    if (has('launcher-win10.bat')) {
      return {
        command: 'launcher-win10.bat',
        args: withQq([]),
        useShell: true,
        label: 'launcher-win10.bat',
      };
    }
    return null;
  }

  // Linux / macOS
  if (has('napcat.sh')) {
    return { command: 'bash', args: withQq(['napcat.sh']), useShell: false, label: 'napcat.sh' };
  }
  if (has('launcher.sh')) {
    return { command: 'bash', args: withQq(['launcher.sh']), useShell: false, label: 'launcher.sh' };
  }
  return null;
}

/**
 * 从 cache 目录里找二维码文件。
 * NapCat 把二维码写成 `qrcode.png`，但 cachePath 的具体位置随版本/平台变化，
 * 所以在几个常见位置找一遍。
 */
export function findQrcodeFile(installDir: string): string | null {
  const candidates = [
    join(installDir, 'cache', 'qrcode.png'),
    join(installDir, 'napcat', 'cache', 'qrcode.png'),
    join(installDir, 'data', 'cache', 'qrcode.png'),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }

  // 再扫一层：目录里可能还有版本号前缀
  try {
    for (const name of readdirSync(installDir)) {
      const nested = join(installDir, name, 'cache', 'qrcode.png');
      if (existsSync(nested)) return nested;
    }
  } catch {
    // 读不到目录就当没有
  }
  return null;
}

/**
 * 从日志行推断登录阶段。
 * 文案取自 NapCat 源码里的固定输出，属于「已知的实现细节」；
 * 匹配不到就退回 unknown，不猜。
 */
export function inferLoginPhase(lines: string[]): LoginPhase {
  // 从后往前找，最近的状态优先
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? '';

    if (/登录成功|已登录|login success/i.test(line) && !/无法重复登录/.test(line)) {
      return 'logged_in';
    }
    if (/二维码已被扫描|等待确认/.test(line)) return 'qrcode_scanned';
    if (/请扫描下面的二维码|二维码解码URL|二维码已保存/.test(line)) return 'waiting_qrcode';
    if (/Login Error|登录失败|登录错误/i.test(line)) return 'error';
    if (/NapCat Shell App Loading|NapCat\.Core Version/.test(line)) return 'launching';
  }
  return 'unknown';
}

export interface NapCatProcess {
  start(): Promise<NapCatProcessStatus>;
  stop(): Promise<void>;
  status(): NapCatProcessStatus;
  /** 清空日志缓冲（不影响进程） */
  clearLogs(): void;
}

export function createNapCatProcess(options: NapCatProcessOptions): NapCatProcess {
  const logLimit = options.logLimit ?? 300;

  let child: ChildProcess | null = null;
  let state: ProcessState = 'stopped';
  let startedAt: string | null = null;
  let exitCode: number | null = null;
  const logs: string[] = [];

  function appendLog(text: string): void {
    // 一次 data 可能含多行；按行拆开，超长行截断避免撑爆内存
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (line === '') continue;
      logs.push(line.length > 2000 ? `${line.slice(0, 2000)}…` : line);
    }
    if (logs.length > logLimit) logs.splice(0, logs.length - logLimit);
  }

  function snapshot(): NapCatProcessStatus {
    const qrcode = findQrcodeFile(options.installDir);
    return {
      state,
      pid: child !== null && child.pid !== undefined ? child.pid : null,
      startedAt,
      exitCode,
      // 登录阶段只在进程活着时才有意义。
      // 之前写成「非 running 就是 launching」，导致进程退出后仍显示「启动中」，
      // 用户会以为它还在启动，实际早就崩了。
      loginPhase: inferPhase(),
      logTail: logs.slice(-100),
      hasQrcode: qrcode !== null,
    };
  }

  function inferPhase(): LoginPhase {
    if (state === 'stopped') return 'unknown';
    if (state === 'exited') {
      // 崩了就该说崩了，别装作还在启动
      const phase = inferLoginPhase(logs);
      return phase === 'launching' ? 'error' : phase;
    }
    return inferLoginPhase(logs);
  }

  return {
    async start(): Promise<NapCatProcessStatus> {
      if (child !== null && state === 'running') return snapshot();

      const launch = resolveLaunchCommand(options.installDir, {
        quickLoginQq: options.quickLoginQq ?? null,
      });
      if (launch === null) {
        throw new Error(
          `在 ${options.installDir} 里找不到启动脚本（launcher.bat / napcat.bat / napcat.sh）`,
        );
      }

      state = 'starting';
      exitCode = null;
      startedAt = new Date().toISOString();
      appendLog(`[qtaskdo] 启动 NapCat：${launch.label} ${launch.args.join(' ')}`.trim());

      const spawned = spawn(launch.command, launch.args, {
        cwd: options.installDir,
        // shell 仅用于解析 .bat；Linux 的 bash 已在 command 里
        shell: launch.useShell,
        // 不继承 stdio：面板要接管输出做日志与阶段推断
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      child = spawned;

      spawned.stdout?.on('data', (chunk: Buffer) => {
        appendLog(chunk.toString());
        if (state === 'starting') state = 'running';
      });
      spawned.stderr?.on('data', (chunk: Buffer) => {
        appendLog(chunk.toString());
        if (state === 'starting') state = 'running';
      });

      spawned.on('error', (error: Error) => {
        appendLog(`[qtaskdo] 启动失败：${error.message}`);
        state = 'exited';
        exitCode = -1;
        child = null;
      });

      spawned.on('exit', (code: number | null) => {
        appendLog(`[qtaskdo] NapCat 已退出，退出码 ${String(code)}`);
        state = 'exited';
        exitCode = code;
        child = null;
      });

      // 给进程一点时间起来再回报，避免前端立刻看到 starting
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 300);
        spawned.once('spawn', () => {
          clearTimeout(timer);
          state = 'running';
          resolve();
        });
        spawned.once('error', () => {
          clearTimeout(timer);
          resolve();
        });
      });

      return snapshot();
    },

    async stop(): Promise<void> {
      const running = child;
      if (running === null) {
        state = 'stopped';
        return;
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          // 超时强杀：NapCat 有时对 SIGTERM 不敏感（它会拉起 QQ 子进程）
          try {
            running.kill('SIGKILL');
          } catch {
            // 已经退了
          }
          resolve();
        }, 5000);

        running.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });

        try {
          running.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });

      child = null;
      state = 'stopped';
      startedAt = null;
      appendLog('[qtaskdo] 已请求停止 NapCat');
    },

    status(): NapCatProcessStatus {
      return snapshot();
    },

    clearLogs(): void {
      logs.length = 0;
    },
  };
}

/** 读二维码图片为 data URL，供面板直接显示。 */
export function readQrcodeDataUrl(installDir: string): string | null {
  const path = findQrcodeFile(installDir);
  if (path === null) return null;
  try {
    const buffer = readFileSync(path);
    // 二维码很小，直接 base64 内联，省一次请求与静态目录配置
    return `data:image/png;base64,${buffer.toString('base64')}`;
  } catch {
    return null;
  }
}
