import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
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
    // Linux 一键脚本的官方安装位置（~/Napcat 本身就是安装根目录，不是它的子目录）
    join(home, 'Napcat'),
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
 * 常见父目录。NapCat 官方安装方式解压出来的目录名是带版本号的
 * （`NapCat.4.8.113.Shell`），所以只能从父目录去扫，不能写死名字。
 */
export function candidateParentDirs(home: string = homedir()): string[] {
  return [
    home,
    join(home, 'Desktop'),
    join(home, 'Downloads'),
    join(home, 'Documents'),
    // Linux 一键脚本装到 ~/Napcat
    join(home, 'Napcat'),
    'C:\\',
    '/opt',
  ];
}

/**
 * 在一批父目录下扫出形如 `NapCat.<版本>.Shell` 的子目录。
 *
 * 只扫一层、只扫固定父目录：全盘搜索会慢到不可接受，而安装位置基本就那几处。
 * 扫不动（不存在 / 无权限）就当没找到 —— 检测路径永远不能抛错。
 */
export function discoverShellDirs(parentDirs: string[]): string[] {
  const found: Array<{ dir: string; name: string }> = [];
  for (const parent of parentDirs) {
    let names: string[];
    try {
      names = readdirSync(parent);
    } catch {
      continue;
    }
    for (const name of names) {
      if (/^napcat.*\.shell$/i.test(name)) found.push({ dir: join(parent, name), name });
    }
  }
  // 全局按版本排序，而不是「先按父目录、再按版本」：
  // 用户常常把新版本解压到别处、旧版本还留在 home 下，
  // 逐父目录排的话那份旧的会优先，面板于是去启停一个过时的版本。
  found.sort((a, b) => compareShellDirNames(a.name, b.name));
  return found.map((entry) => entry.dir);
}

/**
 * 按目录名里的数字段逐段比较，大的排前面。
 * 没有数字段时退化为字符串降序 —— 只是启发式，不是版本承诺。
 */
function compareShellDirNames(a: string, b: string): number {
  const na = a.match(/\d+/g) ?? [];
  const nb = b.match(/\d+/g) ?? [];
  // 只要有一边带数字就走数值比较。`NapCat.Shell`（没有版本号）必须排在所有
  // 版本化目录之后：否则用户把旧的无版本副本人为留在 ~ 下，面板会优先用它，
  // 正是这个提交要消灭的那个场景。缺的段按 0 算。
  if (na.length > 0 || nb.length > 0) {
    for (let i = 0; i < Math.max(na.length, nb.length); i += 1) {
      const va = Number(na[i] ?? '0');
      const vb = Number(nb[i] ?? '0');
      if (va !== vb) return vb - va;
    }
  }
  if (a === b) return 0;
  return a < b ? 1 : -1;
}

/**
 * 判断一个目录像不像 NapCat 安装目录。
 * 判据是「存在 config 子目录」或「有 launcher/napcat 启动脚本」，
 * 不依赖固定文件名，降低版本差异带来的误判。
 */
function looksLikeNapCat(dir: string): boolean {
  if (!existsSync(dir)) return false;
  const markers = [
    'config',
    'launcher.bat',
    'napcat.bat',
    'launcher.sh',
    'napcat.sh',
    'qq',
    // Linux 一键脚本：QQ 在 opt/QQ 下，根目录本身没有上面的任何标记。
    // 认到 `app_launcher/napcat` 这一层而不是 `opt/QQ`：后者会把任意解压在
    // ~/Napcat 下的 QQ 安装包目录当成「已装 NapCat」，面板于是误导用户去
    // 扫码登录一个并不存在的程序。
    join('opt', 'QQ', 'resources', 'app', 'app_launcher', 'napcat'),
  ];
  return markers.some((m) => existsSync(join(dir, m)));
}

/**
 * 从一个安装目录里定位 config 目录。
 *
 * 官方三种布局：
 * - Windows Shell / 一键包：`<installDir>/config`
 * - Linux 一键脚本：`<installDir>/opt/QQ/resources/app/app_launcher/napcat/config`
 * - Framework 注入：`<installDir>/resources/app/app_launcher/napcat/config`
 *
 * 用「前缀 × 相对路径」穷举，找到就返回。目录名固定，不猜。
 */
export function locateConfigDir(installDir: string): string | null {
  const prefixes = ['', join('opt', 'QQ')];
  const suffixes = ['config', join('resources', 'app', 'app_launcher', 'napcat', 'config')];

  for (const prefix of prefixes) {
    for (const suffix of suffixes) {
      const candidate = prefix === '' ? join(installDir, suffix) : join(installDir, prefix, suffix);
      if (existsSync(candidate)) return candidate;
    }
  }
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
  /**
   * 要扫的父目录。默认用 `candidateParentDirs(home)`。
   * 提供它主要是为了测试：测试不该依赖宿主机真实存在哪些目录。
   */
  parentDirs?: string[];
}): NapCatPaths {
  const home = options.home ?? homedir();

  if (options.userProvided !== undefined && options.userProvided !== null && options.userProvided !== '') {
    const dir = options.userProvided;
    if (looksLikeNapCat(dir) || existsSync(dir)) {
      return { installDir: dir, configDir: locateConfigDir(dir) ?? dir };
    }
    return { installDir: null, configDir: null };
  }

  const candidates = [
    ...(options.extraCandidates ?? []),
    ...discoverShellDirs(options.parentDirs ?? candidateParentDirs(home)),
    ...candidateInstallDirs(home),
  ];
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

/** NapCat 自带 WebUI 的访问信息。它默认绑 0.0.0.0:6099，token 在 webui.json 里。 */
export interface WebuiInfo {
  /** 可直接打开的面板地址；host 已归一到回环地址，含 token 查询参数 */
  url: string;
  /** port 为 0 时官方语义是「禁用」，此时 url 为空串 */
  enabled: boolean;
}

/**
 * 这些 host 都表示「监听全部网卡」或在双栈下等价于本机，对用户来说可以用 127.0.0.1 访问。
 *
 * 注意 `::1` / `[::1]` 不在这里：IPv6 回环与 IPv4 回环是两个不同的 socket，
 * NapCat 只监听 `::1` 时，指向 `127.0.0.1` 的链接只会 ECONNREFUSED。
 * 它们走下面的方括号分支，保持 `http://[::1]:6099/webui` 不变。
 */
const LOOPBACK_HOSTS = new Set(['', '0.0.0.0', '::', '[::]', '::0', 'localhost']);

/**
 * 读取 `<configDir>/webui.json`，拼出可点击的 WebUI 地址。
 *
 * 这是「拿不到 qrcode.png」时的兜底：官方文档保证 WebUI 存在且带扫码入口，
 * 而 qrcode.png 的路径依赖 NapCat 的 cachePath 配置，我们只能猜。
 *
 * 任何异常都返回 null —— 这是增强路径，绝不能因为它让检测整体失败。
 */
export function readWebuiInfo(configDir: string | null): WebuiInfo | null {
  if (configDir === null) return null;

  const path = join(configDir, 'webui.json');
  if (!existsSync(path)) return null;

  let parsed: unknown;
  try {
    parsed = parseConfigText(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

  const raw = parsed as { host?: unknown; port?: unknown; token?: unknown };

  // port 可以是数字或数字字符串；其余一律视为非法
  const port =
    typeof raw.port === 'number'
      ? raw.port
      : typeof raw.port === 'string' && raw.port.trim() !== ''
        ? Number(raw.port)
        : Number.NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65535) return null;
  if (port === 0) return { url: '', enabled: false };

  const hostRaw = typeof raw.host === 'string' ? raw.host.trim() : '';
  const normalized = LOOPBACK_HOSTS.has(hostRaw.toLowerCase()) ? '127.0.0.1' : hostRaw;
  // IPv6 字面量必须带方括号，否则拼出来的 URL 连 `new URL()` 都过不了，
  // 面板上的兑底按钮点了打不开。非回环的 IPv6 地址我们保留，只是补上方括号。
  const host =
    normalized.includes(':') && !normalized.startsWith('[') ? `[${normalized}]` : normalized;

  try {
    const token = typeof raw.token === 'string' ? raw.token.trim() : '';
    const query = token === '' ? '' : `?token=${encodeURIComponent(token)}`;
    return { url: `http://${host}:${String(port)}/webui${query}`, enabled: true };
  } catch {
    // 孤立代理项（如 `"\ud800"`）会让 encodeURIComponent 抛 URIError。
    // 这是「增强路径」，不能因为一个坏 token 把整个检测搞挂，当作没有 WebUI。
    return null;
  }
}

/**
 * 读取 onebot11 配置。解析失败返回 null。
 *
 * NapCat 的配置是 **json5**：官方模板自带注释，用户也常手工加注释。
 * 所以这里不能只用 JSON.parse —— 它遇到行注释或块注释就抛错。
 *
 * 处理办法：先尝试严格 JSON；失败则剥掉注释再试一次（保守处理：
 * 只删注释，不动字符串字面量里的内容）。两者都失败才返回 null。
 *
 * 另：剥掉 UTF-8 BOM。记事本、PowerShell 的 `Out-File`、部分编辑器都会写 BOM，
 * 而 `JSON.parse` 遇到 BOM 直接抛错 —— 早期实现因此把用户的配置当成空文件覆盖了。
 */
export function readOneBotConfig(path: string): OneBotConfig | null {
  try {
    const text = readFileSync(path, 'utf8');
    const parsed = parseConfigText(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as OneBotConfig;
  } catch {
    return null;
  }
}

/**
 * 解析配置文本：严格 JSON 优先，失败则去掉注释再试。
 *
 * 去注释时必须保护字符串字面量 —— 用户的 url 或备注里可能含 `//`
 * （例如 `https://...`），粗暴的正则会把它们截断。
 */
export function parseConfigText(text: string): unknown {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  try {
    return JSON.parse(withoutBom);
  } catch {
    // 继续尝试宽松解析
  }

  // NapCat 的配置其实是 JSON5：注释、单引号字符串、尾随逗号、无引号键都合法。
  // 只剥注释是不够的 —— 实测这几种写法会让解析失败，而解析失败会触发
  // 「拒绝写入」的保护，于是这类用户永远没法用面板写配置（可用性缺口，不是数据损坏）。
  // 所以这里做一套宽容解析：剥注释 → 归一双引号与键名 → 删尾逗号。
  const relaxed = stripTrailingCommas(normalizeJson5(withoutBom));
  if (relaxed === withoutBom) {
    // 完全没改动，说明不是 JSON5 写法；原样再试一次（让原始错误抛出）
    return JSON.parse(withoutBom);
  }
  try {
    return JSON.parse(relaxed);
  } catch (error) {
    // 归一之后仍解析不了：把原始文本的错误抛出去，信息更贴近用户看到的文件
    void error;
    return JSON.parse(withoutBom);
  }
}

/**
 * 把 JSON5 的写法归一成严格 JSON 能接受的文本。
 *
 * 处理三件事（都在字符串外才动手）：
 * - 剥注释；
 * - 单引号字符串 → 双引号（内部的 `"` 转义、内部的 `\'` 还原）；
 * - 无引号的对象键 → 加双引号。
 *
 * 尾随逗号在最后统一删（stripTrailingCommas）。
 */
export function normalizeJson5(text: string): string {
  const stripped = stripJsonComments(text);
  let out = '';
  let i = 0;
  let changed = stripped !== text;

  while (i < stripped.length) {
    const ch = stripped[i] ?? '';

    // 单引号字符串 → 双引号字符串
    if (ch === "'") {
      changed = true;
      i += 1;
      let buf = '';
      while (i < stripped.length) {
        const c = stripped[i] ?? '';
        if (c === '\\') {
          const esc = stripped[i + 1] ?? '';
          // \' 在 JSON5 里表示单引号，转成 JSON 的双引号字符串里要写 '
          if (esc === "'") {
            buf += "'";
          } else if (esc === '"') {
            buf += '\\"';
          } else {
            buf += c + esc;
          }
          i += 2;
          continue;
        }
        if (c === "'") {
          i += 1;
          break;
        }
        // 双引号在双引号字符串里要转义
        if (c === '"') {
          buf += '\\"';
          i += 1;
          continue;
        }
        buf += c;
        i += 1;
      }
      out += `"${buf}"`;
      continue;
    }

    // 双引号字符串原样搬运
    if (ch === '"') {
      out += ch;
      i += 1;
      while (i < stripped.length) {
        const c = stripped[i] ?? '';
        out += c;
        i += 1;
        if (c === '\\') {
          out += stripped[i] ?? '';
          i += 1;
          continue;
        }
        if (c === '"') break;
      }
      continue;
    }

    // 无引号键：出现在 { 或 , 之后、非引号的标识符
    if (ch === '{' || ch === ',') {
      out += ch;
      i += 1;
      // 跳过空白
      let ws = '';
      while (i < stripped.length && /\s/.test(stripped[i] ?? '')) {
        ws += stripped[i];
        i += 1;
      }
      const identMatch = /^([A-Za-z_$][\w$]*)\s*:/.exec(stripped.slice(i));
      if (identMatch !== null && identMatch[1] !== undefined) {
        changed = true;
        out += `${ws}"${identMatch[1]}":`;
        i += identMatch[0].length;
        continue;
      }
      out += ws;
      continue;
    }

    out += ch;
    i += 1;
  }

  return changed ? out : text;
}

/** 删掉对象/数组里多余的尾逗号（`[1,2,]` → `[1,2]`），字符串内不动。 */
export function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      // 往后看：若下一个非空白字符是 } 或 ]，就丢掉这个逗号
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] ?? '')) j += 1;
      const nextCh = text[j] ?? '';
      if (nextCh === '}' || nextCh === ']') continue;
    }
    out += ch;
  }
  return out;
}

/**
 * 去掉 JSON5 风格的注释，同时保护字符串字面量。
 *
 * 逐字符扫描，记录是否在字符串内，只在字符串外处理行注释与块注释。
 *
 * 字符串要同时认 `"` 和 `'`：JSON5 允许单引号字符串，而单引号串里常出现
 * `https://...` 这种双斜杠 —— 不认单引号就会把 `//` 当注释，把串截断。
 * 实测过：`{ 'musicSignUrl': 'https://a//b' }` 会被截成 `'https:`。
 */
export function stripJsonComments(text: string): string {
  let out = '';
  /** 当前所处字符串的引号；null 表示不在字符串里 */
  let quote: '"' | "'" | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    const next = text[i + 1] ?? '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      } else if (ch === '\n') {
        // 保留换行，避免行号信息丢失
        out += ch;
      }
      continue;
    }

    if (quote !== null) {
      out += ch;
      if (ch === '\\') {
        // 转义字符，连同下一个一起原样输出
        const escaped = text[i + 1];
        if (escaped !== undefined) {
          out += escaped;
          i += 1;
        }
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }

    out += ch;
  }

  return out;
}

/** 本程序写入的 WS 客户端名字，用它来识别「这条是我们配的」。 */
export const OUR_CLIENT_NAME = 'qtaskdo';

/**
 * 判断配置里是否已有**指向本程序当前地址**的客户端。
 *
 * 只按 name 判定是不够的：name 是固定的 'qtaskdo'，但 url 里带着端口。
 * `ONEBOT_WS_PORT=0` 时端口由系统随机分配，**每次重启都会变**，
 * 于是配置里的 url 早就失效了。若只看 name 就报「已配置」，
 * 面板会一直显示「请确认 NapCat 正在运行」—— 把「端口写错了」
 * 误导成「你没开 NapCat」，用户根本不会有理由去点「写入配置」。
 *
 * 判定标准（必须同时满足）：
 * - 指向当前地址 targetUrl；
 * - token 与本程序一致（用户自己的客户端可能指向同一地址但 token 不同，
 *   那种情况 NapCat 连不上我们，若判定成「已配置」面板就会隐藏「写入配置」，
 *   用户被卡在「已配置但连不上」的死路上，且没有任何按钮可点）。
 *
 * 只按 url 判定是不够的：用户的某个自定义客户端恰好指向同一地址、
 * 但 token 是别人的，就会出现上面那条死路。
 */
export function findOurClient(
  config: OneBotConfig,
  targetUrl: string,
  expectedToken: string | null = null,
): NapCatClientEntry | null {
  const clients = config.network?.websocketClients;
  if (!Array.isArray(clients)) return null;
  for (const entry of clients) {
    if (typeof entry !== 'object' || entry === null) continue;
    if (entry.url !== targetUrl) continue;
    // token 必须一致。历史配置里可能没有 token 字段，按空串处理。
    if ((entry.token ?? '') === (expectedToken ?? '')) return entry;
  }
  return null;
}

/**
 * 配置里是否存在名为 qtaskdo 的客户端，但**指向的地址已经变了**。
 *
 * 用于给用户一个明确的提示：「你配过一个，但它指向旧端口」。
 */
export function findStaleOurClient(
  config: OneBotConfig,
  targetUrl: string,
): NapCatClientEntry | null {
  const clients = config.network?.websocketClients;
  if (!Array.isArray(clients)) return null;
  for (const entry of clients) {
    if (typeof entry !== 'object' || entry === null) continue;
    if (entry.name === OUR_CLIENT_NAME && entry.url !== targetUrl) return entry;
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
 * - **解析失败时拒绝写入**（见下方说明），绝不把用户配置当成空文件覆盖。
 */
export function ensureOurClient(
  configPath: string,
  options: { targetUrl: string; token: string },
): WriteResult {
  const exists = existsSync(configPath);
  const existing = exists ? readOneBotConfig(configPath) : {};

  // 关键防线：文件存在但读不懂时，**不能**当成空配置继续写。
  //
  // 早期实现走 `?? {}` 分支，实测后果是把用户已有的 httpServers 与
  // musicSignUrl **整个抹掉**，只留下我们写的客户端——虽然留了 .bak，
  // 但用户不会知道要去那里恢复。
  //
  // 现在：能读懂（含 json5 注释）就保留原样改；实在读不懂就报错，
  // 宁可让用户手工配，也不能毁掉他的配置。
  if (exists && existing === null) {
    throw new Error(
      `无法解析 ${configPath}。为避免覆盖你已有的配置，本次未做任何修改。` +
        '请在 NapCat WebUI 里手工新建 WebSocket 客户端，或先修正该文件的 JSON 格式。',
    );
  }

  const config: OneBotConfig = existing ?? {};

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
    // 备份只写一次：如果 .bak 已经是「用户原始版本」，就别用我们改过的版本盖掉它。
    //
    // 早期实现每次写入都覆盖 .bak，于是第二次写入时备份里已经是「被我们改过」的
    // 文件 —— 若第一次写入就破坏了数据，用户按提示从 .bak 恢复会拿到一份坏的。
    if (!existsSync(backupPath)) {
      writeFileSync(backupPath, readFileSync(configPath));
    }
  }

  // 原子写：先写临时文件再 rename。
  // 直接 writeFileSync 若在写到一半时进程被杀，文件会截断成半个 JSON；
  // 下次启动读它得到 null，若那时又走了「当成空配置」的老路，就是一次数据丢失。
  // rename 在同一文件系统内是原子的。
  const content = `${JSON.stringify(config, null, 2)}\n`;
  const tempPath = `${configPath}.tmp-${String(process.pid)}`;
  try {
    writeFileSync(tempPath, content);
    renameSync(tempPath, configPath);
  } catch (error) {
    // 清理临时文件，别留垃圾
    try {
      if (existsSync(tempPath)) rmSync(tempPath, { force: true });
    } catch {
      // 忽略
    }
    throw error;
  }

  return { changed: true, configPath, backupPath: existsSync(backupPath) ? backupPath : null };
}

/** 判定当前处于哪个阶段，并给出对应的下一步。 */
export function describeStage(options: {
  paths: NapCatPaths;
  accounts: NapCatAccount[];
  /** 本程序是否已连上 NapCat（由 OneBot 服务端状态决定） */
  connected: boolean;
  /** 目标 URL，例如 ws://127.0.0.1:16700 */
  targetUrl: string;
  /**
   * 本程序要求的 token。传了才能判定「已配置」是否为真：
   * 用户自己的客户端可能指向同一地址但 token 不同，那样 NapCat 连不上我们。
   */
  expectedToken?: string | null;
}): DetectionResult {
  const { paths, accounts, connected, targetUrl } = options;
  const expectedToken = options.expectedToken ?? null;

  if (paths.installDir === null) {
    return {
      stage: 'not_installed',
      installDir: null,
      configDir: null,
      accounts: [],
      hint:
        '没找到 NapCat（可选，不装也能手动录待办）。' +
        'Windows 一键安装：到 NapCat Releases 下载 NapCat.Shell.Windows.OneKey.zip，' +
        '解压后运行 NapCatInstaller.exe，完成后进入 NapCat.XXXX.Shell 目录（名字带版本号），双击 napcat.bat。' +
        '手动安装则解压 NapCat.Shell.zip 并双击 launcher.bat（Win10 用 launcher-win10.bat）。' +
        'Linux 用官方一键脚本，默认装到 ~/Napcat。' +
        '装在别处时请在 .env 里用 NAPCAT_DIR 指定路径，然后回来点「重新检测」。',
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
  // 但存在「配过、却指向旧地址」的客户端 —— 端口变了就会这样
  let stale: { qq: string; url: string } | null = null;
  for (const account of accounts) {
    const config = readOneBotConfig(account.configPath);
    if (config === null) continue;
    if (findOurClient(config, targetUrl, expectedToken) !== null) {
      configured = true;
      break;
    }
    const old = findStaleOurClient(config, targetUrl);
    if (old !== null && stale === null) {
      stale = { qq: account.qq, url: old.url ?? '(未知)' };
    }
  }

  if (!configured) {
    return {
      stage: 'not_configured',
      installDir: paths.installDir,
      configDir: paths.configDir,
      accounts,
      hint:
        stale === null
          ? 'NapCat 已登录，但还没把消息转发给本程序。点下面「写入配置」自动完成，' +
            '或手工在 NapCat WebUI 的「网络配置」里新建一个 WebSocket 客户端，' +
            `URL 填 ${targetUrl}，Token 填与本程序一致。`
          : `NapCat 里已有一条 qtaskdo 客户端，但它指向的是旧地址 ${stale.url}，` +
            `而本程序现在监听 ${targetUrl}（端口每次重启可能变化）。` +
            '点下面「写入配置」更新地址即可。',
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
