import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChaoxingSession } from './auth.ts';
import { createChaoxingRequestGate, postChaoxingForm } from './request.ts';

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
    { session, fetchImpl },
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

test('表单返回 200 登录页或验证页时不能当成保存成功', async () => {
  const loginSession = fakeSession();
  const login = await postChaoxingForm(
    'https://mooc1.chaoxing.com/save?tempSave=true',
    { tempSave: 'true' },
    {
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
      session: verifySession.session,
      fetchImpl: async () => new Response('<html>请输入验证码</html>', { status: 200 }),
    },
  );
  assert.equal(verification.ok, false);
  if (!verification.ok) assert.equal(verification.error.kind, 'verification');
  assert.equal(verifySession.state.refreshes, 0, '验证页不应触发重登');
});
