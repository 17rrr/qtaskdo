import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { WebSocket } from 'ws';

const TOKEN = 'test-token';
const GROUP_ID = '111';

/** stdin 为 'ignore'，所以它是 null —— ChildProcessWithoutNullStreams 在这里不成立。 */
type PipedChildProcess = ChildProcessByStdio<null, Readable, Readable>;

interface RunningServer {
  process: PipedChildProcess;
  port: number;
  output: () => string;
  stop: () => Promise<void>;
}

/** 启动真实进程，等它把端口打到 stdout 后返回。 */
async function startServer(): Promise<RunningServer> {
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/main.ts'], {
    env: {
      ...process.env,
      ONEBOT_ACCESS_TOKEN: TOKEN,
      WATCHED_GROUP_IDS: GROUP_ID,
      ONEBOT_WS_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let buffer = '';
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`服务未在 10 秒内报告端口。已捕获输出：\n${buffer}`));
      }, 10_000);

      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        const match = /已监听 127\.0\.0\.1:(\d+)/.exec(buffer);
        if (match !== null && match[1] !== undefined) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
      });

      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`服务提前退出，退出码 ${String(code)}。输出：\n${buffer}`));
      });
    });
  } catch (error) {
    // 拿不到端口时 startServer 会抛错，调用方的 finally 还没建立，
    // 子进程会继续监听端口并让 node --test 静默挂住（见 ADR 0001）。这里先杀掉它。
    child.kill('SIGTERM');
    throw error;
  }

  return {
    process: child,
    port,
    output: () => buffer,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.on('exit', () => resolve());
        child.kill('SIGTERM');
      }),
  };
}

function connect(port: number, token: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return new Promise((resolve, reject) => {
    socket.on('open', () => resolve(socket));
    socket.on('error', reject);
  });
}

/** 轮询等待输出中出现某个字符串。不用固定 sleep，避免慢机器上抖动。 */
async function waitForOutput(
  server: RunningServer,
  predicate: (output: string) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(server.output())) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待输出超时。当前输出：\n${server.output()}`);
}

function groupMessageEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 999,
    group_id: Number(GROUP_ID),
    message_id: 1001,
    time: 1761500000,
    message: [{ type: 'text', data: { text: '明天下午三点前把报告交到群里' } }],
    sender: { user_id: 555, nickname: '张三', card: '' },
    ...overrides,
  };
}

test('关注群的文本消息出现在 stdout 上', async () => {
  const server = await startServer();
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));

    await waitForOutput(server, (out) => out.includes('明天下午三点前把报告交到群里'));

    const output = server.output();
    assert.ok(output.includes(`${GROUP_ID}`), '应包含群号');
    assert.ok(output.includes('张三'), '应包含发送者');
    socket.close();
  } finally {
    await server.stop();
  }
});

test('非关注群的消息不出现在 stdout 上', async () => {
  const server = await startServer();
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent({ group_id: 777, message: [{ type: 'text', data: { text: '不该出现的消息' } }] })));

    await waitForOutput(server, (out) => out.includes('group_not_watched'));
    assert.ok(!server.output().includes('不该出现的消息'), '被过滤的消息文本不应打印');
    socket.close();
  } finally {
    await server.stop();
  }
});

test('自己发的消息不出现在 stdout 上', async () => {
  const server = await startServer();
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(
      JSON.stringify(
        groupMessageEvent({
          sender: { user_id: 999, nickname: '我' },
          message: [{ type: 'text', data: { text: '我自己说的话' } }],
        }),
      ),
    );

    await waitForOutput(server, (out) => out.includes('self_message'));
    assert.ok(!server.output().includes('我自己说的话'));
    socket.close();
  } finally {
    await server.stop();
  }
});

test('错误 token 无法连接', async () => {
  const server = await startServer();
  try {
    // 握手会成功（101），随后服务端以 4001 关闭——见 docs/adr/0001。
    const closed = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      const timer = setTimeout(() => reject(new Error('错误 token 的连接既未关闭也未报错')), 2000);
      socket.on('error', () => {});
      socket.on('close', (code: number) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(closed, 4001);
    await waitForOutput(server, (out) => out.includes('AccessToken'));
  } finally {
    await server.stop();
  }
});

test('缺少必填配置时进程以非零码退出', async () => {
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/main.ts'], {
    env: { ...process.env, ONEBOT_ACCESS_TOKEN: '', WATCHED_GROUP_IDS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });

  const code = await new Promise<number | null>((resolve, reject) => {
    // 看门狗：配置校验被破坏时进程会一直活着，没有它这条断言就变成静默挂起（见 ADR 0001）。
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`进程应在配置缺失时退出，但 10 秒内没有。输出：\n${output}`));
    }, 10_000);
    child.on('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });

  assert.equal(code, 1);
  assert.ok(output.includes('ONEBOT_ACCESS_TOKEN'), `退出前的输出应提示缺失项：\n${output}`);
});
