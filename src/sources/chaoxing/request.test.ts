import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChaoxingSession } from './auth.ts';
import {
  createChaoxingRequestGate,
  postChaoxingForm,
  requestChaoxingHtml,
} from './request.ts';

function fakeSession(): { session: ChaoxingSession; state: { refreshes: number } } {
  const state = { refreshes: 0 };
  return {
    state,
    session: {
      async cookieHeader() {
        return state.refreshes === 0 ? 'OLD=1' : 'NEW=2';
      },
      async refresh() {
        state.refreshes += 1;
        return 'NEW=2';
      },
      update() {
        // 测试不关心响应 Set-Cookie
      },
    },
  };
}

test('共享 gate 串行执行学习通请求', async () => {
  const gate = createChaoxingRequestGate();
  let active = 0;
  let maxActive = 0;

  await Promise.all(
    [0, 1, 2].map((index) =>
      gate.run(async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return index;
      }),
    ),
  );

  assert.equal(maxActive, 1);
});

test('gate 中一个任务失败不会阻断后续任务', async () => {
  const gate = createChaoxingRequestGate();
  await assert.rejects(
    () =>
      gate.run(async () => {
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.equal(await gate.run(async () => 42), 42);
});

test('followRedirects 跟随学习通站内跳转，并返回最终地址', async () => {
  const { session } = fakeSession();
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/android/mtaskmsgspecial')) {
      return new Response(null, {
        status: 302,
        headers: { location: '/mooc-ans/work/phone/task-work?taskrefId=42' },
      });
    }
    return new Response('<html>task-work</html>', { status: 200 });
  };

  const result = await requestChaoxingHtml(
    'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=42',
    { session, fetchImpl, followRedirects: true },
  );

  assert.equal(result.ok, true);
  if (result.ok) assert.match(result.url, /\/mooc-ans\/work\/phone\/task-work/);
  assert.equal(calls.length, 2);
});

test('followRedirects 拒绝登录页、外部域、降级和过多跳转', async () => {
  const targets: Array<[string, string, 'auth' | 'parse']> = [
    ['https://mooc1.chaoxing.com/entry', 'https://passport2.chaoxing.com/login?fid=-1', 'auth'],
    ['https://mooc1.chaoxing.com/entry', 'https://evil.example/steal', 'parse'],
    ['https://mooc1.chaoxing.com/entry', 'http://mooc1-api.chaoxing.com/task-work', 'parse'],
    ['https://mooc1.chaoxing.com/entry', 'https://mooc1.chaoxing.com:8443/task-work', 'parse'],
    ['http://127.0.0.1:9000/entry', 'http://127.0.0.1:1234/task-work', 'parse'],
    ['http://127.0.0.1:9000/entry', 'http://mooc1.chaoxing.com/task-work', 'parse'],
    ['http://127.0.0.1:9000/entry', 'https://127.0.0.1:9000/task-work', 'parse'],
  ];
  for (const [from, location, kind] of targets) {
    const { session } = fakeSession();
    const result = await requestChaoxingHtml(from, {
      session,
      followRedirects: true,
      fetchImpl: async () => new Response(null, { status: 302, headers: { location } }),
    });
    assert.equal(result.ok, false, `不应从 ${from} 跟随 ${location}`);
    if (!result.ok) assert.equal(result.error.kind, kind);
  }

  const { session: noLocationSession } = fakeSession();
  const noLocation = await requestChaoxingHtml('https://mooc1.chaoxing.com/entry', {
    session: noLocationSession,
    followRedirects: true,
    fetchImpl: async () => new Response(null, { status: 302 }),
  });
  assert.equal(noLocation.ok, false);
  if (!noLocation.ok) assert.equal(noLocation.error.kind, 'auth');

  const { session: mirrorSession } = fakeSession();
  let mirrorCalls = 0;
  const mirror = await requestChaoxingHtml('http://127.0.0.1:9000/entry', {
    session: mirrorSession,
    followRedirects: true,
    fetchImpl: async () => {
      mirrorCalls += 1;
      return mirrorCalls === 1
        ? new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:9000/task-work' },
          })
        : new Response('<html>ok</html>', { status: 200 });
    },
  });
  assert.equal(mirror.ok, true);
  if (mirror.ok) assert.match(mirror.url, /task-work/);

  const { session } = fakeSession();
  let calls = 0;
  const loop = await requestChaoxingHtml('https://mooc1.chaoxing.com/entry', {
    session,
    followRedirects: true,
    fetchImpl: async () => {
      calls += 1;
      return new Response(null, {
        status: 302,
        headers: { location: '/entry' },
      });
    },
  });
  assert.equal(loop.ok, false);
  if (!loop.ok) assert.match(loop.error.message, /重定向超过/);
  assert.equal(calls, 4);
});

test('跟随重定向时每一跳都带上新下发的 Cookie', async () => {
  let hasSecondCookie = false;
  const cookies: string[] = [];
  const session: ChaoxingSession = {
    async cookieHeader() {
      return hasSecondCookie ? 'c1=1; c2=2' : 'c1=1';
    },
    async refresh() {
      throw new Error('not expected');
    },
    update(headers) {
      if ((headers.get('set-cookie') ?? '').includes('c2=2')) hasSecondCookie = true;
    },
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    cookies.push(new Headers(init?.headers).get('cookie') ?? '');
    return String(input).endsWith('/two')
      ? new Response('<html>ok</html>', { status: 200 })
      : new Response(null, {
          status: 302,
          headers: { location: '/two', 'set-cookie': 'c2=2; Path=/' },
        });
  };

  const result = await requestChaoxingHtml('https://i.chaoxing.com/one', {
    session,
    followRedirects: true,
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(cookies, ['c1=1', 'c1=1; c2=2']);
});

test('同主机 http 重定向升级为 https，不发明文请求', async () => {
  const { session } = fakeSession();
  const requests: string[] = [];
  const result = await requestChaoxingHtml('https://i.chaoxing.com/base?ws=1', {
    session,
    followRedirects: true,
    fetchImpl: async (input) => {
      requests.push(String(input));
      return requests.length === 1
        ? new Response(null, {
            status: 302,
            headers: { location: 'http://i.chaoxing.com/base?ws=2' },
          })
        : new Response('<html>space</html>', { status: 200 });
    },
  });

  assert.equal(result.ok, true);
  assert.equal(requests[0], 'https://i.chaoxing.com/base?ws=1');
  assert.equal(requests[1], 'https://i.chaoxing.com/base?ws=2');
});

test('默认不跟随 3xx，仍把重定向当会话失效', async () => {
  const { session } = fakeSession();
  const result = await requestChaoxingHtml('https://mooc1.chaoxing.com/entry', {
    session,
    fetchImpl: async () =>
      new Response(null, {
        status: 302,
        headers: { location: '/mooc-ans/work/phone/task-work' },
      }),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.kind, 'auth');
});

test('登录标记只在可见文本里判断，正常答题页脚本不误报', async () => {
  const { session } = fakeSession();
  const page = `<html><head><script>
    var loginUrl = 'https://passport2.chaoxing.com/login';
    var tip = '请先登录';
  </script></head><body><div class="TiMu">题目</div></body></html>`;

  const ok = await requestChaoxingHtml('https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork', {
    session,
    fetchImpl: async () => new Response(page),
  });
  assert.equal(ok.ok, true);

  const login = await requestChaoxingHtml('https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork', {
    session,
    fetchImpl: async () => new Response('<html><body><div>请先登录</div></body></html>'),
  });
  assert.equal(login.ok, false);
  if (!login.ok) assert.equal(login.error.kind, 'auth');
});

test('验证码输入框的 placeholder 不会被当成验证页', async () => {
  const { session } = fakeSession();
  const page = `<html><body>
    <input type="text" class="verifyInput" placeholder="请输入验证码" />
    <div class="questionLi">题目</div>
  </body></html>`;
  const ok = await requestChaoxingHtml('https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork', {
    session,
    fetchImpl: async () => new Response(page),
  });
  assert.equal(ok.ok, true);

  const verify = await requestChaoxingHtml('https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork', {
    session,
    fetchImpl: async () => new Response('<html><body><div>请输入验证码</div></body></html>'),
  });
  assert.equal(verify.ok, false);
  if (!verify.ok) assert.equal(verify.error.kind, 'verification');
});

test('表单 POST 遇到 302 只重登一次再重试，并保留表单体', async () => {
  const { session, state } = fakeSession();
  const calls: Array<{ cookie: string; body: string }> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    calls.push({
      cookie: new Headers(init?.headers).get('cookie') ?? '',
      body: String(init?.body ?? ''),
    });
    return calls.length === 1
      ? new Response(null, { status: 302, headers: { location: '/login' } })
      : new Response('{"status":true}', { status: 200 });
  };

  const result = await postChaoxingForm(
    'https://mooc1.chaoxing.com/save?tempSave=true',
    { tempSave: 'true', answerq1: 'B' },
    { intent: 'save-draft', session, fetchImpl },
  );

  assert.equal(result.ok, true);
  assert.equal(state.refreshes, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.cookie, 'OLD=1');
  assert.equal(calls[1]?.cookie, 'NEW=2');
  const body = new URLSearchParams(calls[1]?.body ?? '');
  assert.equal(body.get('tempSave'), 'true');
  assert.equal(body.get('answerq1'), 'B');
});

test('表单 POST 不跟随 Location', async () => {
  const calls: string[] = [];
  const session: ChaoxingSession = {
    async cookieHeader() {
      return 'C=1';
    },
    async refresh() {
      throw new Error('refresh blocked');
    },
    update() {
      // ignore
    },
  };
  const saveUrl = 'https://mooc1.chaoxing.com/save?tempSave=true';
  const result = await postChaoxingForm(
    saveUrl,
    { tempSave: 'true' },
    {
      intent: 'save-draft',
      session,
      fetchImpl: async (input) => {
        calls.push(String(input));
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/steal' },
        });
      },
    },
  );

  assert.equal(result.ok, false);
  assert.deepEqual(calls, [saveUrl]);
});

test('表单返回 200 登录页或验证页时不能当成保存成功', async () => {
  const loginSession = fakeSession();
  const login = await postChaoxingForm(
    'https://mooc1.chaoxing.com/save?tempSave=true',
    { tempSave: 'true' },
    {
      intent: 'save-draft',
      session: loginSession.session,
      fetchImpl: async () => new Response('<html>请先登录</html>', { status: 200 }),
    },
  );
  assert.equal(login.ok, false);
  if (!login.ok) assert.equal(login.error.kind, 'auth');
  assert.equal(loginSession.state.refreshes, 1, '200 登录页应尝试重登一次');

  const verifySession = fakeSession();
  const verification = await postChaoxingForm(
    'https://mooc1.chaoxing.com/save?tempSave=true',
    { tempSave: 'true' },
    {
      intent: 'save-draft',
      session: verifySession.session,
      fetchImpl: async () => new Response('<html>请输入验证码</html>', { status: 200 }),
    },
  );
  assert.equal(verification.ok, false);
  if (!verification.ok) assert.equal(verification.error.kind, 'verification');
  assert.equal(verifySession.state.refreshes, 0, '验证页不应触发重登');
});

test('同一 401 按 POST 意图区分：收件箱查询/存草稿可重放，正式提交不可重放', async () => {
  for (const intent of ['query', 'save-draft', 'final-submit'] as const) {
    const { session, state } = fakeSession();
    let calls = 0;
    const result = await postChaoxingForm('https://mooc1.chaoxing.com/work', {}, {
      intent,
      session,
      fetchImpl: async () => ++calls === 1
        ? new Response(null, { status: 401 })
        : new Response('{"status":true}'),
    });

    const replayable = intent !== 'final-submit';
    assert.equal(state.refreshes, replayable ? 1 : 0, intent);
    assert.equal(calls, replayable ? 2 : 1, intent);
    assert.equal(result.ok, replayable, intent);
    if (!result.ok) assert.equal(result.error.kind, 'auth');
  }
});

test('正式提交发出后请求或响应读取中断都返回结果未知，不重发', async () => {
  for (const stage of ['send', 'read']) {
    const { session, state } = fakeSession();
    let calls = 0;
    const result = await postChaoxingForm('https://mooc1.chaoxing.com/work', {}, {
      intent: 'final-submit',
      session,
      fetchImpl: async () => {
        calls++;
        if (stage === 'send') throw new Error('fixture: request interrupted');
        return new Response(new ReadableStream({
          start(controller) { controller.error(new Error('fixture: body interrupted')); },
        }));
      },
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.kind, 'unknown', stage);
    assert.equal(calls, 1);
    assert.equal(state.refreshes, 0);
  }
});
