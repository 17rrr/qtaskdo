import type { ChaoxingError } from './types.ts';

/**
 * 学习通 HTTP 客户端。
 *
 * 只做一件事：带着用户的 Cookie 取「我的作业」HTML。解析在 parse.ts，
 * 入库在 sync.ts。这样 Cookie 失效、验证码、网络故障都能用结构化结果回报，
 * 而不是让异常一路冒到进程顶层。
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
  /** 浏览器里复制的完整 Cookie 头 */
  cookie: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  userAgent?: string;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 15_000;

// 这些标记必须足够具体。裸 `9010` 可能出现在 workId / 课程 ID 里，
// 裸 `用户登录` 可能出现在页面脚本里；用它们判断会把正常作业页误报成
// 「验证码」或「Cookie 失效」，用户会去处理一个根本不存在的问题。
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async fetchHomeworkHtml(): Promise<ChaoxingFetchResult> {
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'GET',
          // 不自动跟随重定向：跳登录页是 Cookie 失效最明确的信号。
          redirect: 'manual',
          headers: {
            cookie: options.cookie,
            'user-agent': options.userAgent ?? DEFAULT_USER_AGENT,
            accept: 'text/html,application/xhtml+xml',
            'accept-language': 'zh-CN,zh;q=0.9',
            referer: `${baseUrl}/`,
          },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        return fail('network', `请求学习通失败：${messageOf(error)}`);
      }

      if (response.status >= 300 && response.status < 400) {
        return fail(
          'auth',
          `学习通返回 ${String(response.status)} 重定向，Cookie 可能已过期；请重新登录后更新 CHAOXING_COOKIE`,
        );
      }
      if (response.status === 401 || response.status === 403) {
        return fail(
          'auth',
          `学习通拒绝访问（HTTP ${String(response.status)}），Cookie 可能已过期`,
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
        return fail('parse', '学习通返回了空页面，Cookie 可能已失效或接口已变更');
      }

      // 先判登录页：登录页本身也可能带验证码，误判成「访问验证」会让用户
      // 去处理一个不存在的验证码流程。
      if (LOGIN_MARKERS.some((marker) => html.includes(marker))) {
        return fail('auth', '学习通返回登录页，Cookie 已失效；请更新 CHAOXING_COOKIE');
      }
      if (VERIFICATION_MARKERS.some((marker) => html.includes(marker))) {
        return fail(
          'verification',
          '学习通触发访问验证（验证码）；请在浏览器打开作业页完成验证，再更新 CHAOXING_COOKIE',
        );
      }

      return { ok: true, html, url: response.url || endpoint };
    },
  };
}

function fail(kind: ChaoxingError['kind'], message: string): ChaoxingFetchResult {
  return { ok: false, error: { kind, message } };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
