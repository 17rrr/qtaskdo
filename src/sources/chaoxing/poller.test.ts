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
  assert.equal(result.ok, true);
  assert.equal(result.inserted, 1);
  assert.ok(info.some((line) => line.includes('新增 1')));

  const second = await poller.tick();
  assert.equal(second.inserted, 0);
  assert.equal(second.skipped, 1);
  store.close();
});

test('抓取失败与解析失败都返回 ok:false 并上报错误', async () => {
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
  assert.equal(first.ok, false);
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
  assert.equal(second.ok, false);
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
