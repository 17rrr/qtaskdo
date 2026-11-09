import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCookieSession, type ChaoxingSession } from './auth.ts';
import { createChaoxingClient } from './client.ts';

interface Call {
  url: string;
  init: RequestInit;
}

function harness(responder: (call: Call) => Response | Promise<Response>): {
  client: ReturnType<typeof createChaoxingClient>;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return responder(call);
  };
  const client = createChaoxingClient({
    baseUrl: 'https://mooc1.chaoxing.com/',
    session: createCookieSession('UID=1; _uid=2; fid=503'),
    fetchImpl,
  });
  return { client, calls };
}

test('带 Cookie 请求 /work/stu-work，并返回 HTML', async () => {
  const { client, calls } = harness(
    () => new Response('<html><li onclick="goTask(this);">作业</li></html>', { status: 200 }),
  );

  const result = await client.fetchHomeworkHtml();
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.match(result.html, /goTask/);

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, 'https://mooc1.chaoxing.com/work/stu-work?ut=s');
  const headers = new Headers(call.init.headers);
  assert.equal(headers.get('cookie'), 'UID=1; _uid=2; fid=503');
  assert.match(headers.get('user-agent') ?? '', /Mozilla/);
  assert.equal(call.init.redirect, 'manual');
});

test('302 重定向视为会话失效，Cookie 模式提示更新 Cookie', async () => {
  const { client } = harness(
    () =>
      new Response('', {
        status: 302,
        headers: { location: 'https://passport2.chaoxing.com/login' },
      }),
  );

  const result = await client.fetchHomeworkHtml();
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.kind, 'auth');
  assert.match(result.error.message, /Cookie/);
});

test('账号密码会话在 302 后自动重登并重试一次', async () => {
  const calls: Call[] = [];
  let cookie = 'SESSION=old';
  let refreshes = 0;
  const session: ChaoxingSession = {
    async cookieHeader() {
      return cookie;
    },
    async refresh() {
      refreshes += 1;
      cookie = 'SESSION=new';
      return cookie;
    },
    update() {},
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    const headers = new Headers(init?.headers);
    if (headers.get('cookie') === 'SESSION=old') {
      return new Response('', { status: 302, headers: { location: '/login' } });
    }
    return new Response('<html><li onclick="goTask(this);">作业</li></html>');
  };

  const client = createChaoxingClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session,
    fetchImpl,
  });
  const result = await client.fetchHomeworkHtml();
  assert.equal(result.ok, true);
  assert.equal(refreshes, 1);
  assert.equal(calls.length, 2);
  assert.equal(new Headers(calls[1]?.init.headers).get('cookie'), 'SESSION=new');
});

test('重登失败时返回明确的登录错误，不无限重试', async () => {
  let requests = 0;
  const session: ChaoxingSession = {
    async cookieHeader() {
      return 'SESSION=old';
    },
    async refresh() {
      throw new Error('密码错误');
    },
    update() {},
  };
  const client = createChaoxingClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session,
    fetchImpl: async () => {
      requests += 1;
      return new Response('', { status: 302 });
    },
  });

  const result = await client.fetchHomeworkHtml();
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.kind, 'auth');
  assert.match(result.error.message, /密码错误/);
  assert.equal(requests, 1);
});

test('登录页 HTML 视为会话失效', async () => {
  const { client } = harness(
    () => new Response('<html><a href="https://passport2.chaoxing.com/login">用户登录</a></html>'),
  );

  const result = await client.fetchHomeworkHtml();
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.kind, 'auth');
});

test('正常页面里的 9010 与脚本里的「用户登录」不会被误判', async () => {
  const { client } = harness(
    () =>
      new Response(
        '<html><script>var workId=9010123; var label="用户登录";</script><li onclick="goTask(this);">作业</li></html>',
      ),
  );
  const result = await client.fetchHomeworkHtml();
  assert.equal(result.ok, true);
});

test('9010 / 验证码页面视为访问验证，不盲目重试', async () => {
  const { client } = harness(
    () =>
      new Response('<html><title>提示页面</title><p>【9010】操作异常，请输入图片中的验证码</p></html>'),
  );

  const result = await client.fetchHomeworkHtml();
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.kind, 'verification');
  assert.match(result.error.message, /不会绕过/);
});

test('403 视为访问验证，不触发重登', async () => {
  let requests = 0;
  let refreshes = 0;
  const session: ChaoxingSession = {
    async cookieHeader() {
      return 'SESSION=ok';
    },
    async refresh() {
      refreshes += 1;
      return 'SESSION=new';
    },
    update() {},
  };
  const client = createChaoxingClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session,
    fetchImpl: async () => {
      requests += 1;
      return new Response('', { status: 403 });
    },
  });

  const result = await client.fetchHomeworkHtml();
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.kind, 'verification');
  assert.match(result.error.message, /403/);
  assert.equal(refreshes, 0);
  assert.equal(requests, 1);
});

test('429、5xx 与网络异常分别归类', async () => {
  const rate = harness(() => new Response('', { status: 429 }));
  const rateResult = await rate.client.fetchHomeworkHtml();
  assert.equal(rateResult.ok, false);
  if (!rateResult.ok) assert.equal(rateResult.error.kind, 'http');

  const server = harness(() => new Response('', { status: 503 }));
  const serverResult = await server.client.fetchHomeworkHtml();
  assert.equal(serverResult.ok, false);
  if (!serverResult.ok) assert.equal(serverResult.error.kind, 'http');

  const network = harness(() => {
    throw new Error('ECONNRESET');
  });
  const networkResult = await network.client.fetchHomeworkHtml();
  assert.equal(networkResult.ok, false);
  if (!networkResult.ok) {
    assert.equal(networkResult.error.kind, 'network');
    assert.match(networkResult.error.message, /ECONNRESET/);
  }
});

test('空页面被视为解析失败，而不是「今天没有作业」', async () => {
  const { client } = harness(() => new Response('   ', { status: 200 }));
  const result = await client.fetchHomeworkHtml();
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.error.kind, 'parse');
});
