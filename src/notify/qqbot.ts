import type { Todo } from '../domain.ts';
import { toIsoWithOffset } from '../time.ts';

/**
 * 官方 QQ 机器人推送。
 *
 * 两条 HTTP：先取 access_token，再用 `Authorization: QQBot <token>` 发消息。
 * 按 spec §4.2 / §8 的要求处理三件事：
 *   1. token 提前刷新（不等到过期才刷，避免临界失败）
 *   2. 401 时强制刷新并重试一次
 *   3. 发送失败分类上报，让面板能区分「程序问题」与「QQ 侧设置问题」
 */

/** 推送失败的分类，决定面板给什么操作指引。 */
export const NOTIFY_ERROR_KINDS = [
  /** 用户关了「允许主动发送」——只能由号主在 QQ 客户端里改 */
  'passive_msg_disabled',
  /** 鉴权失败且刷新后仍失败——检查 AppID/ClientSecret */
  'auth_failed',
  /** 网络问题或服务端 5xx——可稍后重试 */
  'network',
  /** 频率超限——等一会再发 */
  'rate_limited',
  /** 其它未归类的失败 */
  'unknown',
] as const;
export type NotifyErrorKind = (typeof NOTIFY_ERROR_KINDS)[number];

export interface NotifyError {
  kind: NotifyErrorKind;
  /** 给面板看的可读说明 */
  message: string;
}

export interface SendResult {
  ok: boolean;
  error: NotifyError | null;
}

export interface SendMessageResult {
  /** 是否已确认送达（QQ 侧返回成功响应） */
  ok: boolean;
  /** 错误码，QQ 侧原始值 */
  code: number | null;
  body: string;
}

export interface QqBotClient {
  /** 发一条私聊消息给号主，失败返回分类后的错误而不抛异常 */
  sendToOwner(content: string): Promise<SendResult>;
  /** 清空 token 缓存（测试与排障用） */
  resetToken(): void;
}

export interface QqBotOptions {
  appId: string;
  clientSecret: string;
  /** 号主 openid：官方 openid 是机器人维度，需号主先私聊机器人一句才能取得 */
  ownerOpenId: string;
  /** 注入 fetch，测试用假端点 */
  fetchImpl?: typeof fetch;
  /** 当前时间来源（token 提前刷新的判断依据） */
  now?: () => Date;
  /** token 接口地址，测试可覆盖 */
  tokenUrl?: string;
  /** 消息接口基址，测试可覆盖 */
  apiBaseUrl?: string;
}

const DEFAULT_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const DEFAULT_API_BASE = 'https://api.sgroup.qq.com';

/** 官方 token 有效期 7200 秒；提前 60 秒刷新，避免临界时刻失败。 */
const TOKEN_TTL_MS = 7200_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;

interface CachedToken {
  value: string;
  /** 到期时间（毫秒时间戳） */
  expiresAt: number;
}

/** 把 QQ 侧错误码映射成可操作的分类。 */
export function classifyError(code: number | null, body: string): NotifyError {
  const text = body.toLowerCase();

  // 用户关闭主动消息：官方以 403 + 特定文案返回，属号主侧可控项。
  if (/主动消息|passive|active.?msg/i.test(body) || (code === 403 && /forbidden/i.test(text))) {
    return {
      kind: 'passive_msg_disabled',
      message:
        '推送被拒：QQ 侧未允许主动消息。请号主在 QQ 客户端「设置 → 隐私 → 允许主动发送」中开启（或先私聊机器人一句）。',
    };
  }
  if (code === 401 || code === 403) {
    return { kind: 'auth_failed', message: `推送鉴权失败（HTTP ${String(code)}），请检查 AppID / ClientSecret 是否正确。` };
  }
  if (code === 429) {
    return { kind: 'rate_limited', message: '推送频率超过官方限制，请稍后再试。' };
  }
  if (code !== null && code >= 500) {
    return { kind: 'network', message: `QQ 服务端错误（HTTP ${String(code)}），稍后会自动重试。` };
  }
  return { kind: 'unknown', message: `推送失败：${body.slice(0, 200) || '无响应内容'}` };
}

/** 把待办渲染成一条推送消息。spec §7.5：一眼看到标题、截止时间与来源群。 */
export function renderTodoMessage(todo: Todo, timeZone: string, kind: 'new' | 'due'): string {
  const lines: string[] = [];
  if (kind === 'new') {
    lines.push(`📌 新待办：${todo.title}`);
  } else {
    lines.push(`⏰ 即将到期：${todo.title}`);
  }
  if (todo.dueAt !== null) {
    const parsed = new Date(todo.dueAt);
    const rendered = Number.isNaN(parsed.getTime()) ? todo.dueAt : toIsoWithOffset(parsed, timeZone);
    lines.push(`截止：${rendered}`);
  }
  if (todo.detail !== null && todo.detail !== '') lines.push(`详情：${todo.detail}`);
  if (todo.needsReview) lines.push('⚠️ 未经 AI 确认，请自行核对');
  return lines.join('\n');
}

export function createQqBotClient(options: QqBotOptions): QqBotClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? ((): Date => new Date());
  const tokenUrl = options.tokenUrl ?? DEFAULT_TOKEN_URL;
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, '');

  let cached: CachedToken | null = null;

  async function fetchToken(): Promise<string> {
    const response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: options.appId, clientSecret: options.clientSecret }),
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`获取 access_token 失败（HTTP ${String(response.status)}）：${text.slice(0, 200)}`);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error('获取 access_token 返回的不是合法 JSON');
    }

    const record = payload as Record<string, unknown>;
    const token = record.access_token;
    if (typeof token !== 'string' || token === '') {
      throw new Error('access_token 缺失或为空');
    }

    // expires_in 单位为秒，官方一般给 7200；给出异常值时回退到默认值。
    const rawExpires = Number(record.expires_in);
    const ttlMs = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires * 1000 : TOKEN_TTL_MS;
    cached = { value: token, expiresAt: now().getTime() + ttlMs };
    return token;
  }

  /** 取可用 token：未缓存、或已进入提前刷新窗口时重新获取。 */
  async function getToken(forceRefresh: boolean): Promise<string> {
    if (forceRefresh) return fetchToken();
    if (cached !== null && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > now().getTime()) {
      return cached.value;
    }
    return fetchToken();
  }

  async function postMessage(token: string, content: string): Promise<SendMessageResult> {
    const response = await fetchImpl(
      `${apiBaseUrl}/v2/users/${encodeURIComponent(options.ownerOpenId)}/messages`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `QQBot ${token}`,
        },
        body: JSON.stringify({ content, msg_type: 0 }),
      },
    );
    const body = await response.text();
    if (response.ok) return { ok: true, code: null, body };
    return { ok: false, code: response.status, body };
  }

  return {
    async sendToOwner(content: string): Promise<SendResult> {
      let token: string;
      try {
        token = await getToken(false);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: { kind: 'auth_failed', message } };
      }

      let result: SendMessageResult;
      try {
        result = await postMessage(token, content);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: { kind: 'network', message: `推送请求失败：${message}` } };
      }

      // 401：token 可能被提前失效，强制刷新后重试一次（spec §8）。
      if (!result.ok && result.code === 401) {
        try {
          token = await getToken(true);
          result = await postMessage(token, content);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return { ok: false, error: { kind: 'auth_failed', message: `强制刷新 token 后仍失败：${message}` } };
        }
      }

      if (result.ok) return { ok: true, error: null };
      return { ok: false, error: classifyError(result.code, result.body) };
    },

    resetToken(): void {
      cached = null;
    },
  };
}
