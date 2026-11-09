/**
 * 学习通会话 Cookie 的最小实现。
 *
 * Node 的 fetch 不维护 Cookie，登录页/`fanyalogin` 又依赖服务端下发的
 * JSESSIONID、route、_uid 等字段，所以这里只做「收 Set-Cookie、发 Cookie」
 * 这一件事。不实现 Domain/Path 匹配：调用方只会把 jar 用于学习通域名，
 * 学习通的会话 Cookie 也是跨 passport2/mooc1 共享的。
 */

interface CookieEntry {
  value: string;
  /** 毫秒时间戳；null 表示会话 Cookie（浏览器关闭即失效，这里只随进程结束）。 */
  expiresAt: number | null;
}

export interface CookieJar {
  /** 吸收响应里的 Set-Cookie；返回本次真正写入的 Cookie 数（删除不算）。 */
  update(headers: Headers): number;
  /** 生成可直接放进 `Cookie` 请求头的字符串；没有有效 Cookie 时为空串。 */
  header(): string;
  /** 丢弃全部 Cookie。 */
  clear(): void;
  size(): number;
}

export function createCookieJar(
  initialHeader = '',
  now: () => number = Date.now,
): CookieJar {
  const cookies = new Map<string, CookieEntry>();
  parseCookieHeader(initialHeader, cookies);

  function pruneExpired(): void {
    const nowMs = now();
    for (const [name, entry] of cookies) {
      if (entry.expiresAt !== null && entry.expiresAt <= nowMs) cookies.delete(name);
    }
  }

  return {
    update(headers: Headers): number {
      let applied = 0;
      for (const setCookie of setCookieHeaders(headers)) {
        const parsed = parseSetCookie(setCookie, now());
        if (parsed === null) continue;
        if (parsed.isDeleted) {
          cookies.delete(parsed.name);
          continue;
        }
        cookies.set(parsed.name, { value: parsed.value, expiresAt: parsed.expiresAt });
        applied += 1;
      }
      pruneExpired();
      return applied;
    },
    header(): string {
      pruneExpired();
      return [...cookies].map(([name, entry]) => `${name}=${entry.value}`).join('; ');
    },
    clear(): void {
      cookies.clear();
    },
    size(): number {
      pruneExpired();
      return cookies.size;
    },
  };
}

function parseCookieHeader(header: string, out: Map<string, CookieEntry>): void {
  for (const part of header.split(';')) {
    const pair = part.trim();
    if (pair === '') continue;
    const equals = pair.indexOf('=');
    if (equals <= 0) continue;
    const name = pair.slice(0, equals).trim();
    const value = pair.slice(equals + 1).trim();
    if (name !== '') out.set(name, { value, expiresAt: null });
  }
}

function setCookieHeaders(headers: Headers): string[] {
  // Node 24 的 undici Headers 提供 getSetCookie()，能正确保留多个 Set-Cookie。
  // 老类型定义里可能没有这个方法，用结构化类型做兼容。
  const withGetter = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetter.getSetCookie === 'function') {
    return withGetter.getSetCookie();
  }
  const raw = headers.get('set-cookie');
  return raw === null ? [] : splitCombinedSetCookie(raw);
}

/** 兜底：旧运行时把多个 Set-Cookie 合并成一个字符串时的粗略拆分。 */
function splitCombinedSetCookie(raw: string): string[] {
  return raw.split(/,(?=\s*[^;,=\s]+=)/);
}

interface ParsedSetCookie {
  name: string;
  value: string;
  expiresAt: number | null;
  isDeleted: boolean;
}

function parseSetCookie(setCookie: string, nowMs: number): ParsedSetCookie | null {
  const parts = setCookie.split(';');
  const pair = parts[0]?.trim() ?? '';
  const equals = pair.indexOf('=');
  if (equals <= 0) return null;

  const name = pair.slice(0, equals).trim();
  const value = pair.slice(equals + 1).trim();
  if (name === '') return null;

  let maxAge: number | null = null;
  let expires: number | null = null;
  for (const attribute of parts.slice(1)) {
    const attrEquals = attribute.indexOf('=');
    if (attrEquals < 0) continue;
    const attrName = attribute.slice(0, attrEquals).trim().toLowerCase();
    const attrValue = attribute.slice(attrEquals + 1).trim();

    if (attrName === 'max-age') {
      const seconds = Number.parseInt(attrValue, 10);
      if (Number.isFinite(seconds)) maxAge = seconds;
    }
    if (attrName === 'expires') {
      const expiresAt = Date.parse(attrValue);
      if (!Number.isNaN(expiresAt)) expires = expiresAt;
    }
  }

  // RFC 6265：Max-Age 优先于 Expires。两者同时出现时不能因为一个过期的
  // Expires 把仍然有效的 Max-Age Cookie 删掉。
  if (maxAge !== null) {
    return { name, value, expiresAt: maxAge > 0 ? nowMs + maxAge * 1000 : null, isDeleted: maxAge <= 0 };
  }
  if (expires !== null) {
    return { name, value, expiresAt: expires > nowMs ? expires : null, isDeleted: expires <= nowMs };
  }
  return { name, value, expiresAt: null, isDeleted: false };
}
