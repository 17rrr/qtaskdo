import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebServer } from './server.ts';
import { createStatusTracker, type ApiDeps } from './api.ts';
import { openStore, type Store } from '../store/index.ts';

const TZ = 'Asia/Shanghai';

interface Harness {
  baseUrl: string;
  store: Store;
  stop: () => Promise<void>;
  staticDir: string;
}

/** 起真实 HTTP 服务，返回可 fetch 的地址。 */
async function start(
  options: {
    password?: string | null;
    staticDir?: string;
    api?: Partial<ApiDeps>;
  } = {},
): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'qtaskdo-web-'));
  const store = openStore({ dataDir });
  store.migrate();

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
      status: () => tracker.snapshot({ timeZone: TZ }),
      ...options.api,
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

function insertAssignment(store: Store) {
  return store.insertAssignment({
    title: '写实验报告',
    detail: null,
    dueAt: '2026-11-09T09:00:00+08:00',
    priority: 'high',
    needsReview: false,
    externalId: 'work-1',
    courseId: 'course-1',
    courseName: '数据结构',
    summary: '未交',
    url: 'https://mooc1.chaoxing.com/work?workId=1',
  });
}

test('GET /api/assignments 走真实 HTTP 返回 JSON 列表', async () => {
  const h = await start();
  try {
    const response = await fetch(`${h.baseUrl}/api/assignments`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(await response.json(), { assignments: [] });
  } finally {
    await h.stop();
  }
});

test('GET 读回 → PATCH 更新 → DELETE 删除（完整 CRUD）', async () => {
  const h = await start();
  try {
    const assignment = insertAssignment(h.store);

    const read = await fetch(`${h.baseUrl}/api/assignments/${String(assignment.id)}`);
    assert.equal(read.status, 200);
    assert.equal(((await read.json()) as { title: string }).title, '写实验报告');

    const patched = await fetch(`${h.baseUrl}/api/assignments/${String(assignment.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    });
    assert.equal(patched.status, 200);
    assert.equal(((await patched.json()) as { status: string }).status, 'done');

    const removed = await fetch(`${h.baseUrl}/api/assignments/${String(assignment.id)}`, {
      method: 'DELETE',
    });
    assert.equal(removed.status, 200);

    const gone = await fetch(`${h.baseUrl}/api/assignments/${String(assignment.id)}`);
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
  const secret = 'test-password';
  const h = await start({ password: secret });
  try {
    // 静态资源不需要口令，否则浏览器连面板壳都拿不到
    assert.equal((await fetch(`${h.baseUrl}/`)).status, 200);

    // 数据接口需要口令
    const denied = await fetch(`${h.baseUrl}/api/assignments`);
    assert.equal(denied.status, 401);

    const wrong = await fetch(`${h.baseUrl}/api/assignments`, {
      headers: { authorization: 'Bearer wrong' },
    });
    assert.equal(wrong.status, 401);

    const allowed = await fetch(`${h.baseUrl}/api/assignments`, {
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
    const assignment = insertAssignment(h.store);
    const bad = await fetch(`${h.baseUrl}/api/assignments/${String(assignment.id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'invalid_json' });

    // 服务仍然活着
    assert.equal((await fetch(`${h.baseUrl}/api/assignments`)).status, 200);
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
      credentialSource: string;
      login: { kind: string };
      now: string;
    };
    assert.equal(status.credentialSource, 'none');
    assert.equal(status.login.kind, 'unknown');
    assert.match(status.now, /\+08:00$/, '时间应带本时区偏移');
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
      const response = await fetch(`${h.baseUrl}/api/assignments`, {
        headers: { authorization: `Bearer ${attempt}` },
      });
      assert.equal(response.status, 401, `${attempt} 应被拒`);
    }
  } finally {
    await h.stop();
  }
});

test('正式提交必须同时满足 body confirm 与服务端 UI 标记', async () => {
  const h = await start({
    api: {
      assignmentsSubmit: {
        async submit(_assignment, answers) {
          return {
            ok: true,
            submitted: answers.length,
            failed: [],
            rejected: [],
            warnings: [],
            message: '已正式提交',
          };
        },
      },
    },
  });
  try {
    const assignment = insertAssignment(h.store);
    const url = `${h.baseUrl}/api/assignments/${String(assignment.id)}/submit`;
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, answers: [{ questionId: 'q1', answer: 'A' }] }),
    };

    const withoutUi = await fetch(url, init);
    assert.equal(withoutUi.status, 403);
    assert.deepEqual(await withoutUi.json(), {
      error: 'ui_confirmation_required',
      message: '正式提交只能由界面确认请求发起',
    });

    const withUi = await fetch(url, {
      ...init,
      headers: { ...init.headers, 'x-qtaskdo-ui': '1' },
    });
    assert.equal(withUi.status, 200);
    assert.equal(((await withUi.json()) as { ok: boolean }).ok, true);
  } finally {
    await h.stop();
  }
});
