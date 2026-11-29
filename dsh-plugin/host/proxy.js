import { fetchWithTimeout, headersFor } from './http.js';

const ROUTE_PREFIX = '/qtaskdo-plugin/api';

/**
 * UI 代理白名单。
 *
 * 分级：
 *   - 只读：status / assignments 列表与详情 / questions / draft 预览 / settings
 *   - 写：保存 draft、批量、settings、sync（打学习通）
 *   - 高风险：正式提交，必须带 x-qtaskdo-ui 标记
 *
 * 跨站表单发不出自定义头，所以这个标记等价于「请求确实来自本应用的界面」。
 */
export function isAllowedProxyRequest(method, path, headers = {}) {
  const fromUi = String(headers['x-qtaskdo-ui'] || '') === '1';

  if (method === 'GET') {
    return path === '/status'
      || path === '/assignments'
      || path === '/settings'
      || /^\/assignments\/\d+$/.test(path)
      || /^\/assignments\/\d+\/(?:questions|draft)$/.test(path);
  }
  if (method === 'POST') {
    if (/^\/assignments\/\d+\/draft$/.test(path)) return true;
    // 同步与批量改本地状态：属于界面操作，但仍要求界面标记，
    // 避免任意网页通过表单触发学习通请求。
    if (path === '/sync') return fromUi;
    if (path === '/assignments/batch') return fromUi;
    // 正式提交只允许来自 DSH 的交互界面；agent 工具没有提交入口。
    if (/^\/assignments\/\d+\/submit$/.test(path)) return fromUi;
  }
  if (method === 'PATCH') {
    return /^\/assignments\/\d+$/.test(path) && fromUi;
  }
  if (method === 'DELETE') {
    return /^\/assignments\/\d+$/.test(path) && fromUi;
  }
  if (method === 'PUT') {
    return path === '/settings' && fromUi;
  }
  return false;
}

export function registerProxy(ctx, cfg, sidecar) {
  return ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://dsh.internal');
        let rest = url.pathname.slice(ROUTE_PREFIX.length);
        if (!rest) rest = '/';
        if (!rest.startsWith('/')) rest = '/' + rest;
        if (!isAllowedProxyRequest(req.method || 'GET', rest, req.headers || {})) {
          res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: { code: 'qtaskdo-proxy-forbidden', message: 'this route is not exposed to the UI, or the UI confirmation header is missing' } }));
          return;
        }
        // 面板是独立入口，不能只依赖 agent 工具触发 autoStart：先确保 sidecar 在线。
        await sidecar.ensure();
        const target = new URL(cfg.baseUrl + '/api' + rest);
        target.search = url.search;
        const init = {
          method: req.method || 'GET',
          headers: await headersFor(cfg),
        };
        const accept = req.headers && req.headers.accept;
        if (accept) init.headers.accept = String(accept);
        const contentType = req.headers && req.headers['content-type'];
        if (contentType) init.headers['content-type'] = String(contentType);
        // 正式提交的 UI 标记要一路传到 qtaskdo 服务端；代理层校验不能是唯一一道门。
        if (/^\/assignments\/\d+\/submit$/.test(rest) && req.headers && req.headers['x-qtaskdo-ui'] === '1') {
          init.headers['x-qtaskdo-ui'] = '1';
        }
        if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
          const chunks = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          init.body = Buffer.concat(chunks);
        }
        const upstream = await fetchWithTimeout(target, init, cfg.requestTimeoutMs);
        const buffer = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(buffer);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: { code: 'qtaskdo-proxy-error', message } }));
      }
    },
  });
}
