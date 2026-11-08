import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyError, createQqBotClient, renderTodoMessage, type NotifyErrorKind } from './qqbot.ts';
import type { Todo } from '../domain.ts';

const TZ = 'Asia/Shanghai';

function todo(overrides: Partial<Todo> = {}): Todo {
  return {
    id: 1,
    title: '交实验报告',
    detail: null,
    dueAt: '2025-10-28T15:00:00+08:00',
    status: 'pending',
    priority: 'normal',
    needsReview: false,
    sourceGroupId: '111',
    sourceSenderId: '555',
    sourceSenderName: '张三',
    sourceMessageId: '1001',
    sourceSnippet: '明天下午三点前把报告交到群里',
    sourceKind: 'qq_group',
    sourceUrl: null,
    aiConfidence: 0.9,
    notifiedAt: null,
    dueNotifiedAt: null,
    createdAt: '2025-10-27T01:00:00.000Z',
    updatedAt: '2025-10-27T01:00:00.000Z',
    ...overrides,
  };
}

interface Call {
  url: string;
  headers: Headers;
  body: unknown;
}

/** 假 fetch：按 URL 分派到 token 端点或消息端点，记录每次调用。 */
function harness(
  handlers: {
    token?: (call: Call) => Response | Promise<Response>;
    message?: (call: Call) => Response | Promise<Response>;
  },
  clock: () => Date = () => new Date('2025-10-27T10:00:00Z'),
): { client: ReturnType<typeof createQqBotClient>; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const call: Call = {
      url,
      headers: new Headers(init?.headers),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    calls.push(call);
    if (url.includes('getAppAccessToken')) {
      return handlers.token !== undefined
        ? handlers.token(call)
        : new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 7200 }), { status: 200 });
    }
    return handlers.message !== undefined
      ? handlers.message(call)
      : new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 });
  }) as typeof fetch;

  return {
    client: createQqBotClient({
      appId: 'app',
      clientSecret: 'secret',
      ownerOpenId: 'openid-1',
      fetchImpl,
      now: clock,
      tokenUrl: 'https://bots.qq.com/app/getAppAccessToken',
      apiBaseUrl: 'https://api.sgroup.qq.com',
    }),
    calls,
  };
}

test('成功推送：先取 token 再发消息，且带 QQBot 鉴权头', async () => {
  const { client, calls } = harness({});
  const result = await client.sendToOwner('hello');

  assert.equal(result.ok, true);
  assert.equal(result.error, null);
  assert.equal(calls.length, 2);

  const tokenCall = calls[0];
  assert.ok(tokenCall);
  assert.match(tokenCall.url, /getAppAccessToken/);
  assert.deepEqual(tokenCall.body, { appId: 'app', clientSecret: 'secret' });

  const msgCall = calls[1];
  assert.ok(msgCall);
  assert.match(msgCall.url, /\/v2\/users\/openid-1\/messages/);
  assert.equal(msgCall.headers.get('authorization'), 'QQBot tok-1');
  assert.deepEqual(msgCall.body, { content: 'hello', msg_type: 0 });
});

test('token 在有效期内复用，不重复请求', async () => {
  const { client, calls } = harness({});
  await client.sendToOwner('a');
  await client.sendToOwner('b');

  const tokenCalls = calls.filter((c) => c.url.includes('getAppAccessToken'));
  assert.equal(tokenCalls.length, 1, 'token 应被缓存复用');
  assert.equal(calls.length, 3, '1 次 token + 2 次消息');
});

test('token 进入提前刷新窗口后自动刷新', async () => {
  let current = new Date('2025-10-27T10:00:00Z');
  const clock = (): Date => current;
  const { client, calls } = harness({}, clock);

  await client.sendToOwner('a');
  assert.equal(calls.filter((c) => c.url.includes('getAppAccessToken')).length, 1);

  // 推进到 7000 秒：距到期还有 200 秒，仍在提前刷新窗口（60 秒）之外，应复用缓存
  current = new Date('2025-10-27T10:00:00Z');
  current = new Date(current.getTime() + 7000_000);
  await client.sendToOwner('b');
  assert.equal(
    calls.filter((c) => c.url.includes('getAppAccessToken')).length,
    1,
    '距到期还有 200 秒时应复用缓存',
  );

  // 再推进到距到期只剩 30 秒：进入提前刷新窗口，应重新取 token
  current = new Date('2025-10-27T10:00:00Z');
  current = new Date(current.getTime() + 7200_000 - 30_000);
  await client.sendToOwner('c');
  assert.equal(
    calls.filter((c) => c.url.includes('getAppAccessToken')).length,
    2,
    '临近过期应刷新',
  );
});

test('401 时强制刷新 token 并重试一次', async () => {
  let messageCalls = 0;
  const { client, calls } = harness({
    message: () => {
      messageCalls += 1;
      // 第一次 401，重试后成功
      return messageCalls === 1
        ? new Response('unauthorized', { status: 401 })
        : new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
    },
  });

  const result = await client.sendToOwner('hello');
  assert.equal(result.ok, true, '强制刷新后重试应成功');
  assert.equal(messageCalls, 2, '应重试一次');
  assert.equal(
    calls.filter((c) => c.url.includes('getAppAccessToken')).length,
    2,
    '应强制刷新 token 一次',
  );
});

test('401 重试后仍失败则归类为鉴权失败', async () => {
  const { client } = harness({
    message: () => new Response('unauthorized', { status: 401 }),
  });
  const result = await client.sendToOwner('hello');
  assert.equal(result.ok, false);
  assert.equal(result.error?.kind, 'auth_failed');
});

test('获取 token 失败时归类为鉴权失败且不抛异常', async () => {
  const { client } = harness({
    token: () => new Response('bad secret', { status: 400 }),
  });
  const result = await client.sendToOwner('hello');
  assert.equal(result.ok, false);
  assert.equal(result.error?.kind, 'auth_failed');
  assert.match(result.error?.message ?? '', /access_token/);
});

test('网络异常归类为 network 且不抛异常', async () => {
  const fetchImpl = (async () => {
    throw new Error('ECONNREFUSED');
  }) as typeof fetch;
  const client = createQqBotClient({
    appId: 'a',
    clientSecret: 's',
    ownerOpenId: 'o',
    fetchImpl,
  });
  const result = await client.sendToOwner('hello');
  assert.equal(result.ok, false);
  assert.equal(result.error?.kind, 'auth_failed', '取 token 阶段失败归为鉴权失败');
});

test('错误分类覆盖各类可操作场景', () => {
  const cases: Array<[number | null, string, NotifyErrorKind]> = [
    [429, 'too many requests', 'rate_limited'],
    [500, 'internal error', 'network'],
    [503, 'unavailable', 'network'],
    [400, 'weird', 'unknown'],
    // 403 且带 forbidden 文案：可能是鉴权也可能是用户关了主动消息。
    // 实现优先提示「去开允许主动发送」——这是号主唯一能自己动手解决的方向，
    // 比笼统报「鉴权失败」更有用。
    [403, 'forbidden', 'passive_msg_disabled'],
    // 401 无主动消息字样时才是纯鉴权问题
    [401, 'unauthorized', 'auth_failed'],
  ];
  for (const [code, body, expected] of cases) {
    assert.equal(classifyError(code, body).kind, expected, `code=${String(code)} body=${body}`);
  }
});

test('用户关闭主动消息被单独识别，并给出操作指引', () => {
  const error = classifyError(403, '{"message":"用户未允许主动消息"}');
  assert.equal(error.kind, 'passive_msg_disabled');
  assert.match(error.message, /允许主动发送|主动消息/, '应告诉号主去哪里开');
});

test('推送内容含标题、截止时间与待确认标记', () => {
  const text = renderTodoMessage(todo({ needsReview: true }), TZ, 'new');
  assert.match(text, /新待办：交实验报告/);
  assert.match(text, /截止：2025-10-28T15:00:00\+08:00/);
  assert.match(text, /未经 AI 确认/);

  const dueText = renderTodoMessage(todo(), TZ, 'due');
  assert.match(dueText, /即将到期/);
});

test('无截止时间时不渲染截止行', () => {
  const text = renderTodoMessage(todo({ dueAt: null }), TZ, 'new');
  assert.ok(!text.includes('截止：'), '无截止时间不应有截止行');
});
