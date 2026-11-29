export async function headersFor(cfg, extra = {}) {
  const headers = { accept: 'application/json', ...extra };
  const password = await cfg.readHttpPassword?.();
  if (password) headers.authorization = 'Bearer ' + password;
  return headers;
}

export function fetchWithTimeout(url, options, timeoutMs) {
  // fetch 返回时可能只有响应头，signal 必须继续覆盖后续的 text()/arrayBuffer()。
  const signal = AbortSignal.timeout(Math.max(1000, Math.trunc(timeoutMs)));
  return fetch(url, { ...options, signal });
}

export async function requestJson(cfg, path, options = {}) {
  const url = cfg.baseUrl + path;
  const init = {
    method: options.method || 'GET',
    headers: await headersFor(cfg, options.headers || {}),
  };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await fetchWithTimeout(url, init, cfg.requestTimeoutMs);
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    // qtaskdo 的错误体统一是 { error, message }；把 message 单独提出来，
    // 否则 agent 只会看到一串 JSON。
    const message = data && typeof data.message === 'string'
      ? data.message
      : data && data.error
        ? JSON.stringify(data.error)
        : ('HTTP ' + res.status);
    throw new Error('qtaskdo ' + res.status + ': ' + message);
  }
  return data;
}
