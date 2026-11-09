import { ChaoxingLoginError, type ChaoxingSession } from './auth.ts';
import { CHAOXING_USER_AGENT, DEFAULT_REQUEST_TIMEOUT_MS } from './http.ts';
import type { ChaoxingError } from './types.ts';

/**
 * 学习通 HTTP 客户端。
 *
 * 只做一件事：带着会话取「我的作业」HTML。解析在 parse.ts，入库在 sync.ts。
 * Cookie 的生命周期由 ChaoxingSession 负责：账号密码模式在 302/401 时自动
 * 重登一次；Cookie 模式则把「需要更新 Cookie」原样报给上层。
 */

export interface ChaoxingClient {
  fetchHomeworkHtml(): Promise<ChaoxingFetchResult>;
}

export type ChaoxingFetchResult =
  | { ok: true; html: string; url: string }
  | { ok: false; error: ChaoxingError };

export interface ChaoxingClientOptions {
  /** 学习通 Web 基址，如 https://mooc1.chaoxing.com */
  baseUrl: string;
  /** 会话提供者：静态 Cookie 或账号密码登录会话 */
  session: ChaoxingSession;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  userAgent?: string;
}

// 这些标记必须足够具体。裸 `9010` 可能出现在 workId / 课程 ID 里，
// 裸 `用户登录` 可能出现在页面脚本里；用它们判断会把正常作业页误报成
// 「验证码」或「登录失效」，用户会去处理一个根本不存在的问题。
const LOGIN_MARKERS = [
  'passport2.chaoxing.com/login',
  'passport.chaoxing.com/login',
  '请先登录',
  '登录超时',
  '请重新登录',
];

const VERIFICATION_MARKERS = [
  'antispiderShowVerify',
  '输入图片中的验证码',
  '请输入验证码',
];

export function createChaoxingClient(options: ChaoxingClientOptions): ChaoxingClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const endpoint = `${baseUrl}/work/stu-work?ut=s`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  async function request(cookie: string): Promise<ChaoxingFetchResult> {
    let response: Response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'GET',
        // 不自动跟随重定向：跳登录页是会话失效最明确的信号。
        redirect: 'manual',
        headers: {
          cookie,
          'user-agent': options.userAgent ?? CHAOXING_USER_AGENT,
          accept: 'text/html,application/xhtml+xml',
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: `${baseUrl}/`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return fail('network', `请求学习通失败：${messageOf(error)}`);
    }

    options.session.update(response.headers);

    if (response.status >= 300 && response.status < 400) {
      return fail('auth', `学习通返回 ${String(response.status)} 重定向，登录状态可能已失效`);
    }
    if (response.status === 401) {
      return fail('auth', '学习通拒绝访问（HTTP 401），登录状态可能已失效');
    }
    if (response.status === 403) {
      // 403 可能是会话失效，也可能是 WAF/访问验证。不要用重登去撞一个
      // 已经针对 IP/账号生效的风控；交给用户处理，避免多烧一次登录请求。
      return fail(
        'verification',
        '学习通拒绝访问（HTTP 403），可能是访问验证或网络限制；本程序不会自动重登或绕过',
      );
    }
    if (response.status === 429) {
      return fail('http', '学习通限流（HTTP 429），请调大 CHAOXING_POLL_MS 或稍后再试');
    }
    if (!response.ok) {
      return fail('http', `学习通返回 HTTP ${String(response.status)}`);
    }

    let html: string;
    try {
      html = await response.text();
    } catch (error) {
      return fail('network', `读取学习通响应失败：${messageOf(error)}`);
    }

    if (html.trim() === '') {
      return fail('parse', '学习通返回了空页面，登录状态可能已失效或接口已变更');
    }

    // 先判登录页：登录页本身也可能带验证码，误判成「访问验证」会让用户
    // 去处理一个不存在的验证码流程。
    if (LOGIN_MARKERS.some((marker) => html.includes(marker))) {
      return fail('auth', '学习通返回登录页，登录状态已失效');
    }
    if (VERIFICATION_MARKERS.some((marker) => html.includes(marker))) {
      return fail(
        'verification',
        '学习通触发访问验证（验证码）；本程序不会绕过验证码，请稍后再试或检查账号/IP 是否被风控',
      );
    }

    return { ok: true, html, url: response.url || endpoint };
  }

  return {
    async fetchHomeworkHtml(): Promise<ChaoxingFetchResult> {
      let cookie: string;
      try {
        cookie = await options.session.cookieHeader();
      } catch (error) {
        return loginFail(error);
      }

      const first = await request(cookie);
      if (first.ok || first.error.kind !== 'auth') return first;

      // 302/401 是会话过期最常见的信号。账号密码模式重登一次；
      // Cookie 模式会在这里抛出明确的「请更新 Cookie」，不重试。
      let refreshed: string;
      try {
        refreshed = await options.session.refresh();
      } catch (error) {
        return loginFail(error);
      }
      return request(refreshed);
    },
  };
}

function fail(kind: ChaoxingError['kind'], message: string): ChaoxingFetchResult {
  return { ok: false, error: { kind, message } };
}

function loginFail(error: unknown): ChaoxingFetchResult {
  if (error instanceof ChaoxingLoginError) {
    return fail(error.kind, error.message);
  }
  return fail('auth', `学习通登录失败：${messageOf(error)}`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
