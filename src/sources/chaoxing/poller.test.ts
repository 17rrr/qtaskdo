import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, type Store } from '../../store/index.ts';
import { createChaoxingPoller } from './poller.ts';
import type { ChaoxingClient, ChaoxingFetchResult } from './client.ts';

const NOW = new Date('2026-11-08T12:00:00+08:00');

const HTML = `<ul>
  <li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=1&courseId=2&clazzId=3">
    <div role="option">
      <p>实验一</p>
      <span class="status">未交</span>
      <span>《数据结构》</span>
      <span class="fr">剩余2天</span>
    </div>
  </li>
</ul>`;

function freshStore(): Store {
  const store = openStore({ dataDir: ':memory:' });
  store.migrate();
  return store;
}

function okClient(html = HTML): ChaoxingClient {
  return {
    fetchHomeworkHtml: async (): Promise<ChaoxingFetchResult> => ({
      ok: true,
      html,
      url: 'https://mooc1.chaoxing.com/work/stu-work?ut=s',
    }),
  };
}

test('tick 拉取、解析并入库', async () => {
  const store = freshStore();
  const info: string[] = [];
  const poller = createChaoxingPoller({
    client: okClient(),
    store,
    timeZone: 'Asia/Shanghai',
    baseUrl: 'https://mooc1.chaoxing.com',
    intervalMs: 60_000,
    now: () => NOW,
    onInfo: (message) => info.push(message),
  });

  const result = await poller.tick();
  assert.equal(result.status, 'success');
  assert.equal(result.inserted, 1);
  assert.ok(info.some((line) => line.includes('新增 1')));

  const second = await poller.tick();
  assert.equal(second.status, 'success');
  assert.equal(second.inserted, 0);
  assert.equal(second.skipped, 1);
  store.close();
});

test('抓取失败与解析失败各自保留失败原因并上报错误', async () => {
  const store = freshStore();
  const errors: string[] = [];

  const fetchFailed = createChaoxingPoller({
    client: {
      fetchHomeworkHtml: async () => ({
        ok: false,
        error: { kind: 'auth', message: 'Cookie 已失效' },
      }),
    },
    store,
    timeZone: 'Asia/Shanghai',
    baseUrl: 'https://mooc1.chaoxing.com',
    intervalMs: 60_000,
    onError: (message) => errors.push(message),
  });
  const first = await fetchFailed.tick();
  assert.deepEqual(first, { status: 'failed', reason: 'auth' });
  assert.ok(errors.some((line) => line.includes('Cookie 已失效')));

  const parseFailed = createChaoxingPoller({
    client: okClient('<html><body>结构变了</body></html>'),
    store,
    timeZone: 'Asia/Shanghai',
    baseUrl: 'https://mooc1.chaoxing.com',
    intervalMs: 60_000,
    onError: (message) => errors.push(message),
  });
  const second = await parseFailed.tick();
  assert.deepEqual(second, { status: 'failed', reason: 'parse' });
  assert.ok(errors.some((line) => line.includes('解析失败')));
  store.close();
});

test('并发 tick 复用同一个 promise，只发一次请求', async () => {
  const store = freshStore();
  let calls = 0;
  let resolveFetch: (value: ChaoxingFetchResult) => void = () => undefined;
  const client: ChaoxingClient = {
    fetchHomeworkHtml: () => {
      calls += 1;
      return new Promise<ChaoxingFetchResult>((resolve) => {
        resolveFetch = resolve;
      });
    },
  };
  const poller = createChaoxingPoller({
    client,
    store,
    timeZone: 'Asia/Shanghai',
    baseUrl: 'https://mooc1.chaoxing.com',
    intervalMs: 60_000,
    now: () => NOW,
  });

  const first = poller.tick();
  const second = poller.tick();
  assert.equal(first, second, '并发调用应返回同一个 promise');
  assert.equal(calls, 1);

  resolveFetch({ ok: true, html: HTML, url: 'https://mooc1.chaoxing.com/work/stu-work?ut=s' });
  await first;
  assert.equal(calls, 1);
  store.close();
});

function holdFirstFetch(response: ChaoxingClient['fetchHomeworkHtml']) {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const client: ChaoxingClient = {
    async fetchHomeworkHtml() {
      if (++calls === 1) await wait;
      return response();
    },
  };
  return { client, release, calls: () => calls };
}

const lateResponses: Array<[string, () => Promise<ChaoxingFetchResult>]> = [
  ['成功', () => okClient().fetchHomeworkHtml()],
  ['登录失败', async () => ({ ok: false, error: { kind: 'auth', message: '旧会话失效' } })],
  ['请求抛错', async () => { throw new Error('旧请求中断'); }],
];

for (const [name, response] of lateResponses) {
  test(`stop 后丢弃旧轮的${name}结果，不入库也不上报`, async (t) => {
    const store = freshStore();
    t.after(() => store.close());
    const held = holdFirstFetch(response);
    const events: string[] = [];
    const poller = createChaoxingPoller({
      client: held.client,
      store,
      timeZone: 'Asia/Shanghai',
      baseUrl: 'https://mooc1.chaoxing.com',
      intervalMs: 60_000,
      now: () => NOW,
      onInfo: () => events.push('info'),
      onError: () => events.push('error'),
      onLoginError: () => events.push('login'),
      onSynced: () => events.push('synced'),
    });

    poller.start();
    const pending = poller.tick();
    poller.stop();
    held.release();
    assert.deepEqual(await pending, { status: 'cancelled' });
    assert.deepEqual(events, []);
    assert.equal(store.listAssignments().length, 0);
  });
}

test('重启不复用旧结果，反复停启后只有最新一轮会实际抓取', async (t) => {
  const store = freshStore();
  t.after(() => store.close());
  const held = holdFirstFetch(okClient().fetchHomeworkHtml);
  const synced: number[] = [];
  const poller = createChaoxingPoller({
    client: held.client,
    store,
    timeZone: 'Asia/Shanghai',
    baseUrl: 'https://mooc1.chaoxing.com',
    intervalMs: 60_000,
    now: () => NOW,
    onSynced: (result) => synced.push(result.inserted),
  });

  poller.start();
  const old = poller.tick();
  poller.stop();
  poller.start();
  const superseded = poller.tick();
  poller.stop();
  const manual = poller.tick();
  assert.equal(poller.tick(), manual, '同一轮手动同步仍复用 promise');
  assert.notEqual(manual, old);
  assert.equal(held.calls(), 1, '同一客户端串行取数，不与旧轮叠发');

  held.release();
  const results = await Promise.all([old, superseded, manual]);
  assert.deepEqual(results.map((result) => result.status), ['cancelled', 'cancelled', 'success']);
  assert.equal(held.calls(), 2);
  assert.deepEqual(synced, [1]);
  assert.equal(store.listAssignments().length, 1);
});
