import { ChaoxingLoginError, type ChaoxingSession } from './auth.ts';
import { CHAOXING_USER_AGENT, DEFAULT_REQUEST_TIMEOUT_MS } from './http.ts';
import type { ChaoxingError } from './types.ts';

/**
 * 学习通页面请求的共享接缝：作业列表和题目接口都只需要「带会话 GET 一个 HTML
 * 页面，按登录/验证/HTTP 错误分类返回」。
 *
 * 会话过期时只重登一次；403 不重登（可能是 WAF/访问验证，重登只会多烧一次
 * 登录请求）。这些规则放在这里，两个调用方不会各写一套。
 */

export type ChaoxingFetchResult =
  | { ok: true; html: string; url: string }
  | { ok: false; error: ChaoxingError };

export interface ChaoxingRequestGate {
  /** 串行执行学习通请求；作业轮询和 AI 抓题必须共用同一个 gate。 */
  run<T>(action: () => Promise<T>): Promise<T>;
}

export interface ChaoxingRequestOptions {
  session: ChaoxingSession;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  userAgent?: string;
  referer?: string;
  accept?: string;
  /** 不传则不加锁（单元测试/单请求场景）；生产由 main 传入共享 gate。 */
  gate?: ChaoxingRequestGate;
}

export function createChaoxingRequestGate(): ChaoxingRequestGate {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    run<T>(action: () => Promise<T>): Promise<T> {
      const next = chain.then(action, action);
      chain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}

// 这些标记必须足够具体。裸 `9010` 可能出现在 workId / 课程 ID 里，
// 裸 `用户登录` 可能出现在页面脚本里；用它们判断会把正常页面误报成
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

export type ChaoxingFormResult =
  | { ok: true; body: string; url: string; status: number }
  | { ok: false; error: ChaoxingError };

export function requestChaoxingHtml(
  url: string,
  options: ChaoxingRequestOptions,
): Promise<ChaoxingFetchResult> {
  const action = (): Promise<ChaoxingFetchResult> => performRequest(url, options);
  return options.gate === undefined ? action() : options.gate.run(action);
}

/**
 * 提交表单（目前只用于 tempSave=true 的作业草稿保存）。
 *
 * 只对 302/401 做一次重登重试：这两种响应通常表示请求没有被业务逻辑接受；
 * 403/429 不重登，避免撞风控。网络超时不自动重试，交给上层决定。
 */
export function postChaoxingForm(
  url: string,
  form: Record<string, string>,
  options: ChaoxingRequestOptions,
): Promise<ChaoxingFormResult> {
  const action = (): Promise<ChaoxingFormResult> => performForm(url, form, options);
  return options.gate === undefined ? action() : options.gate.run(action);
}

async function performForm(
  url: string,
  form: Record<string, string>,
  options: ChaoxingRequestOptions,
): Promise<ChaoxingFormResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  async function send(cookie: string): Promise<ChaoxingFormResult> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          cookie,
          'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'x-requested-with': 'XMLHttpRequest',
          accept: 'application/json, text/javascript, */*; q=0.01',
          'user-agent': options.userAgent ?? CHAOXING_USER_AGENT,
          ...(options.referer === undefined ? {} : { referer: options.referer }),
        },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return formFail('network', `提交学习通表单失败：${messageOf(error)}`);
    }

    options.session.update(response.headers);

    if (response.status >= 300 && response.status < 400) {
      return formFail('auth', `学习通返回 ${String(response.status)} 重定向，登录状态可能已失效`);
    }
    if (response.status === 401) {
      return formFail('auth', '学习通拒绝访问（HTTP 401），登录状态可能已失效');
    }
    if (response.status === 403) {
      return formFail(
        'verification',
        '学习通拒绝访问（HTTP 403），可能是访问验证或网络限制；本程序不会自动重登或绕过',
      );
    }
    if (response.status === 429) {
      return formFail('http', '学习通限流（HTTP 429），请稍后再试');
    }
    if (!response.ok) {
      return formFail('http', `学习通返回 HTTP ${String(response.status)}`);
    }

    let body: string;
    try {
      body = await response.text();
    } catch (error) {
      return formFail('network', `读取学习通表单响应失败：${messageOf(error)}`);
    }
    // 学习通有时用 200 返回登录页/验证页；不先判这两个，会把「没保存成功」
    // 当成草稿已保存。
    if (LOGIN_MARKERS.some((marker) => body.includes(marker))) {
      return formFail('auth', '学习通返回登录页，登录状态已失效');
    }
    if (VERIFICATION_MARKERS.some((marker) => body.includes(marker))) {
      return formFail(
        'verification',
        '学习通触发访问验证（验证码）；本程序不会绕过验证码，请稍后再试',
      );
    }
    return { ok: true, body, url: response.url || url, status: response.status };
  }

  let cookie: string;
  try {
    cookie = await options.session.cookieHeader();
  } catch (error) {
    return formLoginFail(error);
  }

  const first = await send(cookie);
  if (first.ok || first.error.kind !== 'auth') return first;

  let refreshed: string;
  try {
    refreshed = await options.session.refresh();
  } catch (error) {
    return formLoginFail(error);
  }
  return send(refreshed);
}

async function performRequest(
  url: string,
  options: ChaoxingRequestOptions,
): Promise<ChaoxingFetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  async function request(cookie: string): Promise<ChaoxingFetchResult> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        // 不自动跟随重定向：跳登录页是会话失效最明确的信号。
        redirect: 'manual',
        headers: {
          cookie,
          'user-agent': options.userAgent ?? CHAOXING_USER_AGENT,
          accept: options.accept ?? 'text/html,application/xhtml+xml',
          'accept-language': 'zh-CN,zh;q=0.9',
          ...(options.referer === undefined ? {} : { referer: options.referer }),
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
      // 已经针对 IP/账号生效的风控。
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

    return { ok: true, html, url: response.url || url };
  }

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

function formFail(kind: ChaoxingError['kind'], message: string): ChaoxingFormResult {
  return { ok: false, error: { kind, message } };
}

function formLoginFail(error: unknown): ChaoxingFormResult {
  if (error instanceof ChaoxingLoginError) {
    return formFail(error.kind, error.message);
  }
  return formFail('auth', `学习通登录失败：${messageOf(error)}`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
