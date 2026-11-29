import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { handleApiRequest, type ApiDeps } from './api.ts';
import { extractToken, hashCode } from '../auth.ts';

/**
 * 面板 HTTP 服务：单进程单端口，同时提供 /api/* 与静态资源（spec §5「Web 层」）。
 *
 * 安全（用户故事 69/70）：
 *   - 默认只监听 127.0.0.1，不暴露到局域网
 *   - 需要外网访问时必须显式配置口令，否则启动即失败（在 config 校验）
 *   - 静态资源路径做了目录穿越防护
 */

export interface WebServerOptions {
  port: number;
  host: string;
  /** null 表示不需要口令（仅回环地址时允许） */
  password: string | null;
  /** 静态资源根目录 */
  staticDir: string;
  api: ApiDeps;
  onError?: (message: string) => void;
}

export interface WebServer {
  /** 返回实际监听端口（port 传 0 时由系统分配，测试用） */
  start(): Promise<number>;
  stop(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** 请求体上限：面板只提交小 JSON，2MB 足够，避免被大包打爆内存。 */
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    // 面板是本地工具，禁用缓存避免改完代码看不到变化
    'cache-control': 'no-store',
  });
  response.end(text);
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error('body_too_large');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return undefined;
  return JSON.parse(text) as unknown;
}

/**
 * 口令校验。
 * 用 Authorization: Bearer 头而不是 cookie：面板是本地工具，
 * 不引入会话状态就没有「登录页 / 过期 / CSRF」这一整类问题。
 *
 * 比较逻辑集中在 `src/auth.ts`，保持常数时间比较的语义不变。
 */
function isAuthorized(request: IncomingMessage, password: string | null): boolean {
  if (password === null) return true;
  const provided = extractToken(request.headers.authorization);
  if (provided === null) return false;
  return hashCode(provided, password);
}

/** 把 URL 路径安全地映射到静态目录内的文件；越界返回 null。 */
function resolveStaticPath(staticDir: string, urlPath: string): string | null {
  const root = resolve(staticDir);
  // 先 normalize 去掉 ../，再 resolve，最后确认仍在根目录内
  const candidate = resolve(join(root, normalize(urlPath)));
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;
  return candidate;
}

export function createWebServer(options: WebServerOptions): WebServer {
  let server: Server | null = null;

  async function serveStatic(
    pathname: string,
    response: ServerResponse,
  ): Promise<void> {
    // 根路径映射到 index.html；其余按原路径找文件
    const relative = pathname === '/' ? '/index.html' : pathname;
    const filePath = resolveStaticPath(options.staticDir, relative);
    if (filePath === null) {
      sendJson(response, 403, { error: 'forbidden' });
      return;
    }

    let content: Buffer;
    // 记录是否发生了回落：回落时 body 是 index.html，
    // Content-Type 必须跟着改，不能沿用请求路径的扩展名
    // —— 否则 `/nope.png` 会得到「200 image/png 但内容是 HTML」。
    let servedIndex = false;
    try {
      content = await readFile(filePath);
    } catch {
      // 找不到就回 index.html —— 单页面板下刷新子路径不该 404。
      try {
        content = await readFile(join(resolve(options.staticDir), 'index.html'));
        servedIndex = true;
      } catch {
        sendJson(response, 404, { error: 'not_found' });
        return;
      }
    }

    const type = servedIndex
      ? (MIME_TYPES['.html'] ?? 'text/html; charset=utf-8')
      : (MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream');
    response.writeHead(200, {
      'content-type': type,
      'content-length': content.length,
      'cache-control': 'no-store',
    });
    response.end(content);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? 'GET';
    const url = new URL(request.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    // 静态资源不要求口令：否则浏览器无法加载面板本身。
    // 所有数据都在 /api/* 后面，静态资源只是壳子，不含任何作业内容。
    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(response, 405, { error: 'method_not_allowed' });
        return;
      }
      await serveStatic(pathname, response);
      return;
    }

    if (!isAuthorized(request, options.password)) {
      sendJson(response, 401, { error: 'unauthorized' });
      return;
    }

    let body: unknown;
    if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
      try {
        body = await readBody(request);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendJson(response, message === 'body_too_large' ? 413 : 400, {
          error: message === 'body_too_large' ? 'body_too_large' : 'invalid_json',
        });
        return;
      }
    }

    // 学习通答题/草稿/提交需要等待上游，这里统一 await 一次。
    const result = await handleApiRequest(
      {
        method,
        path: pathname,
        query: url.searchParams,
        body,
        contentType: request.headers['content-type'] ?? null,
        // Host/UI 代理已经用同源自定义头确认这是界面动作；提交路由还会在 API 层复核。
        uiConfirmed: request.headers['x-qtaskdo-ui'] === '1',
      },
      options.api,
    );
    sendJson(response, result.status, result.json);
  }

  return {
    start(): Promise<number> {
      return new Promise<number>((resolvePort, reject) => {
        const created = createServer((request, response) => {
          void handle(request, response).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            options.onError?.(`HTTP 请求处理失败：${message}`);
            // 响应可能已经开始写了，此时再写头会抛错，忽略即可
            try {
              sendJson(response, 500, { error: 'internal_error' });
            } catch {
              // 已发送响应头，无法补救
            }
          });
        });
        server = created;

        created.on('error', (error: Error) => {
          options.onError?.(`HTTP 服务启动失败：${error.message}`);
          reject(error);
        });

        created.listen(options.port, options.host, () => {
          const address = created.address();
          const actual = typeof address === 'object' && address !== null ? address.port : options.port;
          resolvePort(actual);
        });
      });
    },

    stop(): Promise<void> {
      return new Promise<void>((resolveStop) => {
        const current = server;
        server = null;
        if (current === null) {
          resolveStop();
          return;
        }
        current.close(() => resolveStop());
      });
    },
  };
}
