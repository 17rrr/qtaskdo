import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { openStore } from '../src/store/index.ts';

const TOKEN = 'test-token';
const GROUP_ID = '111';

/** stdin 为 'ignore'，所以它是 null —— ChildProcessWithoutNullStreams 在这里不成立。 */
type PipedChildProcess = ChildProcessByStdio<null, Readable, Readable>;

interface RunningServer {
  process: PipedChildProcess;
  port: number;
  output: () => string;
  stop: () => Promise<void>;
  /** 该进程使用的数据目录，用于直接查库验证 */
  dataDir: string;
}

/** 启动真实进程，等它把端口打到 stdout 后返回。 */
async function startServer(extraEnv: Record<string, string> = {}): Promise<RunningServer> {
  // 每个用例一个独立数据目录，避免互相污染，也不写仓库里的 data/。
  const dataDir = mkdtempSync(join(tmpdir(), 'qtaskdo-e2e-'));
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/main.ts'], {
    env: {
      ...process.env,
      ONEBOT_ACCESS_TOKEN: TOKEN,
      WATCHED_GROUP_IDS: GROUP_ID,
      ONEBOT_WS_PORT: '0',
      DATA_DIR: dataDir,
      ...extraEnv,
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
    dataDir,
    output: () => buffer,
    stop: () =>
      new Promise<void>((resolve) => {
        const cleanup = (): void => {
          try {
            rmSync(dataDir, { recursive: true, force: true });
          } catch {
            // 目录可能已被其它用例清理，忽略。
          }
          resolve();
        };
        if (child.exitCode !== null) {
          cleanup();
          return;
        }
        child.on('exit', cleanup);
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

// ────────────────────────────────────────────────────────────
// 里程碑 2：接缝一扩展到「消息进 → 待办入库」
// ────────────────────────────────────────────────────────────

/** 直接打开该进程写过的库，读回待办 —— 断言外部可观察结果而非日志。 */
function readTodos(dataDir: string): Array<{ title: string; dueAt: string | null; needsReview: boolean; sourceGroupId: string | null }> {
  const store = openStore({ dataDir });
  store.migrate();
  const todos = store.listTodos().map((t) => ({
    title: t.title,
    dueAt: t.dueAt,
    needsReview: t.needsReview,
    sourceGroupId: t.sourceGroupId,
  }));
  store.close();
  return todos;
}

test('消息进 → 规则抽取 → 待办写入数据库', async () => {
  // 攒批阈值调到 1 条，消息一到就成批；不配 AI，走规则兜底。
  const server = await startServer({ BATCH_MAX_COUNT: '1' });
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));

    await waitForOutput(server, (out) => out.includes('[待办]'), 8000);

    const todos = readTodos(server.dataDir);
    assert.equal(todos.length, 1, `库里应有一条待办。输出：\n${server.output()}`);
    const todo = todos[0];
    assert.ok(todo);
    assert.equal(todo.title, '报告交到群里');
    // 消息时间 1761500000 = 2025-10-27T01:33:20Z，「明天下午三点前」→ 次日 15:00 上海
    assert.equal(todo.dueAt, '2025-10-28T15:00:00+08:00');
    assert.equal(todo.needsReview, true, '规则产出必须标记待确认');
    assert.equal(todo.sourceGroupId, GROUP_ID);
    socket.close();
  } finally {
    await server.stop();
  }
});

test('攒批未达阈值时不入库', async () => {
  const server = await startServer({ BATCH_MAX_COUNT: '5' });
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));
    // 等消息被接收（证明它进了管道），但没有成批
    await waitForOutput(server, (out) => out.includes('[消息]'));

    const todos = readTodos(server.dataDir);
    assert.equal(todos.length, 0, '攒批阈值未到不应入库');
    socket.close();
  } finally {
    await server.stop();
  }
});

test('时间上限到点后自动成批入库', async () => {
  // 条数阈值设很大，只靠时间上限触发（100ms）
  const server = await startServer({ BATCH_MAX_COUNT: '100', BATCH_MAX_WAIT_MS: '100' });
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));

    await waitForOutput(server, (out) => out.includes('[待办]'), 8000);
    assert.equal(readTodos(server.dataDir).length, 1);
    socket.close();
  } finally {
    await server.stop();
  }
});

test('超过攒批阈值的多条消息合并成一批', async () => {
  const server = await startServer({ BATCH_MAX_COUNT: '2' });
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(
      JSON.stringify(
        groupMessageEvent({
          message_id: 2001,
          message: [{ type: 'text', data: { text: '明天下午三点前把报告交到群里' } }],
        }),
      ),
    );
    socket.send(
      JSON.stringify(
        groupMessageEvent({
          message_id: 2002,
          message: [{ type: 'text', data: { text: '后天上午十点开会' } }],
        }),
      ),
    );

    await waitForOutput(server, (out) => out.includes('产出') && !out.includes('产出 0 条'), 8000);
    const todos = readTodos(server.dataDir);
    assert.ok(todos.length >= 2, `两条任务消息应各产出一条待办，实际 ${todos.length}。输出：\n${server.output()}`);
    socket.close();
  } finally {
    await server.stop();
  }
});

test('同一批里重复的待办被去重，只入库一条', async () => {
  const server = await startServer({ BATCH_MAX_COUNT: '2' });
  try {
    const socket = await connect(server.port, TOKEN);
    // 同一件事说两遍（标题归一化后相同）
    for (const id of [3001, 3002]) {
      socket.send(
        JSON.stringify(
          groupMessageEvent({
            message_id: id,
            message: [{ type: 'text', data: { text: '明天下午三点前把报告交到群里' } }],
          }),
        ),
      );
    }

    await waitForOutput(server, (out) => out.includes('产出'), 8000);
    const todos = readTodos(server.dataDir);
    assert.equal(todos.length, 1, `重复待办应只入库一条，实际 ${todos.length}。输出：\n${server.output()}`);
    socket.close();
  } finally {
    await server.stop();
  }
});

test('非关注群的消息不会入库', async () => {
  const server = await startServer({ BATCH_MAX_COUNT: '1' });
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(
      JSON.stringify(
        groupMessageEvent({
          group_id: 777,
          message: [{ type: 'text', data: { text: '明天交报告' } }],
        }),
      ),
    );

    await waitForOutput(server, (out) => out.includes('group_not_watched'));
    assert.equal(readTodos(server.dataDir).length, 0);
    socket.close();
  } finally {
    await server.stop();
  }
});

// ────────────────────────────────────────────────────────────
// 里程碑 2：接缝一扩展到 AI 路径（假 AI HTTP 端点）
// ────────────────────────────────────────────────────────────

/** 起一个假的 OpenAI 兼容端点，按预设内容回包 */
async function startFakeAi(content: string): Promise<{ baseUrl: string; stop: () => Promise<void> }> {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test('配置了 AI 时走 AI 抽取，待办带置信度且不需复核', async () => {
  const aiContent = JSON.stringify([
    {
      title: '交实验报告',
      detail: '明天下午三点前交到群里',
      due_at: '2025-10-28T15:00:00+08:00',
      priority: 'high',
      confidence: 0.93,
      source_message_index: 0,
      is_for_owner: true,
    },
  ]);
  const ai = await startFakeAi(aiContent);
  const server = await startServer({
    BATCH_MAX_COUNT: '1',
    AI_BASE_URL: ai.baseUrl,
    AI_API_KEY: 'sk-test',
    AI_MODEL: 'test-model',
  });
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));

    await waitForOutput(server, (out) => out.includes('[待办]'), 8000);

    const todos = readTodos(server.dataDir);
    assert.equal(todos.length, 1, `AI 路径应入库一条。输出：\n${server.output()}`);
    const todo = todos[0];
    assert.ok(todo);
    assert.equal(todo.title, '交实验报告', 'AI 给的标题不应被规则覆盖');
    assert.equal(todo.dueAt, '2025-10-28T15:00:00+08:00');
    assert.equal(todo.needsReview, false, 'AI 成功时不该标待确认');
    socket.close();
  } finally {
    await server.stop();
    await ai.stop();
  }
});

test('AI 端点不可用时降级为规则抽取，信息不丢', async () => {
  const ai = await startFakeAi('[]');
  const server = await startServer({
    BATCH_MAX_COUNT: '1',
    // 指向一个已关闭端口，让 AI 调用必然失败
    AI_BASE_URL: 'http://127.0.0.1:1/v1',
    AI_API_KEY: 'sk-test',
    AI_MODEL: 'test-model',
  });
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));

    await waitForOutput(server, (out) => out.includes('[待办]'), 10_000);

    const todos = readTodos(server.dataDir);
    assert.equal(todos.length, 1, `降级后仍应有待办。输出：\n${server.output()}`);
    assert.equal(todos[0]?.needsReview, true, '规则降级必须标记待确认');
    socket.close();
  } finally {
    await server.stop();
    await ai.stop();
  }
});

test('AI 返回 is_for_owner=false 时不入库', async () => {
  const ai = await startFakeAi(
    JSON.stringify([{ title: '别人的事', is_for_owner: false, source_message_index: 0 }]),
  );
  const server = await startServer({
    BATCH_MAX_COUNT: '1',
    AI_BASE_URL: ai.baseUrl,
    AI_API_KEY: 'sk-test',
    AI_MODEL: 'test-model',
  });
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));

    // 等批次处理完（产出 0 条）
    await waitForOutput(server, (out) => out.includes('产出 0 条'), 8000);
    assert.equal(readTodos(server.dataDir).length, 0);
    socket.close();
  } finally {
    await server.stop();
    await ai.stop();
  }
});

// ────────────────────────────────────────────────────────────
// 里程碑 3：接缝一补到「推送发」——真进程 + 假 Bot 端点
// ────────────────────────────────────────────────────────────

/** 假官方 QG Bot：接收 token 请求与消息推送，记录收到的内容 */
async function startFakeBot(): Promise<{
  urls: { token: string; api: string };
  received: string[];
  stop: () => Promise<void>;
}> {
  const { createServer } = await import('node:http');
  const received: string[] = [];

  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += String(chunk);
    });
    req.on('end', () => {
      if (req.url === '/token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'fake-token', expires_in: 7200 }));
        return;
      }
      if (req.url?.includes('/messages')) {
        received.push(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg-ok' }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;

  return {
    urls: {
      token: `http://127.0.0.1:${port}/token`,
      api: `http://127.0.0.1:${port}/v1`,
    },
    received,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** 假 Bot 的地址要通过环境变量注入；main 目前只读官方地址，故用独立的组装入口。 */
async function pushViaBot(options: {
  dataDir: string;
  bot: Awaited<ReturnType<typeof startFakeBot>>;
  dueLeadMs?: string;
  schedulerIntervalMs?: string;
}): Promise<void> {
  const { openStore } = await import('../src/store/index.ts');
  const { createQqBotClient } = await import('../src/notify/qqbot.ts');
  const { createScheduler } = await import('../src/notify/scheduler.ts');

  const store = openStore({ dataDir: options.dataDir });
  store.migrate();
  const client = createQqBotClient({
    appId: 'app',
    clientSecret: 'secret',
    ownerOpenId: 'owner',
    tokenUrl: options.bot.urls.token,
    apiBaseUrl: options.bot.urls.api,
  });
  const scheduler = createScheduler({
    store,
    client,
    timeZone: 'Asia/Shanghai',
    dueLeadMs: Number(options.dueLeadMs ?? '3600000'),
    now: () => new Date(),
  });
  await scheduler.tick();
  store.close();
}

test('消息进 → 待办入库 → 推送到假 Bot 端点', async () => {
  // 走真实进程写出待办，再用真实 QQ 客户端实现向假 Bot 推送，
  // 断言的是外部可观察结果：假 Bot 端点真的收到了消息体。
  const server = await startServer({ BATCH_MAX_COUNT: '1' });
  const bot = await startFakeBot();
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));
    await waitForOutput(server, (out) => out.includes('[待办]'), 8000);

    assert.equal(bot.received.length, 0, '进程内未配置机器人，不应自行推送');

    await pushViaBot({ dataDir: server.dataDir, bot });

    assert.equal(bot.received.length, 1, `假 Bot 应收到一条推送。输出：\n${server.output()}`);
    const payload = JSON.parse(bot.received[0] ?? '{}') as { content?: string; msg_type?: number };
    assert.match(payload.content ?? '', /新待办：报告交到群里/, '推送内容应含待办标题');
    assert.match(payload.content ?? '', /截止：2025-10-28T15:00:00\+08:00/, '推送内容应含截止时间');
    assert.equal(payload.msg_type, 0, '应为文本消息');

    // 再推一次：新待办不应重复（notified_at 已写入），
    // 但这条有截止时间且已进入提醒窗口，会新增一条「到期」提醒 —— 这是正确行为。
    await pushViaBot({ dataDir: server.dataDir, bot });
    assert.equal(bot.received.length, 2, '应新增一条到期提醒');
    const second = JSON.parse(bot.received[1] ?? '{}') as { content?: string };
    assert.match(second.content ?? '', /即将到期/, '第二条应为到期提醒');
    assert.ok(!(second.content ?? '').includes('新待办：'), '新待办不应重复推送');

    // 第三次：两类提醒都推过了，不应再有新推送
    await pushViaBot({ dataDir: server.dataDir, bot });
    assert.equal(bot.received.length, 2, '两类提醒各只发生一次');
    socket.close();
  } finally {
    await server.stop();
    await bot.stop();
  }
});

test('推送失败时待办仍留在库里，且下次可重试', async () => {
  const server = await startServer({ BATCH_MAX_COUNT: '1' });
  // 指向一个已关闭端口，让推送必然失败
  const bot = await startFakeBot();
  await bot.stop();

  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));
    await waitForOutput(server, (out) => out.includes('[待办]'), 8000);

    // 推送失败不会抛错，也不会删待办
    await pushViaBot({ dataDir: server.dataDir, bot });

    const todos = readTodos(server.dataDir);
    assert.equal(todos.length, 1, '推送失败不应影响待办本身');
    socket.close();
  } finally {
    await server.stop();
  }
});
