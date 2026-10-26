import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { IncomingMessage as HttpRequest } from 'node:http';
import type { ConnectionStatus } from './types.ts';

export interface OneBotServerOptions {
  /** 监听端口，传 0 表示由系统分配 */
  port: number;
  /** 与 NapCat 侧一致的 AccessToken */
  token: string;
  onEvent: (event: unknown) => void;
  onStatus?: (status: ConnectionStatus) => void;
  onError?: (message: string) => void;
}

export interface OneBotServer {
  /** 返回实际监听端口 */
  start(): Promise<number>;
  stop(): Promise<void>;
}

export function createOneBotServer(options: OneBotServerOptions): OneBotServer {
  let wss: WebSocketServer | null = null;
  const sockets = new Set<WebSocket>();

  return {
    start(): Promise<number> {
      return new Promise<number>((resolve, reject) => {
        const server = new WebSocketServer({ port: options.port, host: '127.0.0.1' });
        wss = server;

        server.on('listening', () => {
          const address = server.address();
          const port = typeof address === 'object' && address !== null ? address.port : options.port;
          options.onStatus?.('connecting');
          resolve(port);
        });

        server.on('error', (err: Error) => {
          options.onError?.(`WS 服务启动失败：${err.message}`);
          reject(err);
        });

        server.on('connection', (socket: WebSocket, request: HttpRequest) => {
          if (!isAuthorized(request.headers.authorization, options.token)) {
            options.onError?.('拒绝连接：AccessToken 不匹配');
            socket.close(4001, 'invalid token');
            return;
          }

          sockets.add(socket);
          options.onStatus?.('connected');

          socket.on('message', (raw: RawData) => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw.toString());
            } catch {
              options.onError?.('收到无法解析的 WS 消息（不是合法 JSON）');
              return;
            }
            options.onEvent(parsed);
          });

          socket.on('close', () => {
            sockets.delete(socket);
            if (sockets.size === 0) options.onStatus?.('disconnected');
          });

          socket.on('error', (err: Error) => {
            options.onError?.(`WS 连接错误：${err.message}`);
          });
        });
      });
    },

    stop(): Promise<void> {
      return new Promise<void>((resolve) => {
        for (const socket of sockets) socket.close();
        sockets.clear();
        if (wss === null) {
          resolve();
          return;
        }
        const server = wss;
        wss = null;
        server.close(() => resolve());
      });
    },
  };
}

/** 校验 Authorization 头。接受 "Bearer <token>" 形式，也接受裸 token。 */
function isAuthorized(header: string | undefined, expected: string): boolean {
  if (header === undefined || header === '') return false;
  const trimmed = header.trim();
  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  const provided = match !== null && match[1] !== undefined ? match[1] : trimmed;
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i += 1) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}
