import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebServer } from './server.ts';
import { createStatusTracker } from './api.ts';
import { openStore, type Store } from '../store/index.ts';

const TZ = 'Asia/Shanghai';

interface Harness {
  baseUrl: string;
  store: Store;
  stop: () => Promise<void>;
  staticDir: string;
}

/** 起真实 HTTP 服务，返回可 fetch 的地址。 */
async function start(options: { password?: string | null; staticDir?: string } = {}): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'qtaskdo-web-'));
  const store = openStore({ dataDir });
  store.migrate();
  store.syncWatchedGroups(['111']);

  // 静态目录：临时造两个文件即可，不依赖仓库里的 public/
  const staticDir = options.staticDir ?? mkdtempSync(join(tmpdir(), 'qtaskdo-static-'));
  if (options.staticDir === undefined) {
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>panel</title>');
    writeFileSync(join(staticDir, 'app.js'), 'console.log("ok")');
  }

  const tracker = createStatusTracker();
  const server = createWebServer({
    port: 0,
    host: '127.0.0.1',
    password: options.password ?? null,
    staticDir,
    api: {
      store,
      timeZone: TZ,
      napcat: null,
      napcatSetup: {
        id: 'napcat',
        label: 'NapCat',
        capabilities: { configure: true, control: true, qrcode: true, webui: true },
        detect: () => ({
          stage: { key: 'not_installed', label: '未检测到', severity: 'muted' },
          installDir: null,
          configDir: null,
          accounts: [],
          hint: '没找到 NapCat',
          targetUrl: 'ws://127.0.0.1:16700',
          webui: null,
        }),
        configure: () => [],
        process: () => ({
          state: 'stopped',
          pid: null,
          startedAt: null,
          exitCode: null,
          loginPhase: { key: 'unknown', label: '未知' },
          logTail: [],
          hasQrcode: false,
          spawnedAuxCount: 0,
        }),
        control: () =>
          Promise.resolve({
            state: 'stopped',
            pid: null,
            startedAt: null,
            exitCode: null,
            loginPhase: { key: 'unknown', label: '未知' },
            logTail: [],
            hasQrcode: false,
            spawnedAuxCount: 0,
          }),
        qrcode: () => null,
      },
      status: () => tracker.snapshot({ aiEnabled: false, pushEnabled: false, timeZone: TZ }),
    },
  });
  const port = await server.start();

  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    store,
    staticDir,
    stop: async () => {
      await server.stop();
      store.close();
      try {
        rmSync(dataDir, { recursive: true, force: true });
      } catch {
        // Windows 上 WAL 句柄可能稍后释放
      }
    },
  };
}

test('GET /api/todos 走真实 HTTP 返回 JSON 列表', async () => {
  const h = await start();
  try {
    const response = await fetch(`${h.baseUrl}/api/todos`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(await response.json(), { todos: [] });
  } finally {
    await h.stop();
  }
});

test('POST 创建 → GET 读回 → PATCH 更新 → DELETE 删除（完整 CRUD）', async () => {
  const h = await start();
  try {
    const created = await fetch(`${h.baseUrl}/api/todos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '写周报', priority: 'high' }),
    });
    assert.equal(created.status, 201);
    const todo = (await created.json()) as { id: number; title: string; priority: string };
    assert.equal(todo.title, '写周报');
    assert.equal(todo.priority, 'high');

    const read = await fetch(`${h.baseUrl}/api/todos/${String(todo.id)}`);
    assert.equal(read.status, 200);

    const patched = await fetch(`${h.baseUrl}/api/todos/${String(todo.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    });
    assert.equal(patched.status, 200);
    assert.equal(((await patched.json()) as { status: string }).status, 'done');

    const removed = await fetch(`${h.baseUrl}/api/todos/${String(todo.id)}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);

    const gone = await fetch(`${h.baseUrl}/api/todos/${String(todo.id)}`);
    assert.equal(gone.status, 404);
  } finally {
    await h.stop();
  }
});

test('面板页面可以加载，子路径回落到 index.html', async () => {
  const h = await start();
  try {
    const root = await fetch(`${h.baseUrl}/`);
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await root.text(), /panel/);

    const js = await fetch(`${h.baseUrl}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);

    // 单页面板刷新子路径不该 404
    const deep = await fetch(`${h.baseUrl}/some/deep/route`);
    assert.equal(deep.status, 200);
    assert.match(await deep.text(), /panel/);
  } finally {
    await h.stop();
  }
});

test('路径穿越被拒绝，读不到静态目录之外的文件', async () => {
  const h = await start();
  try {
    // 用 encoded 的 ../ 尝试穿越
    const response = await fetch(`${h.baseUrl}/..%2f..%2fpackage.json`);
    // 要么 403，要么回落到 index.html；绝不能返回仓库里的 package.json
    const text = await response.text();
    assert.ok(!text.includes('"name": "qtaskdo"'), '不应读到仓库文件');
  } finally {
    await h.stop();
  }
});

test('配置口令后 /api/* 需要 Bearer，静态资源仍可加载', async () => {
  const secret = 'secret123';
  const h = await start({ password: secret });
  try {
    // 静态资源不需要口令，否则浏览器连面板壳都拿不到
    assert.equal((await fetch(`${h.baseUrl}/`)).status, 200);

    // 数据接口需要口令
    const denied = await fetch(`${h.baseUrl}/api/todos`);
    assert.equal(denied.status, 401);

    const wrong = await fetch(`${h.baseUrl}/api/todos`, {
      headers: { authorization: 'Bearer wrong' },
    });
    assert.equal(wrong.status, 401);

    const allowed = await fetch(`${h.baseUrl}/api/todos`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.equal(allowed.status, 200);
  } finally {
    await h.stop();
  }
});

test('非法 JSON 体返回 400 而不是崩掉服务', async () => {
  const h = await start();
  try {
    const bad = await fetch(`${h.baseUrl}/api/todos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'invalid_json' });

    // 服务仍然活着
    assert.equal((await fetch(`${h.baseUrl}/api/todos`)).status, 200);
  } finally {
    await h.stop();
  }
});

test('未知 API 路径返回 404，非 GET 静态请求返回 405', async () => {
  const h = await start();
  try {
    assert.equal((await fetch(`${h.baseUrl}/api/nope`)).status, 404);
    const post = await fetch(`${h.baseUrl}/index.html`, { method: 'POST', body: 'x' });
    assert.equal(post.status, 405);
  } finally {
    await h.stop();
  }
});

test('/api/status 反映运行状态', async () => {
  const h = await start();
  try {
    const response = await fetch(`${h.baseUrl}/api/status`);
    const status = (await response.json()) as {
      connection: string;
      aiEnabled: boolean;
      pushEnabled: boolean;
      now: string;
    };
    assert.equal(status.connection, 'connecting');
    assert.equal(status.aiEnabled, false);
    assert.equal(status.pushEnabled, false);
    assert.match(status.now, /\+08:00$/, '时间应带本时区偏移');
  } finally {
    await h.stop();
  }
});

test('/api/groups 返回已同步的关注群', async () => {
  const h = await start();
  try {
    const response = await fetch(`${h.baseUrl}/api/groups`);
    const data = (await response.json()) as { groups: Array<{ groupId: string }> };
    assert.deepEqual(data.groups.map((g) => g.groupId), ['111']);
  } finally {
    await h.stop();
  }
});

test('静态回落必须用 HTML 的 Content-Type，不能沿用请求路径的扩展名', async () => {
  // 之前 /nope.png 会返回「200 image/png，但 body 是 HTML」，浏览器按图片解码会失败。
  const h = await start();
  try {
    for (const path of ['/nope.png', '/nope.json', '/nope.css']) {
      const response = await fetch(`${h.baseUrl}${path}`);
      assert.equal(response.status, 200, `${path} 应回落`);
      assert.match(
        response.headers.get('content-type') ?? '',
        /text\/html/,
        `${path} 回落时应返回 HTML 类型`,
      );
    }
  } finally {
    await h.stop();
  }
});

test('口令错误时不泄露任何数据，也不透露口令长度', async () => {
  const h = await start({ password: 'correct-horse-battery' });
  try {
    for (const attempt of ['wrong', 'c', 'correct-horse-batter', 'correct-horse-batteryX']) {
      const response = await fetch(`${h.baseUrl}/api/todos`, {
        headers: { authorization: `Bearer ${attempt}` },
      });
      assert.equal(response.status, 401, `${attempt} 应被拒`);
    }
  } finally {
    await h.stop();
  }
});
