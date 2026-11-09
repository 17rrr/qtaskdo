import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createServer } from 'node:http';
import type { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { openStore } from '../src/store/index.ts';
import { encryptChaoxingCredential } from '../src/sources/chaoxing/auth.ts';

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
      // 面板端口也必须动态分配：里程碑 4 起 main 会真的监听 HTTP_PORT。
      // 漏了这一项时所有 e2e 子进程都抢默认的 8787，而 node --test 默认并发跑
      // 多个测试文件 → EADDRINUSE，失败条数随机漂移，最糟时进程挂住不退。
      HTTP_PORT: '0',
      HTTP_HOST: '127.0.0.1',
      HTTP_PASSWORD: '',
      DATA_DIR: dataDir,
      TZ: 'Asia/Shanghai',
      // 屏蔽开发者 .env 里的可选层：e2e 必须 hermetic，不能因为本机配了
      // 学习通 Cookie / AI / QQ 机器人就真的发外网请求。需要启用的用例
      // 通过 extraEnv 显式覆盖。
      AI_BASE_URL: '',
      AI_API_KEY: '',
      AI_MODEL: '',
      OWNER_HINT: '',
      QQBOT_APP_ID: '',
      QQBOT_CLIENT_SECRET: '',
      QQBOT_OWNER_OPENID: '',
      CHAOXING_COOKIE: '',
      CHAOXING_USERNAME: '',
      CHAOXING_PASSWORD: '',
      CHAOXING_FID: '',
      CHAOXING_POLL_MS: '',
      CHAOXING_BASE_URL: '',
      CHAOXING_LOGIN_BASE_URL: '',
      NAPCAT_HTTP_URL: '',
      NAPCAT_DIR: '',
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
function readTodos(dataDir: string): Array<{
  id: number;
  title: string;
  detail: string | null;
  dueAt: string | null;
  needsReview: boolean;
  sourceKind: string;
  sourceGroupId: string | null;
  sourceSenderName: string | null;
  sourceMessageId: string | null;
  sourceUrl: string | null;
}> {
  const store = openStore({ dataDir });
  store.migrate();
  const todos = store.listTodos().map((t) => ({
    id: t.id,
    title: t.title,
    detail: t.detail,
    dueAt: t.dueAt,
    needsReview: t.needsReview,
    sourceKind: t.sourceKind,
    sourceGroupId: t.sourceGroupId,
    sourceSenderName: t.sourceSenderName,
    sourceMessageId: t.sourceMessageId,
    sourceUrl: t.sourceUrl,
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

// ────────────────────────────────────────────────────────────
// 里程碑 4：面板随进程起来，能加载页面并操作待办
// ────────────────────────────────────────────────────────────

/** 从进程输出里等面板端口 */
async function waitForPanelPort(server: RunningServer): Promise<number> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const match = /面板已就绪：http:\/\/[^\s:]+:(\d+)/.exec(server.output());
    if (match !== null && match[1] !== undefined) return Number(match[1]);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`未等到面板端口。输出：\n${server.output()}`);
}

test('面板随进程启动，首页与静态资源可加载', async () => {
  const server = await startServer();
  try {
    const panelPort = await waitForPanelPort(server);
    const base = `http://127.0.0.1:${String(panelPort)}`;

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    const html = await page.text();
    assert.match(html, /待办面板/, '首页应是面板而不是 404');

    // 无构建前端依赖这些静态资源单独可加载
    assert.equal((await fetch(`${base}/styles.css`)).status, 200);
    assert.equal((await fetch(`${base}/app.js`)).status, 200);
    assert.equal((await fetch(`${base}/answers.js`)).status, 200);
    assert.equal((await fetch(`${base}/napcat.js`)).status, 200);
  } finally {
    await server.stop();
  }
});

test('从面板手工新增的待办真的落库，并能读回', async () => {
  const server = await startServer();
  try {
    const panelPort = await waitForPanelPort(server);
    const base = `http://127.0.0.1:${String(panelPort)}`;

    const created = await fetch(`${base}/api/todos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '面板补录的任务', dueAt: '2025-10-30T15:00', priority: 'high' }),
    });
    assert.equal(created.status, 201);
    const todo = (await created.json()) as { id: number; dueAt: string };

    // 直接查库确认：走的是真 store，不是内存假对象
    const todos = readTodos(server.dataDir);
    assert.equal(todos.length, 1);
    assert.equal(todos[0]?.title, '面板补录的任务');
    // 裸时间按配置时区解释
    assert.equal(todos[0]?.dueAt, '2025-10-30T15:00:00+08:00');

    // 通过 API 勾选完成，库里的状态应真的变了
    const patched = await fetch(`${base}/api/todos/${String(todo.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    });
    assert.equal(patched.status, 200);

    const store = openStore({ dataDir: server.dataDir });
    store.migrate();
    assert.equal(store.getTodo(todo.id)?.status, 'done');
    store.close();
  } finally {
    await server.stop();
  }
});

test('群消息产生的待办也能在面板列表里看到', async () => {
  // 这条把两条链路接起来：NapCat 进来的待办 → 面板可见
  const server = await startServer({ BATCH_MAX_COUNT: '1' });
  try {
    const panelPort = await waitForPanelPort(server);
    const base = `http://127.0.0.1:${String(panelPort)}`;

    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));
    await waitForOutput(server, (out) => out.includes('[待办]'), 8000);

    const list = await fetch(`${base}/api/todos`);
    const data = (await list.json()) as { todos: Array<{ title: string; needsReview: boolean; sourceGroupId: string | null }> };
    const fromGroup = data.todos.find((t) => t.sourceGroupId === GROUP_ID);
    assert.ok(fromGroup, `面板应能看到群消息派生的待办。输出：\n${server.output()}`);
    assert.equal(fromGroup.title, '报告交到群里');
    assert.equal(fromGroup.needsReview, true, '规则抽取的应标记待确认');

    socket.close();
  } finally {
    await server.stop();
  }
});

test('配置口令时：面板壳可加载，数据接口要口令，前端会带 authorization', async () => {
  // 回归：曾经前端从不发 Authorization 头，导致配置口令后浏览器里完全不可用。
  const server = await startServer({ HTTP_PASSWORD: 'panel-secret' });
  try {
    const panelPort = await waitForPanelPort(server);
    const base = `http://127.0.0.1:${String(panelPort)}`;

    // 面板壳不需要口令，否则浏览器连页面都拿不到
    assert.equal((await fetch(`${base}/`)).status, 200);

    // 前端代码必须会发 authorization 并在 401 时索要口令
    const appJs = await (await fetch(`${base}/app.js`)).text();
    assert.match(appJs, /authorization/i, 'app.js 必须发送 authorization 头');
    assert.match(appJs, /prompt\(/, 'app.js 必须提供口令输入入口');

    // 数据接口要口令
    assert.equal((await fetch(`${base}/api/todos`)).status, 401);

    // 带上口令后可读写
    const created = await fetch(`${base}/api/todos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer panel-secret' },
      body: JSON.stringify({ title: '需要口令才能建' }),
    });
    assert.equal(created.status, 201);
    assert.equal(readTodos(server.dataDir).length, 1);
  } finally {
    await server.stop();
  }
});

test('静态资源回落用 HTML 类型，且面板能加载真实 frontend 文件', async () => {
  const server = await startServer();
  try {
    const panelPort = await waitForPanelPort(server);
    const base = `http://127.0.0.1:${String(panelPort)}`;

    // 真实 public/ 目录下的三个文件都要能取到
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /待办面板/);
    assert.equal((await fetch(`${base}/styles.css`)).status, 200);
    assert.equal((await fetch(`${base}/app.js`)).status, 200);

    // 未知扩展名的路径回落成 index.html 时，类型必须是 HTML
    const fallback = await fetch(`${base}/nope.png`);
    assert.equal(fallback.status, 200);
    assert.match(fallback.headers.get('content-type') ?? '', /text\/html/);
  } finally {
    await server.stop();
  }
});

test('面板能通过 API 管理关注群（用户故事 10）', async () => {
  const server = await startServer();
  try {
    const panelPort = await waitForPanelPort(server);
    const base = `http://127.0.0.1:${String(panelPort)}`;

    const added = await fetch(`${base}/api/groups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ groupId: '999', name: '新关注的群' }),
    });
    assert.equal(added.status, 201);

    const list = (await (await fetch(`${base}/api/groups`)).json()) as {
      groups: Array<{ groupId: string; name: string | null }>;
    };
    const found = list.groups.find((g) => g.groupId === '999');
    assert.ok(found, '新增的关注群应出现在列表里');
    assert.equal(found.name, '新关注的群');

    // 取消关注
    assert.equal((await fetch(`${base}/api/groups/999`, { method: 'DELETE' })).status, 200);
    const after = (await (await fetch(`${base}/api/groups`)).json()) as {
      groups: Array<{ groupId: string }>;
    };
    assert.ok(!after.groups.some((g) => g.groupId === '999'), '取消后不应再出现');
  } finally {
    await server.stop();
  }
});

test('学习通作业同步：Cookie 拉取 → 待办入库，已完成作业跳过', async () => {
  const cookies: Array<string | undefined> = [];
  const paths: string[] = [];
  const fake = createServer((request, response) => {
    paths.push(request.url ?? '');
    cookies.push(request.headers.cookie);
    if (request.url?.startsWith('/work/stu-work')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<html><body>
        <li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&amp;classId=8&amp;workId=42&amp;answerId=0&amp;enc=x">
          <div class="right-content"><p class="overHidden2 fl">学习通实验一</p><p class="status fl">未交</p></div>
          <span>《数据结构》</span><span class="fr">剩余7天</span>
        </li>
        <li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&amp;classId=8&amp;workId=43&amp;answerId=0&amp;enc=x">
          <div class="right-content"><p class="overHidden2 fl">已完成作业</p><p class="status fl">已完成</p></div>
        </li>
      </body></html>`);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const address = fake.address();
  const fakePort = typeof address === 'object' && address !== null ? address.port : 0;

  const server = await startServer({
    CHAOXING_COOKIE: 'UID=1; _uid=2',
    CHAOXING_BASE_URL: `http://127.0.0.1:${String(fakePort)}`,
    CHAOXING_POLL_MS: '60000',
  });
  try {
    await waitForOutput(server, (out) => out.includes('学习通：发现 2 条作业'), 8000);

    const todos = readTodos(server.dataDir);
    assert.equal(todos.length, 1, `只应导入未交作业。输出：\n${server.output()}`);
    const todo = todos[0];
    assert.ok(todo);
    assert.equal(todo.title, '学习通实验一');
    // 用相对截止时间，避免测试在某个固定日期之后必然过期。
    assert.ok(todo.dueAt !== null, '相对截止时间应被换算成绝对时间');
    const dueMs = Date.parse(todo.dueAt ?? '');
    assert.ok(Number.isFinite(dueMs) && dueMs > Date.now(), `截止时间应在未来：${todo.dueAt}`);
    assert.equal(todo.sourceKind, 'chaoxing');
    assert.equal(todo.sourceGroupId, '7');
    assert.equal(todo.sourceSenderName, '数据结构');
    assert.equal(todo.sourceMessageId, '42');
    assert.match(todo.sourceUrl ?? '', /workId=42/);
    assert.match(todo.detail ?? '', /课程：数据结构/);

    assert.ok(paths.some((path) => path === '/work/stu-work?ut=s'));
    assert.equal(cookies[0], 'UID=1; _uid=2', '应携带配置的 Cookie');
  } finally {
    await server.stop();
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
});

test('学习通账号密码登录 → 会话 Cookie → 作业入库', async () => {
  const paths: string[] = [];
  const cookies: Array<string | undefined> = [];
  const loginBodies: string[] = [];
  const fake = createServer((request, response) => {
    paths.push(request.url ?? '');
    cookies.push(request.headers.cookie);

    if (request.method === 'POST' && request.url === '/fanyalogin') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        loginBodies.push(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'SESSION=ok; Path=/; HttpOnly',
        });
        response.end(JSON.stringify({ status: true }));
      });
      return;
    }

    if (request.url?.startsWith('/work/stu-work')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<html><body>
        <li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=9&amp;classId=10&amp;workId=99&amp;answerId=0&amp;enc=x">
          <div class="right-content"><p class="overHidden2 fl">密码登录作业</p><p class="status fl">未交</p></div>
          <span>《编译原理》</span><span class="fr">剩余7天</span>
        </li>
      </body></html>`);
      return;
    }

    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const address = fake.address();
  const fakePort = typeof address === 'object' && address !== null ? address.port : 0;
  const fakeBase = `http://127.0.0.1:${String(fakePort)}`;
  const username = '13800138000';
  const password = 'test-pass';

  const server = await startServer({
    CHAOXING_USERNAME: username,
    CHAOXING_PASSWORD: password,
    CHAOXING_BASE_URL: fakeBase,
    CHAOXING_LOGIN_BASE_URL: fakeBase,
    CHAOXING_POLL_MS: '60000',
  });
  try {
    await waitForOutput(server, (out) => out.includes('学习通：发现 1 条作业'), 8000);

    assert.ok(paths.includes('/fanyalogin'), `应请求登录接口。实际：${paths.join(', ')}`);
    assert.ok(loginBodies.length >= 1);
    const body = new URLSearchParams(loginBodies[0]);
    assert.equal(body.get('fid'), '-1');
    assert.equal(body.get('uname'), encryptChaoxingCredential(username));
    assert.equal(body.get('password'), encryptChaoxingCredential(password));

    const homeworkCookie = cookies[paths.findIndex((p) => p.startsWith('/work/stu-work'))];
    assert.equal(homeworkCookie, 'SESSION=ok', '作业请求应携带登录会话 Cookie');

    const todos = readTodos(server.dataDir);
    assert.equal(todos.length, 1);
    assert.equal(todos[0]?.title, '密码登录作业');
    assert.equal(todos[0]?.sourceKind, 'chaoxing');
    assert.equal(server.output().includes(password), false, '日志不能出现密码');
  } finally {
    await server.stop();
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
});

test('学习通作业 → 只读抓题 → AI 答案草稿 API', async () => {
  const paths: string[] = [];
  let aiBody = '';
  const fake = createServer((request, response) => {
    paths.push(request.url ?? '');

    if (request.url?.startsWith('/work/stu-work')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<html><body>
        <li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&amp;classId=8&amp;workId=42&amp;answerId=0&amp;enc=x">
          <div class="right-content"><p class="overHidden2 fl">AI 答题作业</p><p class="status fl">未交</p></div>
          <span>《数据结构》</span><span class="fr">剩余7天</span>
        </li>
      </body></html>`);
      return;
    }

    if (request.url?.startsWith('/api/selectWorkQuestion')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`
        <div class="TiMu" data-question-id="q1">
          <div class="Zy_TItle">【单选题】1 + 1 = ?</div>
          <ul class="Zy_ulTop">
            <li><i class="fl">A</i><p>1</p></li>
            <li><i class="fl">B</i><p>2</p></li>
          </ul>
        </div>`);
      return;
    }

    if (request.url === '/chat/completions' && request.method === 'POST') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        aiBody = Buffer.concat(chunks).toString('utf8');
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify([
                    {
                      question_id: 'q1',
                      answer: 'B',
                      explanation: '1 + 1 = 2',
                      confidence: 0.99,
                    },
                  ]),
                },
              },
            ],
          }),
        );
      });
      return;
    }

    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const address = fake.address();
  const fakePort = typeof address === 'object' && address !== null ? address.port : 0;
  const fakeBase = `http://127.0.0.1:${String(fakePort)}`;

  const server = await startServer({
    CHAOXING_COOKIE: 'UID=1; _uid=2',
    CHAOXING_BASE_URL: fakeBase,
    CHAOXING_POLL_MS: '60000',
    AI_BASE_URL: fakeBase,
    AI_API_KEY: 'sk-test',
    AI_MODEL: 'test-model',
  });
  try {
    await waitForOutput(server, (out) => out.includes('学习通：发现 1 条作业'), 8000);
    const todo = readTodos(server.dataDir)[0];
    assert.ok(todo, '应先导入学习通待办');

    const panelPort = await waitForPanelPort(server);
    const response = await fetch(
      `http://127.0.0.1:${String(panelPort)}/api/todos/${String(todo.id)}/answers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      questions: Array<{ stem: string }>;
      drafts: Array<{ answer: string }>;
      aiEnabled: boolean;
      model: string | null;
      aiError: string | null;
    };
    assert.equal(body.ok, true);
    assert.equal(body.questions.length, 1);
    assert.match(body.questions[0]?.stem ?? '', /1 \+ 1/);
    assert.equal(body.drafts[0]?.answer, 'B');
    assert.equal(body.aiEnabled, true);
    assert.equal(body.model, 'test-model');
    assert.equal(body.aiError, null);
    assert.ok(paths.some((path) => path.startsWith('/api/selectWorkQuestion')));
    assert.match(aiBody, /1 \+ 1/, '发给 AI 的题干不能被选项文本误删');
  } finally {
    await server.stop();
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
});

test('AI 失败降级时，错误会出现在面板的 /api/status 里（用户故事 64）', async () => {
  const server = await startServer({
    BATCH_MAX_COUNT: '1',
    // 指向必然连不上的 AI 端点，触发「失败 → 重试 → 降级」整条路径
    AI_BASE_URL: 'http://127.0.0.1:1/v1',
    AI_API_KEY: 'sk-test',
    AI_MODEL: 'test-model',
  });
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));
    // 等降级完成（待办仍会产出，但标记待确认）
    await waitForOutput(server, (out) => out.includes('[待办]'), 12_000);

    const panelPort = await waitForPanelPort(server);
    const status = (await (
      await fetch(`http://127.0.0.1:${String(panelPort)}/api/status`)
    ).json()) as { recentErrors: Array<{ source: string; message: string }> };

    const aiErrors = status.recentErrors.filter((e) => e.source === 'ai');
    assert.ok(aiErrors.length > 0, `AI 错误应出现在面板状态里。实际：${JSON.stringify(status.recentErrors)}`);
    socket.close();
  } finally {
    await server.stop();
  }
});

test('手工新增可带 detail 与 priority，且落库可读（用户故事 58/59）', async () => {
  // 回归：新增表单曾缺 detail 字段，导致「详情」只能靠编辑补，而编辑当初也只改标题与截止。
  const server = await startServer();
  try {
    const panelPort = await waitForPanelPort(server);
    const base = `http://127.0.0.1:${String(panelPort)}`;

    const created = await fetch(`${base}/api/todos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '带详情的任务', detail: '这是补充说明', priority: 'high' }),
    });
    assert.equal(created.status, 201);
    const todo = (await created.json()) as { id: number; detail: string; priority: string };
    assert.equal(todo.detail, '这是补充说明');
    assert.equal(todo.priority, 'high');

    // 直接查库确认持久化
    const store = openStore({ dataDir: server.dataDir });
    store.migrate();
    const fromDb = store.getTodo(todo.id);
    assert.equal(fromDb?.detail, '这是补充说明');
    assert.equal(fromDb?.priority, 'high');
    store.close();

    // 编辑时四项一起改（用户故事 58）
    const patched = await fetch(`${base}/api/todos/${String(todo.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: '改过的标题',
        detail: '改过的详情',
        dueAt: '2025-11-01T09:00',
        priority: 'low',
      }),
    });
    assert.equal(patched.status, 200);
    const updated = (await patched.json()) as {
      title: string;
      detail: string;
      dueAt: string;
      priority: string;
    };
    assert.equal(updated.title, '改过的标题');
    assert.equal(updated.detail, '改过的详情');
    assert.equal(updated.dueAt, '2025-11-01T09:00:00+08:00');
    assert.equal(updated.priority, 'low');
  } finally {
    await server.stop();
  }
});
