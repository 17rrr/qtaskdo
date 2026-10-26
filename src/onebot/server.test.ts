import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createOneBotServer } from './server.ts';
import type { ConnectionStatus } from './types.ts';

const TOKEN = 'test-token';

async function startServer(
  onEvent: (event: unknown) => void,
  onStatus?: (s: ConnectionStatus) => void,
  onError?: (m: string) => void,
): Promise<{ port: number; stop: () => Promise<void> }> {
  const server = createOneBotServer({
    port: 0,
    token: TOKEN,
    onEvent,
    onStatus,
    onError,
  });
  const port = await server.start();
  return { port, stop: server.stop };
}

function connect(port: number, token?: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, {
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
  });
  return new Promise((resolve, reject) => {
    socket.on('open', () => resolve(socket));
    socket.on('error', reject);
  });
}

/**
 * 连接一个预期会被服务端拒绝的客户端，返回服务端给出的 close code。
 *
 * 注意：不能用 assert.rejects(connect(...))。ws 在握手成功（101）之后才在服务端
 * 触发 'connection'，所以鉴权失败的客户端一定是先 'open' 再收到 close(4001)，
 * 握手阶段根本不会报错——那样写等待的是一次永远不会发生的拒绝。
 */
function connectExpectingClose(
  port: number,
  token: string,
): Promise<{ code: number; reason: string }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('连接既没有被关闭也没有报错：错误 token 竟然保持连接'));
    }, 2000);
    // 不因为 'error' 直接 reject：真正的判据是服务端主动关闭时的 4001。
    socket.on('error', () => {});
    socket.on('close', (code: number, reason: Buffer) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString() });
    });
  });
}

test('携带正确 token 的客户端能连上', async (t) => {
  const statuses: ConnectionStatus[] = [];
  const { port, stop } = await startServer(() => {}, (s) => statuses.push(s));
  t.after(stop);

  const socket = await connect(port, TOKEN);
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(statuses.includes('connected'));
  socket.close();
});

test('token 错误的客户端被拒绝', async (t) => {
  const errors: string[] = [];
  const events: unknown[] = [];
  const statuses: ConnectionStatus[] = [];
  const { port, stop } = await startServer(
    (e) => events.push(e),
    (s) => statuses.push(s),
    (m) => errors.push(m),
  );
  t.after(stop);

  const { code } = await connectExpectingClose(port, 'wrong-token');

  assert.equal(code, 4001);
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(errors.some((e) => e.includes('AccessToken')));
  // 安全属性：被拒绝的连接既没有被计入 connected，也无法投递事件。
  assert.ok(!statuses.includes('connected'));
  assert.equal(events.length, 0);
});

test('收到的事件被传给 onEvent', async (t) => {
  const events: unknown[] = [];
  const { port, stop } = await startServer((e) => events.push(e));
  t.after(stop);

  const socket = await connect(port, TOKEN);
  socket.send(JSON.stringify({ post_type: 'message', message_type: 'group', group_id: 111 }));
  await new Promise((r) => setTimeout(r, 100));

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { post_type: 'message', message_type: 'group', group_id: 111 });

  socket.close();
});

test('无法解析的 JSON 被上报但不崩溃', async (t) => {
  const errors: string[] = [];
  const events: unknown[] = [];
  const { port, stop } = await startServer((e) => events.push(e), undefined, (m) => errors.push(m));
  t.after(stop);

  const socket = await connect(port, TOKEN);
  socket.send('这不是 JSON');
  await new Promise((r) => setTimeout(r, 100));

  assert.equal(events.length, 0);
  assert.ok(errors.some((e) => e.includes('无法解析')));
  assert.equal(socket.readyState, WebSocket.OPEN);

  socket.close();
});

test('所有客户端断开后状态变为 disconnected', async (t) => {
  const statuses: ConnectionStatus[] = [];
  const { port, stop } = await startServer(() => {}, (s) => statuses.push(s));
  t.after(stop);

  const socket = await connect(port, TOKEN);
  await new Promise((r) => setTimeout(r, 50));
  socket.close();
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(statuses[statuses.length - 1], 'disconnected');
});

test('port 传 0 时返回实际监听端口', async (t) => {
  const { port, stop } = await startServer(() => {});
  t.after(stop);

  assert.ok(port > 0);
});
