import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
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
  /** 二维码文件是否存在且新鲜 */
  hasQrcode: boolean;
  /**
   * 除主进程外，本次启动额外拉起的进程数（通常是 QQ）。
   * 面板用它说明「停止时会一并关闭」。
   */
  spawnedAuxCount: number;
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
    // 带 `.\` 前缀而不是裸文件名。
    //
    // `cmd.exe` 默认会搜索当前目录，但 Windows 的安全基线（或 CI 沙箱）可能设置
    // `NoDefaultCurrentDirectoryInExePath=1`，此时裸文件名只查 PATH，不查 cwd，
    // 于是明明文件就在 installDir 里也会报「不是内部或外部命令」。
    // 显式相对路径带路径分隔符，不依赖那项搜索策略。
    const bat = (name: string): string => `.\\${name}`;

    // 一键安装包解压后的目录用 napcat.bat，优先它
    if (has('napcat.bat')) {
      return { command: bat('napcat.bat'), args: withQq([]), useShell: true, label: 'napcat.bat' };
    }
    if (has('launcher.bat')) {
      return { command: bat('launcher.bat'), args: withQq([]), useShell: true, label: 'launcher.bat' };
    }
    if (has('launcher-win10.bat')) {
      return {
        command: bat('launcher-win10.bat'),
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
 * 二维码新鲜度上限。
 *
 * NapCat 登录成功后不会删 qrcode.png，文件会一直留在盘上。
 * 若不看过期时间，重启后会把上一轮的失效二维码显示给用户，
 * 用户反复扫码失败，还看不出是过期图。
 */
const QRCODE_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * 从 cache 目录里找**新鲜的**二维码文件。
 * NapCat 把二维码写成 `qrcode.png`，但 cachePath 的具体位置随版本/平台变化，
 * 所以在几个常见位置找一遍。
 */
export function findQrcodeFile(installDir: string, now: number = Date.now()): string | null {
  const candidates = [
    join(installDir, 'cache', 'qrcode.png'),
    join(installDir, 'napcat', 'cache', 'qrcode.png'),
    join(installDir, 'data', 'cache', 'qrcode.png'),
  ];

  const fresh = (path: string): boolean => {
    try {
      return now - statSync(path).mtimeMs <= QRCODE_MAX_AGE_MS;
    } catch {
      return false;
    }
  };

  for (const path of candidates) {
    if (existsSync(path) && fresh(path)) return path;
  }

  // 再扫一层：目录里可能还有版本号前缀
  try {
    for (const name of readdirSync(installDir)) {
      const nested = join(installDir, name, 'cache', 'qrcode.png');
      if (existsSync(nested) && fresh(nested)) return nested;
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

// ── 进程识别 ────────────────────────────────────────────────
//
// 为什么不能只靠 child.pid 追进程树：
//
// Windows 上我们用 shell:true 启动 .bat，Node 持有的其实是 cmd.exe。
// 真实 launcher.bat 会用 `start` 拉起 QQ，然后**自己退出**。
// 此时 QQ 的父进程已消失、被重新挂到别处，`taskkill /PID <cmd.exe> /T`
// 根本追不到它 —— 实测心跳文件仍在增长，即 QQ 还活着。
//
// 所以改用「启动前后进程快照差异」：自己启动前记一份快照，启动后对比，
// 新增的进程就是这次拉起来的（NapCat + QQ）。停止时按这份名单逐个终止。
// 这个方法不依赖 NapCat 内部怎么实现，版本变化也不会失效。

/** 进程快照的一个条目 */
export interface ProcessEntry {
  pid: number;
  /** 父进程 pid，0 表示为根 */
  parentPid: number;
  /** 可执行文件名，如 QQ.exe */
  name: string;
  /** 该进程的可执行文件完整路径（拿不到则为空） */
  executablePath: string;
  /** 该进程的启动时间戳（毫秒） */
  startedAtMs: number;
}

/**
 * 列出当前所有进程。仅 Windows 实现；其它平台返回 null（用进程组语义即可）。
 *
 * 用 PowerShell CIM 而不是 wmic —— 新版 Windows 已移除 wmic。
 */
export function listProcesses(options: { platform?: NodeJS.Platform } = {}): ProcessEntry[] | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;

  try {
    const result = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        // 输出 pid|parentPid|name|creationDate|executablePath，用 | 分隔，路径里不含 |
        "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)|$($_.ParentProcessId)|$($_.Name)|$($_.CreationDate.ToString('o'))|$($_.ExecutablePath)\" }",
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024 * 1024 },
    );

    if (result.status !== 0 || typeof result.stdout !== 'string') return null;

    const entries: ProcessEntry[] = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      const parts = line.split('|');
      if (parts.length < 4) continue;
      const pid = Number(parts[0]);
      const parentPid = Number(parts[1]);
      const name = parts[2] ?? '';
      const timeText = parts[3] ?? '';
      const executablePath = parts.slice(4).join('|');
      const ms = Date.parse(timeText);
      if (!Number.isFinite(pid) || pid <= 0) continue;
      entries.push({
        pid,
        parentPid: Number.isFinite(parentPid) ? parentPid : 0,
        name,
        executablePath,
        startedAtMs: Number.isNaN(ms) ? 0 : ms,
      });
    }
    return entries;
  } catch {
    return null;
  }
}

/**
 * 找出快照之后新出现的进程。
 *
 * 用 pid 是否出现在旧快照里来判断「新增」，比时间戳更可靠
 * （Windows 时钟粒度在某些机器上只有 ~15ms，同一批启动的进程时间戳会相同）。
 */
export function diffNewProcesses(before: ProcessEntry[], after: ProcessEntry[]): ProcessEntry[] {
  const known = new Set(before.map((p) => p.pid));
  return after.filter((p) => !known.has(p.pid));
}

/**
 * QQ 本体的可执行文件名。
 * NapCat 注入的是官方 QQ 客户端，进程名就是 QQ。
 */
const QQ_PROCESS_NAMES = new Set(['qq.exe', 'qqnt.exe']);

/**
 * 判断一个新增进程是否属于「本次启动拉起来的 NapCat 配套进程」。
 *
 * 必须收窄，理由：快照差异会把启动那一瞬间**任何**新进程都算进来。
 * 实测这台机器上同时有 22 个 node.exe、21 个 cmd.exe，用户随手开一个窗口
 * 就会被误判成我们的进程，stop() 时会被误杀——这是不可接受的副作用。
 *
 * 但**只靠 exe 路径是不够的**，这是修过的一个真 bug：
 * NapCat 可能是用系统 node.exe 跑的（`node napcat.mjs`），它用 start 拉起的
 * QQ / worker 的可执行文件在 `C:\Program Files\nodejs\node.exe`，
 * 根本不在安装目录里 —— 只按路径判定会全部漏掉，于是名单永远为空，
 * stop() 时什么都没杀，QQ 变成永久孤儿（实测复现，残留 2 个进程）。
 *
 * 所以按优先级判三条（任一成立即认为相关）：
 *
 * 1. **父子链**：本进程的祖先是 launchPid（我们 spawn 的 cmd.exe/node）。
 *    这是最可靠的判据 —— Windows 用 `start` 分离出来的子进程，
 *    ParentProcessId 仍然指回它（实测确认），不依赖 exe 在哪。
 * 2. 可执行文件在 NapCat 安装目录内 —— NapCat 自己的 loader / 打包版 QQ。
 * 3. 进程名是 QQ / QQNT —— QQ 装在任何位置都能认出来。
 */
export function isNapCatRelatedProcess(
  entry: ProcessEntry,
  installDir: string,
  options: { launchPid?: number; allProcesses?: ProcessEntry[] } = {},
): boolean {
  // ① 父子链：往上追，看能不能追到 launchPid
  if (options.launchPid !== undefined && options.allProcesses !== undefined) {
    if (isDescendantOf(entry, options.launchPid, options.allProcesses)) return true;
  }

  // ③ 进程名是 QQ 本体（NapCat 拉起来的就是它）
  const name = entry.name.toLowerCase();
  if (QQ_PROCESS_NAMES.has(name)) return true;

  // ② 可执行文件在安装目录内
  const exePath = entry.executablePath.toLowerCase();
  if (exePath === '') return false;
  const dir = installDir.toLowerCase().replace(/[\\/]+$/, '');
  if (dir === '') return false;
  // 必须真的在安装目录「之内」，避免 D:\NapCat2 误匹配 D:\NapCat
  return exePath.startsWith(`${dir}\\`) || exePath.startsWith(`${dir}/`);
}

/**
 * entry 是否是 ancestorPid 的后代。
 *
 * 沿 ParentProcessId 往上走，最多 16 层（防环）。
 * 用 snapshot 里的 ppid，而不是现场查 —— 快照内的关系一致，不会因为
 * 父进程在两次查询之间退出而误判。
 */
function isDescendantOf(
  entry: ProcessEntry,
  ancestorPid: number,
  all: ProcessEntry[],
): boolean {
  const byPid = new Map(all.map((p) => [p.pid, p]));
  let current = entry;
  for (let depth = 0; depth < 16; depth += 1) {
    if (current.parentPid === ancestorPid) return true;
    if (current.parentPid === 0) return false;
    const parent = byPid.get(current.parentPid);
    if (parent === undefined) return false;
    current = parent;
  }
  return false;
}

/** 终止一组 pid。返回成功终止的个数。 */
export function killPids(
  pids: number[],
  options: { platform?: NodeJS.Platform } = {},
): number {
  const platform = options.platform ?? process.platform;
  let killed = 0;

  for (const pid of pids) {
    if (platform === 'win32') {
      try {
        const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 10_000,
        });
        if (r.status === 0) killed += 1;
      } catch {
        // 进程可能已经退出
      }
    } else {
      try {
        process.kill(pid, 'SIGTERM');
        killed += 1;
      } catch {
        // 已退出
      }
    }
  }

  return killed;
}

/**
 * 终止一个进程及其后代（兼容旧接口，保留给单 pid 场景）。
 */
export function killProcessTree(pid: number, options: { platform?: NodeJS.Platform } = {}): boolean {
  return killPids([pid], options) > 0;
}

/**
 * 判断一个 pid 是否还活着。
 *
 * 用 `process.kill(pid, 0)`：信号 0 不真的发信号，只做存在性与权限检查。
 * 抛 ESRCH 表示进程不存在；抛 EPERM 表示存在但没权限（也算活着）。
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程在，但没权限发信号
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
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

  /**
   * 本次启动额外拉起的进程（通常是 QQ）。
   * 由「启动前后快照差异」得到，停止时一并终止。
   */
  let auxPids: number[] = [];

  /** 后台辅助进程追踪；stop() 要等它收尾，避免竞态往名单里加已死的 pid。 */
  let auxTrackingPromise: Promise<void> | null = null;

  /**
   * 最近一次 spawn 出来的 pid。
   *
   * 单独存一份：`child` 在 launcher 退出后会被置为 null，
   * 但那个 pid 仍是「父子链的根」，stop() 靠它把漏登记的进程找回来。
   */
  let lastLaunchPid: number | null = null;

  /** 已经开始停止：追踪循环看到它就退出，不再往 auxPids 里加东西。 */
  let stopRequested = false;

  /**
   * 启动互斥。并发调用 start() 曾实测启动两个进程：
   * 守卫只拦 running，而 start() 先设 starting 再 await，
   * 第二个调用在这个窗口进来就会再 spawn 一次，且第一个进程失去引用、永远无法回收。
   */
  let startingPromise: Promise<NapCatProcessStatus> | null = null;

  /** 停止过程；start() 要等它收尾，避免「停止→启动」复用到旧结果。 */
  let stoppingPromise: Promise<void> | null = null;

  /**
   * 跨 chunk 的行缓冲。
   *
   * 管道给的是「字节块」，不是「行」。两个坑：
   * 1. 一次 data 可能止于行中间 —— 直接 split 会把半行当完整行 push，
   *    真正的整句反而被拆成两条，`inferLoginPhase` 的正则就匹配不到了；
   * 2. 多字节 UTF-8 会被 chunk 边界切断，`chunk.toString()` 产出 U+FFFD，
   *    「请扫描下面的二维码」这类中文关键句会被破坏，同样匹配失败。
   *
   * 所以用 StringDecoder 按字符解码，并把不完整的尾行留到下一块再拼。
   */
  let decoder = new StringDecoder('utf8');
  let lineBuffer = '';

  /**
   * 原始字节缓冲。
   *
   * 保留原始字节，才能在 UTF-8 解码认不出关键句时改用 GBK 再试一次
   * （cmd 的内建命令按控制台代码页输出，经管道后可能不是合法 UTF-8）。
   * 只保留最近的一批，避免无限增长。
   */
  const rawChunks: Buffer[] = [];
  const RAW_KEEP_BYTES = 64 * 1024;

  function appendLog(text: string): void {
    // 一次 data 可能含多行；按行拆开，超长行截断避免撑爆内存
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (line === '') continue;
      logs.push(line.length > 2000 ? `${line.slice(0, 2000)}…` : line);
    }
    if (logs.length > logLimit) logs.splice(0, logs.length - logLimit);
  }

  /**
   * 处理一段原始字节：先按字符解码（不会切坏 UTF-8），再按行切分。
   * 末尾不完整的行留在 lineBuffer 里，等下一段数据接掉。
   */
  function appendRawChunk(chunk: Buffer): void {
    // 留一份原始字节，供 GBK 兜底解码用
    rawChunks.push(chunk);
    let total = 0;
    for (const c of rawChunks) total += c.length;
    while (total > RAW_KEEP_BYTES && rawChunks.length > 1) {
      total -= rawChunks.shift()?.length ?? 0;
    }

    const text = decoder.write(chunk);
    if (text === '') return;

    const combined = lineBuffer + text;
    const parts = combined.split(/\r?\n/);
    // 最后一段没有换行符 —— 它可能还没写完，留给下一块
    lineBuffer = parts.pop() ?? '';
    if (lineBuffer.length > 2000) {
      // 超长行（NapCat 打印二维码 ASCII 时会很长）截断，别无限堆积
      appendLog(lineBuffer);
      lineBuffer = '';
    }
    if (parts.length > 0) appendLog(parts.join('\n'));
  }

  /**
   * 从原始字节里找出「无论按什么编码解码都能认出来的关键句」。
   *
   * 背景：NapCat 是 Node 程序，console.log 写的是合法 UTF-8，
   * 所以常规路径没问题。但它启动时经过 cmd.exe，cmd 的内建命令
   * （echo 等）按控制台代码页（中文系统是 GBK/936）输出，
   * 经管道后字节可能不再是合法 UTF-8 —— 实测中文会被破坏成
   * 「二维码已保存成 test.png」时，中间的替换字符会吃掉内容。
   *
   * 所以：若按 UTF-8 解码后认不出关键句，再用 GBK 试一次。
   * 两边都认不出才认输（返回 unknown，不瞎猜）。
   */
  function detectPhaseFromBytes(chunks: Buffer[]): LoginPhase {
    const utf8 = chunks.map((c) => c.toString('utf8')).join('');
    const phase = inferLoginPhase(utf8.split(/\r?\n/));
    if (phase !== 'unknown') return phase;

    try {
      const gbk = new TextDecoder('gbk').decode(Buffer.concat(chunks));
      return inferLoginPhase(gbk.split(/\r?\n/));
    } catch {
      // Node 不带 GBK 解码器（需 full-icu），认不出来就算了
      return 'unknown';
    }
  }

  /** 进程结束时把残留的半行也收进日志。 */
  function flushLogBuffer(): void {
    try {
      const rest = decoder.end();
      if (rest !== '') lineBuffer += rest;
    } catch {
      // 解码器已结束，忽略
    }
    if (lineBuffer !== '') {
      appendLog(lineBuffer);
      lineBuffer = '';
    }
  }

  /**
   * 是否还有本程序拉起、且仍活着的进程。
   *
   * 真实 NapCat 的 launcher.bat 只是个跳板：它 `start` 拉起 QQ 后自己就 exit 了。
   * 所以「launcher 退出」≠「NapCat 停止」。若把前者当成后者：
   * - 面板会隐藏「停止」按钮、显示「启动」；
   * - 用户再点启动 → 起第二个 QQ；
   * - 第一个 QQ 从此再也停不掉（实测真的会残留）。
   *
   * 所以状态必须看「还有没有活着的相关进程」，而不只是看 launcher。
   */
  function hasLiveProcesses(): boolean {
    if (child !== null && child.exitCode === null) return true;
    for (const pid of auxPids) {
      if (isPidAlive(pid)) return true;
    }
    // 名单可能还没登记（launcher 退得快），用父子链再确认一次
    if (lastLaunchPid !== null) {
      const snapshotNow = listProcesses();
      if (snapshotNow !== null) {
        for (const p of snapshotNow) {
          if (p.pid === lastLaunchPid) continue;
          if (!isPidAlive(p.pid)) continue;
          if (
            isNapCatRelatedProcess(p, options.installDir, {
              launchPid: lastLaunchPid,
              allProcesses: snapshotNow,
            })
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  function snapshot(): NapCatProcessStatus {
    const qrcode = findQrcodeFile(options.installDir);

    // 状态修正：launcher 已退出但配套进程（QQ）还活着时，
    // 对外仍然报「运行中」——因为它确实还在跑，而且必须让用户能停掉它。
    let reported: ProcessState = state;
    if (state === 'exited' && hasLiveProcesses()) {
      reported = 'running';
    }

    return {
      state: reported,
      pid: child !== null && child.pid !== undefined ? child.pid : null,
      startedAt,
      exitCode,
      loginPhase: inferPhase(reported),
      logTail: logs.slice(-100),
      hasQrcode: qrcode !== null,
      spawnedAuxCount: auxPids.filter(isPidAlive).length,
    };
  }

  function inferPhase(reported: ProcessState = state): LoginPhase {
    if (reported === 'stopped') return 'unknown';
    if (reported === 'exited') {
      // 崩了就该说崩了，别装作还在启动
      const phase = inferLoginPhase(logs);
      return phase === 'launching' ? 'error' : phase;
    }
    // 优先按已解码的日志判断；认不出再试 GBK（cmd 的内建命令按代码页输出，
    // 经管道后可能不是合法 UTF-8，中文关键句会被破坏）。
    const phase = inferLoginPhase(logs);
    if (phase !== 'unknown') return phase;
    if (rawChunks.length === 0) return 'unknown';
    return detectPhaseFromBytes(rawChunks);
  }

  async function doStart(): Promise<NapCatProcessStatus> {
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
    auxPids = [];
    stopRequested = false;
    // 清空上一轮的日志。否则旧日志会污染本轮阶段推断：
    // 实测过——上一轮打过「QQ 登录成功」，本轮进程一个字的登录日志都没有，
    // 面板却报告「已登录」，于是二维码不显示，用户以为不用扫码，实际卡住。
    logs.length = 0;
    // 行缓冲与解码器也一起重置。
    //
    // 实测：stop() 会 flushLogBuffer() 把残留半行冲进日志，而上面的
    // logs.length = 0 又把它清掉，所以这一行目前**防不到已复现的场景**。
    // 保留它是因为成本为零，而「上一轮的半行串进下一轮」一旦发生，
    // 就会让阶段推断出错（用户看到错误的登录状态）。
    lineBuffer = '';
    decoder = new StringDecoder('utf8');
    rawChunks.length = 0;
    appendLog(`[qtaskdo] 启动 NapCat：${launch.label} ${launch.args.join(' ')}`.trim());

    // 启动前快照，用于识别本次拉起了哪些进程（主要是 QQ）
    const before = listProcesses();

    const spawned = spawn(launch.command, launch.args, {
      cwd: options.installDir,
      // shell 仅用于解析 .bat；Linux 的 bash 已在 command 里
      shell: launch.useShell,
      // 不继承 stdio：面板要接管输出做日志与阶段推断
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = spawned;
    // 记下来：launcher 退出后 child 会变 null，但这个 pid 还是父子链的根
    lastLaunchPid = spawned.pid ?? null;

    // handler 只认自己这一轮。并发/重启时旧 handler 不得改写当前状态——
    // 曾实测：未跟踪的进程退出把 state 置为 exited、child 置 null，
    // 而真正被跟踪的进程还活着，于是 stop() 直接早退、再也不 kill。
    const isCurrent = (): boolean => child === spawned;

    spawned.stdout?.on('data', (chunk: Buffer) => {
      if (!isCurrent()) return;
      appendRawChunk(chunk);
      if (state === 'starting') state = 'running';
    });
    spawned.stderr?.on('data', (chunk: Buffer) => {
      if (!isCurrent()) return;
      appendRawChunk(chunk);
      if (state === 'starting') state = 'running';
    });

    spawned.on('error', (error: Error) => {
      // 同上：启动失败时管道也要销毁，否则同样泄漏句柄
      spawned.stdout?.destroy();
      spawned.stderr?.destroy();
      if (!isCurrent()) return;
      appendLog(`[qtaskdo] 启动失败：${error.message}`);
      state = 'exited';
      exitCode = -1;
      child = null;
    });

    spawned.on('exit', (code: number | null) => {
      // 释放管道句柄。
      //
      // Node 不会自动关闭 spawn 出来的 stdout/stderr 流：实测子进程退出后
      // 仍然留着 2 个活跃的 PipeWrap 句柄。后果有二：
      // 1. `node --test` 因为事件循环永不空转而挂住不退出；
      // 2. 真实使用里每点一次「启动 NapCat」就泄漏 2 个句柄，
      //    用户反复启停几十次会耗尽进程句柄上限。
      spawned.stdout?.destroy();
      spawned.stderr?.destroy();

      // 关键：flushLogBuffer() 必须在 isCurrent() **之后**。
      // 它操作的是共享的 lineBuffer 与 StringDecoder —— 若上一轮的 exit 事件
      // 迟到（启停后快速再启动），它会把上一轮残留的半行灌进本轮日志，
      // 本轮的 loginPhase 就被翻成「已登录」，二维码不显示，用户以为不用扫码；
      // 还会把本轮在途的多字节序列截断成 U+FFFD。
      if (!isCurrent()) return;
      flushLogBuffer();

      appendLog(`[qtaskdo] NapCat 已退出，退出码 ${String(code)}`);
      state = 'exited';
      exitCode = code;
      child = null;

      // 注意：这里**不清空 auxPids**。
      // launcher 退出后它拉起的 QQ 还在跑（真实 NapCat 就是这样），
      // 名单要留着，否则那个 QQ 再也停不掉。
      // 只有 stop() 主动清场时才清空。
    });

    // 给进程一点时间起来再回报，避免前端立刻看到 starting
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 300);
      spawned.once('spawn', () => {
        clearTimeout(timer);
        if (isCurrent() && state === 'starting') state = 'running';
        resolve();
      });
      spawned.once('error', () => {
        clearTimeout(timer);
        resolve();
      });
    });

    // 追踪 NapCat 拉起的配套进程。
    //
    // 真实 launcher.bat 是「start 拉起 QQ 然后自己 exit」——launcher 只是跳板，
    // QQ 才是本体。所以不能只等固定时间快照一次：实测 launcher 退得比 1.5 秒还快，
    // 那一刻 QQ 可能还没起来，于是 auxPids 为空，之后再也认不出来。
    //
    // 改为多轮采样 + 累加（不是覆盖），把每一轮发现的相关进程都记进名单。
    // auxPids 用 Set 语义累加是必要的：覆盖会让前一轮的 pid 丢失，
    // 而丢失的后果是那个 QQ 再也停不掉（面板显示已停止、它还活着）。
    const trackAux = async (): Promise<void> => {
      if (before === null) return;
      const spawnPid = spawned.pid;
      for (let round = 0; round < 6; round += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 700));
        // stop() 已经开始：不再记录新的
        if (stopRequested) return;
        const after = listProcesses();
        if (after === null) return;
        const aux = diffNewProcesses(before, after).filter(
          (p) =>
            p.pid !== spawned.pid &&
            !auxPids.includes(p.pid) &&
            isNapCatRelatedProcess(p, options.installDir, {
              // 父子链是最可靠的判据：不管 exe 装在哪，只要是这次 spawn 出来的后代就算
              launchPid: spawnPid === undefined ? undefined : spawnPid,
              allProcesses: after,
            }),
        );
        if (aux.length > 0) {
          // 累加，不覆盖
          for (const p of aux) auxPids.push(p.pid);
          appendLog(
            `[qtaskdo] 检测到 NapCat 拉起的配套进程：${aux.map((p) => `${p.name}(${String(p.pid)})`).join(', ')}`,
          );
        }
      }
    };

    // 不 await：启动要尽快返回给面板，追踪在后台继续。
    // 但要把 promise 存下来，stop() 时先等它收尾，避免竞态。
    auxTrackingPromise = trackAux();

    return snapshot();
  }

  /**
   * 真正执行停止。
   *
   * 单独成函数，好让 start() 能通过 stoppingPromise 等它收尾。
   */
  async function doStop(): Promise<void> {
    stopRequested = true;

    // 先让追踪循环收手，免得它往名单里加已死的 pid
    const tracking = auxTrackingPromise;
    if (tracking !== null) {
      await tracking.catch(() => undefined);
      auxTrackingPromise = null;
    }

    const running = child;
    const pidsToKill: number[] = [];

    // 主进程与它拉起的配套进程一起终止。
    // 必须按「名单」杀，而不是只杀 cmd.exe：真实 launcher 退出后
    // QQ 已不在 cmd.exe 的树里，taskkill /T 追不到。
    if (running !== null && running.pid !== undefined) pidsToKill.push(running.pid);
    for (const pid of auxPids) {
      if (!pidsToKill.includes(pid) && isPidAlive(pid)) pidsToKill.push(pid);
    }

    // 兜底再扫一次：追踪循环可能没来得及登记（launcher 退得太快、
    // 或用户点停止时追踪还在第一轮采样之前）。
    // 实测过的真 bug：launcher 拉起 QQ 后立刻退出 → child 为 null、auxPids 为空
    // → 这里原来直接早退、什么都没杀，QQ 成为永久孤儿（面板显示已停止）。
    if (lastLaunchPid !== null) {
      const snapshotNow = listProcesses();
      if (snapshotNow !== null) {
        for (const p of snapshotNow) {
          if (p.pid === lastLaunchPid || pidsToKill.includes(p.pid)) continue;
          if (!isPidAlive(p.pid)) continue;
          if (
            isNapCatRelatedProcess(p, options.installDir, {
              launchPid: lastLaunchPid,
              allProcesses: snapshotNow,
            })
          ) {
            pidsToKill.push(p.pid);
            if (!auxPids.includes(p.pid)) auxPids.push(p.pid);
          }
        }
      }
    }

    if (pidsToKill.length > 0) {
      // 顺序很关键：**先用 taskkill /T 杀整棵树，再等退出**。
      //
      // 反过来（先 SIGTERM 杀 cmd.exe，再 taskkill）会漏：
      // cmd.exe 一死，它拉起的子进程就成了孤儿 —— 父进程没了，
      // 随后 `taskkill /PID <cmd.exe> /T` 找不到根，整棵子树都漏掉。
      //
      // 实测：先 SIGTERM 的版本 stop() 后子进程仍在运行；
      // 改成先 /T 的版本干净收场。
      if (running !== null && running.pid !== undefined) {
        killPids([running.pid]);
      }

      // 再等主进程真正退出
      if (running !== null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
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
      }

      // 再杀整份名单（含配套进程），确保没有残留
      killPids(pidsToKill);

      // taskkill 是同步的，但要给进程表一点时间落定再回报状态
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    }

    // 兜底销毁管道：若子进程是被 taskkill 强杀的，exit 事件可能没触发
    // （或触发时我们已不是 current），句柄会漏掉。
    running?.stdout?.destroy();
    running?.stderr?.destroy();

    child = null;
    state = 'stopped';
    startedAt = null;
    exitCode = null;
    auxPids = [];
    lastLaunchPid = null;
    stopRequested = false;
    appendLog(
      pidsToKill.length === 0
        ? '[qtaskdo] 已停止 NapCat（没有残留进程）'
        : '[qtaskdo] 已停止 NapCat（含其拉起的配套进程）',
    );
  }

  return {
    async start(): Promise<NapCatProcessStatus> {
      // 已在运行：直接回报。
      // 注意 hasLiveProcesses() 也要看：launcher 已退出但 QQ 还活着时，
      // 状态对外仍是 running，此时再点「启动」会起第二个 QQ。
      if (child !== null && (state === 'running' || state === 'starting')) return snapshot();

      // 正在停止：等它停完再启动，否则会复用到上一轮的 promise，
      // 用户以为重启了，实际还跑着旧进程（评审 F4）。
      if (stoppingPromise !== null) {
        await stoppingPromise.catch(() => undefined);
      }

      // 已有一次启动在途：复用同一个 promise，杜绝并发双启
      if (startingPromise !== null) return startingPromise;

      // launcher 已退出但配套进程还活着：不能重复启动，先把名单清理干净
      if (hasLiveProcesses()) {
        return snapshot();
      }

      const attempt = doStart();
      startingPromise = attempt;
      try {
        return await attempt;
      } finally {
        if (startingPromise === attempt) startingPromise = null;
      }
    },

    async stop(): Promise<void> {
      // 记下停止过程，让并发的 start() 能等到它收尾再去 spawn。
      // 否则「停止→启动」会复用在途的启动 promise，用户以为重启了、其实还是旧进程。
      const current = doStop();
      stoppingPromise = current;
      try {
        await current;
      } finally {
        if (stoppingPromise === current) stoppingPromise = null;
      }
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
