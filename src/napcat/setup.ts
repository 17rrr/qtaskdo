import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * NapCat 检测与配置写入。
 *
 * 边界（与维护者确认）：
 * - 只检测、只读写 NapCat 的配置文件、只给出操作指引。
 * - **不下载、不打包、不修改 NapCat 代码**。
 *   NapCat 使用自有许可（Limited Redistribution License，禁止商用、修改后不得公开），
 *   而本项目以 MIT 开源，两者必须是「本程序调用外部程序」的关系。
 *
 * 配置格式依据 NapCat 官方文档：反向 WS 写在
 * `<configDir>/onebot11_<QQ号>.json` 的 `network.websocketClients` 数组里。
 */

export type NapCatStage =
  /** 没找到 NapCat */
  | 'not_installed'
  /** 找到了 NapCat，但还没有任何账号配置（未登录过） */
  | 'no_account'
  /** 有账号配置，但没有指向本程序的 WS 客户端 */
  | 'not_configured'
  /** 配置已写好，但 NapCat 进程没连着 */
  | 'configured_offline'
  /** 已连接 */
  | 'connected';

export interface NapCatAccount {
  /** QQ 号，取自配置文件名 onebot11_<号码>.json */
  qq: string;
  /** 该账号的配置文件绝对路径 */
  configPath: string;
}

export interface NapCatClientEntry {
  name?: string;
  enable?: boolean;
  url?: string;
  token?: string;
  [key: string]: unknown;
}

/** 一份 onebot11 配置的关键部分 */
export interface OneBotConfig {
  network?: {
    httpServers?: unknown[];
    httpClients?: unknown[];
    websocketServers?: unknown[];
    websocketClients?: NapCatClientEntry[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface DetectionResult {
  stage: NapCatStage;
  /** 找到的 NapCat 安装根目录；未安装为 null */
  installDir: string | null;
  /** config 目录；未找到为 null */
  configDir: string | null;
  /** 已发现的账号配置 */
  accounts: NapCatAccount[];
  /** 给用户看的下一步指引 */
  hint: string;
}

export interface NapCatPaths {
  /** NapCat.Shell 根目录（里面有 launcher.bat / config / QQ 等） */
  installDir: string | null;
  configDir: string | null;
}

/** 常见的 NapCat.Shell 安装位置（仅用于「猜」，全部不存在就交由用户手工指定） */
export function candidateInstallDirs(home: string = homedir()): string[] {
  const list = [
    join(home, 'NapCat.Shell'),
    join(home, 'Napcat', 'NapCat.Shell'),
    join(home, 'Desktop', 'NapCat.Shell'),
    join(home, 'Downloads', 'NapCat.Shell'),
    join(home, 'Documents', 'NapCat.Shell'),
    'C:\\NapCat.Shell',
    '/opt/NapCat.Shell',
    '/opt/QQ/resources/app/app_launcher/napcat',
  ];
  return list;
}

/**
 * 判断一个目录像不像 NapCat 安装目录。
 * 判据是「存在 config 子目录」或「有 launcher/napcat 启动脚本」，
 * 不依赖固定文件名，降低版本差异带来的误判。
 */
function looksLikeNapCat(dir: string): boolean {
  if (!existsSync(dir)) return false;
  const markers = ['config', 'launcher.bat', 'napcat.bat', 'launcher.sh', 'napcat.sh', 'qq'];
  return markers.some((m) => existsSync(join(dir, m)));
}

/** 从一个安装目录里定位 config 目录。 */
export function locateConfigDir(installDir: string): string | null {
  const direct = join(installDir, 'config');
  if (existsSync(direct)) return direct;
  // Linux 安装脚本把配置放在 QQ 的 app_launcher/napcat/config
  const nested = join(installDir, 'resources', 'app', 'app_launcher', 'napcat', 'config');
  if (existsSync(nested)) return nested;
  return null;
}

/**
 * 探测 NapCat 安装位置。
 * `userProvided` 优先：用户明确指定了就信他，不再猜。
 */
export function detectNapCat(options: {
  userProvided?: string | null;
  home?: string;
  extraCandidates?: string[];
}): NapCatPaths {
  const home = options.home ?? homedir();

  if (options.userProvided !== undefined && options.userProvided !== null && options.userProvided !== '') {
    const dir = options.userProvided;
    if (looksLikeNapCat(dir) || existsSync(dir)) {
      return { installDir: dir, configDir: locateConfigDir(dir) ?? dir };
    }
    return { installDir: null, configDir: null };
  }

  const candidates = [...(options.extraCandidates ?? []), ...candidateInstallDirs(home)];
  for (const dir of candidates) {
    if (looksLikeNapCat(dir)) {
      return { installDir: dir, configDir: locateConfigDir(dir) };
    }
  }
  return { installDir: null, configDir: null };
}

/** 列出 configDir 下所有 onebot11_<QQ>.json，得到已登录过的账号。 */
export function listAccounts(configDir: string | null): NapCatAccount[] {
  if (configDir === null || !existsSync(configDir)) return [];
  let names: string[];
  try {
    names = readdirSync(configDir);
  } catch {
    return [];
  }

  const accounts: NapCatAccount[] = [];
  for (const name of names) {
    const match = /^onebot11_(\d+)\.json$/.exec(name);
    if (match === null || match[1] === undefined) continue;
    accounts.push({ qq: match[1], configPath: join(configDir, name) });
  }
  return accounts;
}

/** 读取 onebot11 配置。解析失败返回 null（HTTP 5xx 或 400 由调用方决定）。 */
export function readOneBotConfig(path: string): OneBotConfig | null {
  try {
    const text = readFileSync(path, 'utf8');
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as OneBotConfig;
  } catch {
    return null;
  }
}

/** 本程序写入的 WS 客户端名字，用它来识别「这条是我们配的」。 */
export const OUR_CLIENT_NAME = 'qtaskdo';

/**
 * 判断配置里是否已有指向本程序的客户端。
 * 按 name 与 url 双重判断：用户可能手工改过名字，但 url 指过来就算已配置。
 */
export function findOurClient(config: OneBotConfig, targetUrl: string): NapCatClientEntry | null {
  const clients = config.network?.websocketClients;
  if (!Array.isArray(clients)) return null;
  for (const entry of clients) {
    if (typeof entry !== 'object' || entry === null) continue;
    if (entry.name === OUR_CLIENT_NAME) return entry;
    if (entry.url === targetUrl) return entry;
  }
  return null;
}

export interface WriteResult {
  /** 是否真的写入了文件（配置已存在且一致时为 false） */
  changed: boolean;
  configPath: string;
  /** 写入前的备份路径，没有备份则为 null */
  backupPath: string | null;
}

/**
 * 把一个反向 WS 客户端写进配置，指向本程序。
 *
 * 设计取舍：
 * - 保留配置文件里其它所有字段与其它客户端，只增改我们这一条。
 * - 写前备份为 `.bak`，用户可随时手工回滚。
 * - 已存在且内容一致时不动文件，避免无谓改写。
 * - 不写注释：NapCat 文档提示低版本会因注释解析失败（v4.4.7 以下）。
 */
export function ensureOurClient(
  configPath: string,
  options: { targetUrl: string; token: string },
): WriteResult {
  const existing = readOneBotConfig(configPath) ?? {};
  const config: OneBotConfig = existing;

  const network = config.network ?? {};
  const clients = Array.isArray(network.websocketClients) ? network.websocketClients : [];

  const desired: NapCatClientEntry = {
    name: OUR_CLIENT_NAME,
    enable: true,
    url: options.targetUrl,
    messagePostFormat: 'array',
    reportSelfMessage: false,
    reconnectInterval: 5000,
    token: options.token,
    debug: false,
    heartInterval: 30000,
  };

  const index = clients.findIndex((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    return entry.name === OUR_CLIENT_NAME || entry.url === options.targetUrl;
  });

  let changed = false;
  if (index === -1) {
    clients.push(desired);
    changed = true;
  } else {
    const current = clients[index] ?? {};
    const merged: NapCatClientEntry = { ...current, ...desired };
    // 逐字段比较，避免仅仅因键顺序不同就重写文件
    if (JSON.stringify(current) !== JSON.stringify(merged)) {
      clients[index] = merged;
      changed = true;
    }
  }

  if (!changed) {
    return { changed: false, configPath, backupPath: null };
  }

  network.websocketClients = clients;
  config.network = network;

  mkdirSync(join(configPath, '..'), { recursive: true });
  const backupPath = `${configPath}.bak`;
  if (existsSync(configPath)) {
    writeFileSync(backupPath, readFileSync(configPath));
  }
  // 2 空格缩进 + 换行结尾，和 NapCat 自己的写法保持一致
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  return { changed: true, configPath, backupPath };
}

/** 判定当前处于哪个阶段，并给出对应的下一步。 */
export function describeStage(options: {
  paths: NapCatPaths;
  accounts: NapCatAccount[];
  /** 本程序是否已连上 NapCat（由 OneBot 服务端状态决定） */
  connected: boolean;
  /** 目标 URL，例如 ws://127.0.0.1:16700 */
  targetUrl: string;
}): DetectionResult {
  const { paths, accounts, connected, targetUrl } = options;

  if (paths.installDir === null) {
    return {
      stage: 'not_installed',
      installDir: null,
      configDir: null,
      accounts: [],
      hint:
        '没找到 NapCat。请先安装（可选，不装也能手动录待办）：' +
        '到 NapCat Releases 下载 NapCat.Shell.zip 解压，双击 launcher.bat 登录 QQ。' +
        '装好后回到本页点「重新检测」，或手工填写安装路径。',
    };
  }

  if (accounts.length === 0) {
    return {
      stage: 'no_account',
      installDir: paths.installDir,
      configDir: paths.configDir,
      accounts: [],
      hint:
        '已找到 NapCat，但还没有登录记录。请启动 NapCat 并用 QQ 扫码登录一次，' +
        '登录后会生成配置文件，再回来点「重新检测」。',
    };
  }

  // 至少有一个账号的配置里已经指向本程序
  let configured = false;
  for (const account of accounts) {
    const config = readOneBotConfig(account.configPath);
    if (config !== null && findOurClient(config, targetUrl) !== null) {
      configured = true;
      break;
    }
  }

  if (!configured) {
    return {
      stage: 'not_configured',
      installDir: paths.installDir,
      configDir: paths.configDir,
      accounts,
      hint:
        'NapCat 已登录，但还没把消息转发给本程序。点下面「写入配置」自动完成，' +
        '或手工在 NapCat WebUI 的「网络配置」里新建一个 WebSocket 客户端，' +
        `URL 填 ${targetUrl}，Token 填与本程序一致。`,
    };
  }

  if (!connected) {
    return {
      stage: 'configured_offline',
      installDir: paths.installDir,
      configDir: paths.configDir,
      accounts,
      hint:
        '配置已写好，但 NapCat 当前没连上来。请确认 NapCat 正在运行并已登录 QQ；' +
        '如果 NapCat 里该客户端未启用，请在 NapCat WebUI 中勾选启用。',
    };
  }

  return {
    stage: 'connected',
    installDir: paths.installDir,
    configDir: paths.configDir,
    accounts,
    hint: 'NapCat 已连接，群消息正在流入。到群里发一条消息试试。',
  };
}
