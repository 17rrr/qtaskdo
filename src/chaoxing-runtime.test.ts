import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createChaoxingRuntime } from './chaoxing-runtime.ts';
import { createStatusTracker } from './web/api.ts';
import { openStore } from './store/index.ts';

function setupRuntime(t: TestContext) {
  const store = openStore({ dataDir: ':memory:' });
  store.migrate();
  const runtime = createChaoxingRuntime({
    connection: {
      pollMs: 60 * 60 * 1000,
      baseUrl: 'https://example.test',
      loginBaseUrl: 'https://login.example.test',
    },
    auth: { kind: 'cookie', cookie: 'session=initial' },
    source: 'settings',
    store,
    timeZone: 'Asia/Shanghai',
    statusTracker: createStatusTracker(),
    logger: { info() {}, error() {} },
  });
  t.after(() => { runtime.stopPolling(); store.close(); });
  return { store, runtime };
}

test('并发运行时操作串行执行，不会同时启动两轮学习通请求', async (t) => {
  let active = 0;
  let maxActive = 0;
  let calls = 0;

  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    active -= 1;
    return new Response('<html></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });
  });

  const { runtime } = setupRuntime(t);

  await Promise.all([
    runtime.reconfigure({ kind: 'cookie', cookie: 'session=one' }, 'settings'),
    runtime.syncNow(),
    runtime.reconfigure({ kind: 'cookie', cookie: 'session=two' }, 'settings'),
  ]);
  assert.equal(calls, 3, '两次 reconfigure 与一次手动同步各应完成一次请求');
  assert.equal(maxActive, 1, '替换运行时期间不应并发发出学习通请求');
});

test('重新登录或更换凭据后，同一道作业仍与上一会话未结束的草稿写入互斥', { timeout: 5000 }, async (t) => {
  let draftStarted!: () => void;
  const started = new Promise<void>((resolve) => { draftStarted = resolve; });
  let finishDraft!: () => void;
  const paused = new Promise<void>((resolve) => { finishDraft = resolve; });
  const baseUrl = 'https://example.test';
  const entryUrl = baseUrl + '/assignment?workId=42';
  let entryRequests = 0;
  const unexpected: string[] = [];
  // 所有服务都是真实实现，只截住上游 HTTP；即便锁失效也不允许请求发到学习通。
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === entryUrl) {
      entryRequests++;
      draftStarted();
      await paused;
      return new Response(null, { status: 404 });
    }
    if (url.startsWith(baseUrl + '/work/stu-work?')) return new Response('<html></html>');
    unexpected.push(url);
    return new Response(null, { status: 404 });
  });

  const { store, runtime } = setupRuntime(t);
  const assignment = store.insertAssignment({
    title: '作业', detail: null, dueAt: null, priority: null, needsReview: false,
    externalId: '42', courseId: '7', courseName: null, summary: null, url: entryUrl,
  });
  const answers = [{ questionId: 'q1', index: 1, answer: 'A' }];
  const original = runtime.draftSubmitter();
  assert.ok(original);
  const first = original.save(assignment, answers);
  try {
    await started;
    for (const replace of [
      () => runtime.relogin(),
      () => runtime.reconfigure({ kind: 'cookie', cookie: 'session=replacement' }, 'settings'),
    ]) {
      await replace();
      const submit = runtime.assignmentSubmitter();
      assert.ok(submit);
      const result = await submit.submit(assignment, answers);
      assert.ok(!result.ok);
      assert.equal(result.code, 'busy');
    }
  } finally {
    finishDraft();
    await first;
  }
  const current = runtime.draftSubmitter();
  assert.ok(current);
  const retried = await current.save(assignment, answers);
  assert.ok(!retried.ok);
  assert.equal(retried.code, 'upstream');
  assert.equal(entryRequests, 2, '旧写入结束后，新服务可以进入上游');
  assert.deepEqual(unexpected, []);
});

test('已排队的重新登录使用当时的凭据，后来的重配不提前改变对外来源', async (t) => {
  const cookies: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (_input: string | URL | Request, init?: RequestInit) => {
    cookies.push(new Headers(init?.headers).get('cookie'));
    return new Response('<html></html>');
  });
  const { runtime } = setupRuntime(t);

  const first = runtime.relogin();
  const second = runtime.reconfigure({ kind: 'cookie', cookie: 'session=next' }, 'env');
  const queuedSource = runtime.credentialSource();
  await Promise.all([first, second]);

  assert.deepEqual(cookies, ['session=initial', 'session=next']);
  assert.equal(queuedSource, 'settings');
  assert.equal(runtime.credentialSource(), 'env');
});
