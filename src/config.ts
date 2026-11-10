import { isValidTimeZone } from './time.ts';

/** AI 服务配置。未配置时仍可取题，只是不自动生成答案草稿。 */
export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 单次调用超时（毫秒） */
  timeoutMs: number;
}

/**
 * 学习通认证方式。
 *
 * 产品默认让用户只提供账号密码：进程启动时登录，会话过期自动重登，密码只
 * 存在于进程内存。Cookie 模式保留给调试、测试，以及不方便在环境里放密码的
 * 部署；两种方式互斥，避免「配了 Cookie 又配密码」时行为不明确。
 */
export type ChaoxingAuth =
  | { kind: 'cookie'; cookie: string }
  | { kind: 'password'; username: string; password: string; fid: string | null };

/** 学习通作业同步配置。 */
export interface ChaoxingConfig {
  auth: ChaoxingAuth;
  /** 轮询间隔（毫秒） */
  pollMs: number;
  /** 学习通 Web 基址，测试可指向本地假端点 */
  baseUrl: string;
  /** 登录服务基址，测试可指向本地假端点 */
  loginBaseUrl: string;
}

export interface Config {
  /** 面板端口 */
  httpPort: number;
  /** 面板监听地址，默认 127.0.0.1（仅本机可访问） */
  httpHost: string;
  /** 面板访问口令；非回环地址时必填 */
  httpPassword: string | null;
  /** 数据库目录；`:memory:` 表示内存库（测试用） */
  dataDir: string;
  /** 时区，决定相对时间换算与展示 */
  timeZone: string;
  /** AI 配置；null 表示未配置，仍可只取题 */
  ai: AiConfig | null;
  /** 学习通作业同步配置。当前产品只服务学习通，因此必填 */
  chaoxing: ChaoxingConfig;
}

export interface LoadResult {
  config: Config | null;
  errors: string[];
}

const DEFAULT_HTTP_PORT = 8787;
const DEFAULT_DATA_DIR = 'data';
const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
const DEFAULT_AI_TIMEOUT_MS = 60 * 1000;
const DEFAULT_HTTP_HOST = '127.0.0.1';
const DEFAULT_CHAOXING_BASE_URL = 'https://mooc1.chaoxing.com';
const DEFAULT_CHAOXING_LOGIN_BASE_URL = 'https://passport2.chaoxing.com';
const DEFAULT_CHAOXING_POLL_MS = 30 * 60 * 1000;
/** 学习通有风控，轮询不能太快；一分钟是硬下限。 */
const MIN_CHAOXING_POLL_MS = 60 * 1000;

function isLoopbackHost(hostname: string): boolean {
  // URL.hostname 对 IPv6 会保留方括号（如 [::1]），比较前去掉。
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function loadConfig(env: Record<string, string | undefined>): LoadResult {
  const errors: string[] = [];

  const port = (key: string, fallback: number): number => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') return fallback;
    const n = Number(raw);
    // 0 表示由操作系统分配端口（测试用），其余必须在合法端口范围内。
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
      errors.push(`配置 ${key} 必须是 0-65535 之间的整数，当前为 "${raw}"`);
      return fallback;
    }
    return n;
  };

  /** 正整数配置项。min 为下界（含）。 */
  const positiveInt = (key: string, fallback: number, min: number): number => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) {
      errors.push(`配置 ${key} 必须是不小于 ${min} 的整数，当前为 "${raw}"`);
      return fallback;
    }
    return n;
  };

  const optional = (key: string): string | undefined => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') return undefined;
    return raw.trim();
  };

  /**
   * 与 optional 相同，但保留原始空白。
   * 密码可能以空格开头/结尾，不能在这里 trim；账号在 auth 模块里单独 trim。
   */
  const optionalRaw = (key: string): string | undefined => {
    const raw = env[key];
    if (raw === undefined || raw === '') return undefined;
    return raw;
  };

  /**
   * 校验并规范化 HTTP 基址：只保留 origin + pathname，不允许账号、查询串、
   * 片段；明文 http 只允许回环地址，避免会话 Cookie / 密码明文过网。
   */
  const httpBaseUrl = (key: string, raw: string): string => {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('unsupported protocol');
      }
      if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
        errors.push(
          `配置 ${key} 使用明文 http 时只允许回环地址（127.0.0.1 / localhost / ::1），其余必须用 https`,
        );
      }
      if (
        parsed.username !== '' ||
        parsed.password !== '' ||
        parsed.search !== '' ||
        parsed.hash !== ''
      ) {
        errors.push(`配置 ${key} 不能包含账号、查询串或片段，只填 scheme + host + 可选路径`);
      }
      return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    } catch {
      errors.push(`配置 ${key} 不是合法的 http(s) URL，当前为 "${raw}"`);
      return raw.replace(/\/+$/, '');
    }
  };

  const httpPort = port('HTTP_PORT', DEFAULT_HTTP_PORT);

  // 面板默认只监听回环地址：不配置就绝不暴露到局域网。
  const httpHost = optional('HTTP_HOST') ?? DEFAULT_HTTP_HOST;
  // 外网访问必须显式设口令，否则任何人都能改你的作业。
  const httpPassword = optional('HTTP_PASSWORD') ?? null;
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
  if (!loopbackHosts.has(httpHost) && httpPassword === null) {
    errors.push(
      `配置 HTTP_HOST=${httpHost} 不是回环地址，必须同时设置 HTTP_PASSWORD，否则面板会对局域网无口令开放`,
    );
  }

  const dataDir = optional('DATA_DIR') ?? DEFAULT_DATA_DIR;
  const timeZone = optional('TZ') ?? DEFAULT_TIME_ZONE;
  if (!isValidTimeZone(timeZone)) {
    errors.push(`配置 TZ 不是合法时区名，当前为 "${timeZone}"`);
  }

  const aiTimeoutMs = positiveInt('AI_TIMEOUT_MS', DEFAULT_AI_TIMEOUT_MS, 1);

  // AI 是可选层：三项齐全才启用，缺任一项则只能取题、不能自动生成答案。
  // 不把 AI 设为必填，是为了让「只想先跑通取题链路」和测试环境都能启动。
  const aiBaseUrl = optional('AI_BASE_URL');
  const aiApiKey = optional('AI_API_KEY');
  const aiModel = optional('AI_MODEL');

  let ai: AiConfig | null = null;
  // 用显式 && 连判而不是 filter 计数 + 类型断言：这样三个变量在同一处被收窄成 string，
  // 不需要 `as string`，将来加字段也不会漏判。
  if (aiBaseUrl !== undefined && aiApiKey !== undefined && aiModel !== undefined) {
    ai = {
      baseUrl: aiBaseUrl,
      apiKey: aiApiKey,
      model: aiModel,
      timeoutMs: aiTimeoutMs,
    };
  } else if (aiBaseUrl !== undefined || aiApiKey !== undefined || aiModel !== undefined) {
    // 配一半比不配更危险：会静默不生成答案且没人知道。直接判配置错误。
    const missing = [
      aiBaseUrl === undefined ? 'AI_BASE_URL' : null,
      aiApiKey === undefined ? 'AI_API_KEY' : null,
      aiModel === undefined ? 'AI_MODEL' : null,
    ].filter((k): k is string => k !== null);
    errors.push(`AI 配置不完整，缺少 ${missing.join(', ')}（三项都填才启用 AI，否则请全部留空）`);
  }

  // 学习通是唯一来源：账号密码是产品默认，Cookie 保留为兼容/调试模式。
  // 两者互斥，避免「Cookie 已过期但账号密码可用」时行为取决于实现细节。
  const chaoxingUsername = optional('CHAOXING_USERNAME');
  const chaoxingPassword = optionalRaw('CHAOXING_PASSWORD');
  const chaoxingCookie = optional('CHAOXING_COOKIE');
  const hasUsername = chaoxingUsername !== undefined;
  const hasPassword = chaoxingPassword !== undefined;
  const hasAnyPasswordCredential = hasUsername || hasPassword;

  if (chaoxingPassword !== undefined && chaoxingPassword.trim() === '') {
    errors.push('配置 CHAOXING_PASSWORD 不能只包含空白字符');
  }

  let chaoxing: ChaoxingConfig | null = null;
  if (hasAnyPasswordCredential && chaoxingCookie !== undefined) {
    // 先报冲突，再报缺项：用户已经有一只脚踩在两种模式上时，
    // 先告诉他「只能留一种」比只报「密码没填」更接近真实修复动作。
    errors.push('学习通账号密码与 CHAOXING_COOKIE 只能配置一种');
  } else if (hasUsername !== hasPassword) {
    errors.push(
      '学习通账号密码配置不完整，必须同时设置 CHAOXING_USERNAME 和 CHAOXING_PASSWORD',
    );
  } else if (chaoxingUsername !== undefined && chaoxingPassword !== undefined) {
    const chaoxingPollMs = positiveInt(
      'CHAOXING_POLL_MS',
      DEFAULT_CHAOXING_POLL_MS,
      MIN_CHAOXING_POLL_MS,
    );
    const chaoxingBaseUrl = httpBaseUrl(
      'CHAOXING_BASE_URL',
      optional('CHAOXING_BASE_URL') ?? DEFAULT_CHAOXING_BASE_URL,
    );
    const loginBaseUrl = httpBaseUrl(
      'CHAOXING_LOGIN_BASE_URL',
      optional('CHAOXING_LOGIN_BASE_URL') ?? DEFAULT_CHAOXING_LOGIN_BASE_URL,
    );

    chaoxing = {
      auth: {
        kind: 'password',
        username: chaoxingUsername,
        password: chaoxingPassword,
        fid: optional('CHAOXING_FID') ?? null,
      },
      pollMs: chaoxingPollMs,
      baseUrl: chaoxingBaseUrl,
      loginBaseUrl,
    };
  } else if (chaoxingCookie !== undefined) {
    // Cookie 会原样放进 HTTP 头。控制字符（含 CR/LF/NUL）会破坏请求或造成头注入，
    // 统一在这里拒绝，让配置错误在启动时暴露，而不是变成运行时同步失败。
    if (/[\u0000-\u001f\u007f]/.test(chaoxingCookie)) {
      errors.push('配置 CHAOXING_COOKIE 不能包含控制字符（换行、制表符等）');
    }

    const chaoxingPollMs = positiveInt(
      'CHAOXING_POLL_MS',
      DEFAULT_CHAOXING_POLL_MS,
      MIN_CHAOXING_POLL_MS,
    );
    chaoxing = {
      auth: { kind: 'cookie', cookie: chaoxingCookie },
      pollMs: chaoxingPollMs,
      baseUrl: httpBaseUrl(
        'CHAOXING_BASE_URL',
        optional('CHAOXING_BASE_URL') ?? DEFAULT_CHAOXING_BASE_URL,
      ),
      loginBaseUrl: DEFAULT_CHAOXING_LOGIN_BASE_URL,
    };
  }

  // 已经有具体的 Chaoxing 配置错误时，不再补一条「必须配置」，否则会给用户
  // 一个与真实修复动作相矛盾的提示（例如「账号密码与 Cookie 只能留一种」）。
  if (
    chaoxing === null &&
    !errors.some((error) => error.includes('学习通') || error.includes('CHAOXING_'))
  ) {
    errors.push(
      '必须配置学习通账号密码（CHAOXING_USERNAME / CHAOXING_PASSWORD）或 CHAOXING_COOKIE',
    );
  }

  if (errors.length > 0 || chaoxing === null) return { config: null, errors };

  return {
    config: {
      httpPort,
      httpHost,
      httpPassword,
      dataDir,
      timeZone,
      ai,
      chaoxing,
    },
    errors,
  };
}
