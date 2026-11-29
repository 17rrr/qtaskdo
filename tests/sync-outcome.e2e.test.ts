import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createChaoxingRuntime } from '../src/chaoxing-runtime.ts';
import { openStore } from '../src/store/index.ts';
import { createWebServer } from '../src/web/server.ts';
import { createStatusTracker } from '../src/web/status.ts';

test('本地 HTTP 同步闭环：成功的空列表、页面改版与停止后的旧响应明确区分', { timeout: 10_000 }, async (t) => {
  let mode: 'empty' | 'changed' | 'held' = 'empty';
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const upstream = createServer(async (_req, res) => {
    if (mode === 'held') { markStarted(); await held; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(mode === 'changed' ? '<html>unrecognized fixture</html>' : '<html><body>暂无作业</body></html>');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const address = upstream.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const store = openStore({ dataDir: ':memory:' });
  store.migrate();
  const tracker = createStatusTracker();
  const runtime = createChaoxingRuntime({
    connection: { baseUrl, loginBaseUrl: baseUrl, pollMs: 60_000 }, store, timeZone: 'UTC',
    statusTracker: tracker, logger: { info() {}, error() {} },
    auth: { kind: 'cookie', cookie: 'UID=fixture' }, source: 'settings',
  });
  const web = createWebServer({
    port: 0, host: '127.0.0.1', password: null, staticDir: import.meta.dirname,
    api: { store, timeZone: 'UTC', status: () => tracker.snapshot({ timeZone: 'UTC' }), sync: () => runtime.syncNow() },
  });
  t.after(async () => {
    release(); runtime.stopPolling(); await web.stop();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    store.close();
  });
  const port = await web.start();
  const sync = () => fetch('http://127.0.0.1:' + port + '/api/sync', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(4000),
  });

  const empty = await sync();
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { ok: true, status: 'success', inserted: 0, updated: 0, skipped: 0, ignored: 0 });
  mode = 'changed';
  const bad = await sync();
  assert.equal(bad.status, 502);
  const failure = await bad.json();
  assert.ok(failure && typeof failure === 'object' && 'status' in failure && 'reason' in failure);
  assert.equal(failure.status, 'failed');
  assert.equal(failure.reason, 'parse');
  assert.ok(!('inserted' in failure));

  mode = 'held';
  const pending = sync();
  await started;
  runtime.stopPolling();
  release();
  const stopped = await pending;
  assert.equal(stopped.status, 409);
  const cancellation = await stopped.json();
  assert.ok(cancellation && typeof cancellation === 'object' && 'status' in cancellation && 'error' in cancellation);
  assert.equal(cancellation.status, 'cancelled');
  assert.equal(cancellation.error, 'sync_cancelled');
  assert.ok(!('inserted' in cancellation));
  assert.deepEqual(store.listAssignments(), []);
});
