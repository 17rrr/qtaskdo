import { createCipheriv } from 'node:crypto';
import { createCookieJar, type CookieJar } from './cookie.ts';
import { CHAOXING_USER_AGENT, DEFAULT_REQUEST_TIMEOUT_MS } from './http.ts';
import { cleanHtmlText } from './html.ts';

/**
 * 学习通账号密码登录。
 *
 * 公开网页登录只有一个入口：`POST passport2.chaoxing.com/fanyalogin`。
 * `uname` / `password` 先用 AES-128-CBC（key = IV，PKCS7）加密再 Base64，
 * 这是学习通登录 JS 里的传输混淆，不是服务端密钥；真正的安全边界仍然是
 * HTTPS 与「密码只在运行时驻留进程内存，不写数据库、不写日志」。`.env` 本身
 * 仍是磁盘文件，由部署者自行保管。
 *
 * 账号使用手机号个人登录时 `fid=-1`；少数机构账号需要学校 fid，作为可选配置。
 * 当前只实现 `/fanyalogin`，不实现 `/unitlogin`、短信验证码和二维码登录。
 */

const DEFAULT_LOGIN_BASE_URL = 'https://passport2.chaoxing.com';
const DEFAULT_FID = '-1';
const LOGIN_REFER = 'https://i.chaoxing.com';
const LOGIN_PATH = '/fanyalogin';

// 学习通登录 JS 中的固定传输密钥；16 字节，AES-128-CBC 的 key 与 IV 相同。
export const CHAOXING_TRANSFER_KEY = 'u2oh6Vu^' + 'HWe4_AES';

const MAX_LOGIN_MESSAGE_LENGTH = 200;
/** 登录失败后的冷却时间：密码错了不能每个轮询周期都重试一次。 */
const DEFAULT_LOGIN_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export type ChaoxingLoginErrorKind = 'auth' | 'verification' | 'http' | 'network';

export class ChaoxingLoginError extends Error {
  readonly kind: ChaoxingLoginErrorKind;

  constructor(kind: ChaoxingLoginErrorKind, message: string) {
    super(message);
    this.name = 'ChaoxingLoginError';
    this.kind = kind;
  }
}

export interface ChaoxingSession {
  /** 返回可直接放进 Cookie 请求头的字符串；没有会话时先登录。 */
  cookieHeader(): Promise<string>;
  /** 丢弃当前会话并重新登录；Cookie 模式不支持。 */
  refresh(): Promise<string>;
  /** 吸收响应里的 Set-Cookie，保持会话与浏览器一致。 */
  update(headers: Headers): void;
}

export interface ChaoxingPasswordSessionOptions {
  username: string;
  password: string;
  fid?: string | null;
  loginBaseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** 可注入时钟，测试登录失败冷却用 */
  now?: () => number;
  /** 登录失败冷却（毫秒），默认 5 分钟 */
  loginFailureCooldownMs?: number;
}

/**
 * 用账号密码建立会话。密码只存在闭包里，不写入 Cookie、日志或返回值。
 */
export function createChaoxingPasswordSession(
  options: ChaoxingPasswordSessionOptions,
): ChaoxingSession {
  const username = options.username.trim();
  const password = options.password;
  if (username === '') {
    throw new ChaoxingLoginError('auth', '学习通账号不能为空');
  }
  if (password.trim() === '') {
    throw new ChaoxingLoginError('auth', '学习通密码不能为空');
  }

  const fid = options.fid?.trim() || DEFAULT_FID;
  const loginBaseUrl = (options.loginBaseUrl ?? DEFAULT_LOGIN_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const loginFailureCooldownMs =
    options.loginFailureCooldownMs ?? DEFAULT_LOGIN_FAILURE_COOLDOWN_MS;
  const jar = createCookieJar();

  let hasSession = false;
  let loginPromise: Promise<void> | null = null;
  let refreshPromise: Promise<void> | null = null;
  let loginFailure: { at: number; error: ChaoxingLoginError } | null = null;

  async function performLogin(): Promise<void> {
    const body = new URLSearchParams({
      fid,
      uname: encryptChaoxingCredential(username),
      password: encryptChaoxingCredential(password),
      refer: LOGIN_REFER,
      t: 'true',
      forbidotherlogin: '0',
      validate: '',
      doubleFactorLogin: '0',
      independentId: '0',
      independentNameId: '0',
    });

    const cookieHeader = jar.header();

    let response: Response;
    try {
      response = await fetchImpl(`${loginBaseUrl}${LOGIN_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'x-requested-with': 'XMLHttpRequest',
          accept: 'application/json, text/javascript, */*; q=0.01',
          origin: loginBaseUrl,
          referer: `${loginBaseUrl}/login?fid=${encodeURIComponent(fid)}&refer=${encodeURIComponent(LOGIN_REFER)}`,
          'user-agent': CHAOXING_USER_AGENT,
          ...(cookieHeader === '' ? {} : { cookie: cookieHeader }),
        },
        body: body.toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw toLoginError(error, 'network', '学习通登录请求失败');
    }

    if (response.status >= 300 && response.status < 400) {
      throw new ChaoxingLoginError('auth', '学习通登录被重定向，账号或会话未建立');
    }
    if (response.status === 401 || response.status === 403) {
      throw new ChaoxingLoginError('auth', `学习通登录被拒绝（HTTP ${response.status}）`);
    }
    if (!response.ok) {
      throw new ChaoxingLoginError('http', `学习通登录失败（HTTP ${response.status}）`);
    }

    const setCookieCount = jar.update(response.headers);

    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw toLoginError(error, 'network', '读取学习通登录响应失败');
    }

    const payload = parseLoginPayload(text);
    if (payload === null) {
      throw new ChaoxingLoginError(
        'verification',
        '学习通登录返回了非 JSON 页面，可能触发验证码或访问验证',
      );
    }
    if (!isLoginSuccess(payload)) {
      throw new ChaoxingLoginError('auth', loginFailureMessage(payload));
    }
    // 只认本次登录响应写入的 Cookie。上一次失败留下的脏 Cookie 不能满足
    // 「登录成功但没给会话」这个错误分支。
    if (setCookieCount === 0 || jar.size() === 0) {
      throw new ChaoxingLoginError('auth', '学习通登录成功但未返回会话 Cookie');
    }
  }

  function ensureLogin(): Promise<void> {
    if (hasSession) return Promise.resolve();

    const cachedFailure = loginFailure;
    if (cachedFailure !== null) {
      const elapsed = now() - cachedFailure.at;
      if (elapsed < loginFailureCooldownMs) return Promise.reject(cachedFailure.error);
      loginFailure = null;
    }

    if (loginPromise !== null) return loginPromise;
    loginPromise = performLogin()
      .then(() => {
        hasSession = true;
        loginFailure = null;
      })
      .catch((error: unknown) => {
        // 失败时清掉本次可能写入的脏 Cookie；否则下一次登录会带着它们。
        jar.clear();
        hasSession = false;
        const loginError =
          error instanceof ChaoxingLoginError
            ? error
            : new ChaoxingLoginError('auth', `学习通登录失败：${messageOf(error)}`);
        loginFailure = { at: now(), error: loginError };
        throw loginError;
      })
      .finally(() => {
        loginPromise = null;
      });
    return loginPromise;
  }

  async function refresh(): Promise<void> {
    if (refreshPromise !== null) return refreshPromise;
    refreshPromise = (async () => {
      jar.clear();
      hasSession = false;
      await ensureLogin();
    })().finally(() => {
      refreshPromise = null;
    });
    return refreshPromise;
  }

  return {
    async cookieHeader(): Promise<string> {
      await ensureLogin();
      let header = jar.header();
      if (header === '') {
        // 服务端可能在响应里删除了全部会话 Cookie，或 Cookie 已过期。
        // hasSession 这时不可信，必须重新登录一次。
        hasSession = false;
        await ensureLogin();
        header = jar.header();
      }
      if (header === '') {
        throw new ChaoxingLoginError('auth', '学习通会话为空，请重新登录');
      }
      return header;
    },
    async refresh(): Promise<string> {
      await refresh();
      const header = jar.header();
      if (header === '') {
        throw new ChaoxingLoginError('auth', '学习通会话为空，请重新登录');
      }
      return header;
    },
    update(headers: Headers): void {
      jar.update(headers);
      // 响应把 Cookie 全删了（例如服务端主动登出），下次取会话必须重登。
      if (jar.size() === 0) hasSession = false;
    },
  };
}

/** Cookie 模式：保持现有行为，会话失效时只能由用户更新 Cookie。 */
export function createCookieSession(cookie: string): ChaoxingSession {
  const value = cookie.trim();
  if (value === '') {
    throw new ChaoxingLoginError('auth', '学习通 Cookie 不能为空');
  }
  return {
    async cookieHeader(): Promise<string> {
      return value;
    },
    async refresh(): Promise<string> {
      throw new ChaoxingLoginError(
        'auth',
        'Cookie 模式无法自动重新登录，请更新 CHAOXING_COOKIE',
      );
    },
    update(): void {
      // 静态 Cookie 不跟随响应变化；这是用户明确选择的兼容模式。
    },
  };
}

/** AES-128-CBC + PKCS7 + Base64，学习通网页登录的传输格式。 */
export function encryptChaoxingCredential(value: string): string {
  const key = Buffer.from(CHAOXING_TRANSFER_KEY, 'utf8');
  const cipher = createCipheriv('aes-128-cbc', key, key);
  // Node 的 Cipher 默认使用 PKCS7 padding，与学习通 JS 的 CryptoJS 一致。
  return Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]).toString('base64');
}

function parseLoginPayload(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isLoginSuccess(payload: Record<string, unknown>): boolean {
  return payload.status === true || payload.status === 'true' || payload.status === 1;
}

function loginFailureMessage(payload: Record<string, unknown>): string {
  const candidates = [payload.msg2, payload.msg, payload.message];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    // 服务端文案会进日志/面板；剥掉 HTML 后还要压掉 ESC/BEL 等控制字符，
    // 避免恶意或异常响应操纵终端标题/剪贴板。
    const message = cleanHtmlText(candidate)
      .replace(CONTROL_CHARS, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_LOGIN_MESSAGE_LENGTH);
    if (message !== '') return `学习通登录失败：${message}`;
  }
  return '学习通登录失败，请检查账号密码';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toLoginError(
  error: unknown,
  fallbackKind: ChaoxingLoginErrorKind,
  prefix: string,
): ChaoxingLoginError {
  if (error instanceof ChaoxingLoginError) return error;
  if (error instanceof Error && error.name === 'TimeoutError') {
    return new ChaoxingLoginError('network', `${prefix}：请求超时`);
  }
  return new ChaoxingLoginError(fallbackKind, `${prefix}：${messageOf(error)}`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
