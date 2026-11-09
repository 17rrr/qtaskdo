import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import {
  CHAOXING_TRANSFER_KEY,
  ChaoxingLoginError,
  createChaoxingPasswordSession,
  createCookieSession,
  encryptChaoxingCredential,
  type ChaoxingSession,
} from './auth.ts';

function decrypt(value: string): string {
  const key = Buffer.from(CHAOXING_TRANSFER_KEY, 'utf8');
  const decipher = createDecipheriv('aes-128-cbc', key, key);
  return Buffer.concat([
    decipher.update(Buffer.from(value, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

interface LoginCall {
  url: string;
  init: RequestInit;
}

function loginHarness(
  responder: (call: LoginCall) => Response | Promise<Response>,
  options: {
    username?: string;
    password?: string;
    fid?: string | null;
    now?: () => number;
    loginFailureCooldownMs?: number;
  } = {},
): {
  session: ChaoxingSession;
  calls: LoginCall[];
} {
  const calls: LoginCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return responder(call);
  };
  const session = createChaoxingPasswordSession({
    username: options.username ?? '13800138000',
    password: options.password ?? 'p@ss word',
    fid: options.fid,
    loginBaseUrl: 'http://127.0.0.1:9999/',
    fetchImpl,
    now: options.now,
    loginFailureCooldownMs: options.loginFailureCooldownMs,
  });
  return { session, calls };
}

function loginSuccessResponse(): Response {
  return new Response(JSON.stringify({ status: true, url: 'https://i.chaoxing.com' }), {
    status: 200,
    headers: { 'set-cookie': 'JSESSIONID=abc; Path=/; HttpOnly' },
  });
}

test('学习通传输加密是 AES-128-CBC + PKCS7 + Base64', () => {
  const encrypted = encryptChaoxingCredential('p@ss word');
  assert.match(encrypted, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(decrypt(encrypted), 'p@ss word');
});

test('账号密码登录：加密字段、fid、refer 与会话 Cookie', async () => {
  const { session, calls } = loginHarness(() => loginSuccessResponse());

  const cookie = await session.cookieHeader();
  assert.equal(cookie, 'JSESSIONID=abc');

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url, 'http://127.0.0.1:9999/fanyalogin');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.redirect, 'manual');

  const body = new URLSearchParams(String(call.init.body));
  assert.equal(body.get('fid'), '-1');
  assert.equal(body.get('t'), 'true');
  assert.equal(body.get('refer'), 'https://i.chaoxing.com');
  assert.equal(body.get('forbidotherlogin'), '0');
  assert.equal(decrypt(body.get('uname') ?? ''), '13800138000');
  assert.equal(decrypt(body.get('password') ?? ''), 'p@ss word');
  assert.equal(new Headers(call.init.headers).get('cookie'), null);
});

test('账号密码登录可指定学校 fid', async () => {
  const { session, calls } = loginHarness(() => loginSuccessResponse(), { fid: '503' });
  await session.cookieHeader();
  const body = new URLSearchParams(String(calls[0]?.init.body));
  assert.equal(body.get('fid'), '503');
});

test('并发取会话只登录一次', async () => {
  const { session, calls } = loginHarness(() => loginSuccessResponse());
  const headers = await Promise.all([
    session.cookieHeader(),
    session.cookieHeader(),
    session.cookieHeader(),
  ]);
  assert.deepEqual(headers, ['JSESSIONID=abc', 'JSESSIONID=abc', 'JSESSIONID=abc']);
  assert.equal(calls.length, 1);
});

test('refresh 丢弃旧 Cookie 并重新登录', async () => {
  let round = 0;
  const { session, calls } = loginHarness(() => {
    round += 1;
    return new Response(JSON.stringify({ status: true }), {
      status: 200,
      headers: { 'set-cookie': `ROUND=${String(round)}` },
    });
  });

  assert.equal(await session.cookieHeader(), 'ROUND=1');
  assert.equal(await session.refresh(), 'ROUND=2');
  assert.equal(calls.length, 2);
  const secondCookie = new Headers(calls[1]?.init.headers).get('cookie');
  assert.equal(secondCookie, null, '重登请求不应携带旧 Cookie');
});

test('登录失败返回服务端消息，不泄露密码', async () => {
  const { session } = loginHarness(
    () => new Response(JSON.stringify({ status: false, msg2: '密码错误' }), { status: 200 }),
  );

  await assert.rejects(
    () => session.cookieHeader(),
    (error: unknown) => {
      assert.ok(error instanceof ChaoxingLoginError);
      assert.equal(error.kind, 'auth');
      assert.match(error.message, /密码错误/);
      assert.doesNotMatch(error.message, /p@ss word/);
      return true;
    },
  );
});

test('非 JSON 登录响应按验证码/风控处理', async () => {
  const { session } = loginHarness(
    () => new Response('<html>请输入验证码</html>', { status: 200 }),
  );

  await assert.rejects(
    () => session.cookieHeader(),
    (error: unknown) => {
      assert.ok(error instanceof ChaoxingLoginError);
      assert.equal(error.kind, 'verification');
      return true;
    },
  );
});

test('登录成功但没有 Set-Cookie 时明确报错', async () => {
  const { session } = loginHarness(
    () => new Response(JSON.stringify({ status: true }), { status: 200 }),
  );
  await assert.rejects(
    () => session.cookieHeader(),
    (error: unknown) => {
      assert.ok(error instanceof ChaoxingLoginError);
      assert.equal(error.kind, 'auth');
      assert.match(error.message, /Cookie/);
      return true;
    },
  );
});

test('登录 HTTP 失败按 http 分类', async () => {
  const { session } = loginHarness(() => new Response('', { status: 503 }));
  await assert.rejects(
    () => session.cookieHeader(),
    (error: unknown) => {
      assert.ok(error instanceof ChaoxingLoginError);
      assert.equal(error.kind, 'http');
      return true;
    },
  );
});

test('登录失败后的冷却期内不重复请求', async () => {
  let nowMs = 0;
  let calls = 0;
  const { session } = loginHarness(
    () => {
      calls += 1;
      return new Response(JSON.stringify({ status: false, msg2: '密码错误' }));
    },
    { now: () => nowMs, loginFailureCooldownMs: 1000 },
  );

  await assert.rejects(() => session.cookieHeader());
  await assert.rejects(() => session.cookieHeader());
  assert.equal(calls, 1);

  nowMs = 1001;
  await assert.rejects(() => session.cookieHeader());
  assert.equal(calls, 2);
});

test('登录成功只认本次响应写入的 Cookie，不复用上次失败的脏 Cookie', async () => {
  let attempt = 0;
  const { session } = loginHarness(
    () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({ status: false, msg2: '失败' }), {
          status: 200,
          headers: { 'set-cookie': 'JUNK=1' },
        });
      }
      return new Response(JSON.stringify({ status: true }), { status: 200 });
    },
    { loginFailureCooldownMs: 0 },
  );

  await assert.rejects(() => session.cookieHeader());
  await assert.rejects(
    () => session.cookieHeader(),
    (error: unknown) => {
      assert.ok(error instanceof ChaoxingLoginError);
      assert.match(error.message, /未返回会话 Cookie/);
      return true;
    },
  );
  assert.equal(attempt, 2);
});

test('响应删除全部会话 Cookie 后，下次取会话会重新登录', async () => {
  let round = 0;
  const { session, calls } = loginHarness(() => {
    round += 1;
    return new Response(JSON.stringify({ status: true }), {
      status: 200,
      headers: { 'set-cookie': `ROUND=${String(round)}` },
    });
  });

  assert.equal(await session.cookieHeader(), 'ROUND=1');
  const deleted = new Headers();
  deleted.append('set-cookie', 'ROUND=; Max-Age=0');
  session.update(deleted);

  assert.equal(await session.cookieHeader(), 'ROUND=2');
  assert.equal(calls.length, 2);
});

test('登录失败文案会剥掉控制字符', async () => {
  const { session } = loginHarness(
    () =>
      new Response(
        JSON.stringify({ status: false, msg2: '\u001b]52;c;clipboard\u0007bad' }),
        { status: 200 },
      ),
  );

  await assert.rejects(
    () => session.cookieHeader(),
    (error: unknown) => {
      assert.ok(error instanceof ChaoxingLoginError);
      assert.equal(error.message.includes('\u001b'), false);
      assert.equal(error.message.includes('\u0007'), false);
      assert.match(error.message, /bad/);
      return true;
    },
  );
});

test('空白密码在构造会话时就被拒绝', () => {
  assert.throws(
    () =>
      createChaoxingPasswordSession({
        username: 'user',
        password: '   ',
        loginBaseUrl: 'http://127.0.0.1:9999',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ChaoxingLoginError);
      assert.equal(error.kind, 'auth');
      return true;
    },
  );
});

test('Cookie 模式刷新时给出明确的更新提示', async () => {
  const session = createCookieSession(' UID=1 ');
  assert.equal(await session.cookieHeader(), 'UID=1');
  await assert.rejects(
    () => session.refresh(),
    (error: unknown) => {
      assert.ok(error instanceof ChaoxingLoginError);
      assert.equal(error.kind, 'auth');
      assert.match(error.message, /CHAOXING_COOKIE/);
      return true;
    },
  );
});
