import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readAssignments, startServer, waitForOutput } from './e2e-harness.ts';

/**
 * 端到端验证「没有账号也能启动，并在面板里填进去」。
 *
 * 这是用户最直接的抱怨：「我添加账号密码的地方都没有」。真实故障是
 * loadConfig 在缺凭据时 exit(1)，面板根本起不来，所以既没有界面也没有承载
 * 未配置状态的启动流程。
 */
test('没有学习通凭据也能启动，面板里填账号后立刻同步出作业', async () => {
  let fakeBase = '';
  const fake = createServer((request, response) => {
    const url = new URL(request.url ?? '/', fakeBase);

    if (url.pathname === '/fanyalogin') {
      // 登录成功：学习通返回 {status:true} 并下发会话 Cookie
      response.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'UID=777; Path=/',
      });
      response.end(JSON.stringify({ status: true, msg: '' }));
      return;
    }

    if (url.pathname === '/work/stu-work') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<html><body>
        <li onclick="goTask(this);" data="${fakeBase}/mooc-ans/mooc2/work/task?courseId=7&amp;classId=8&amp;workId=42&amp;answerId=0&amp;enc=x">
          <div class="right-content"><p class="overHidden2 fl">面板里填账号后同步到的作业</p><p class="status fl">未交</p></div>
          <span>《数据结构》</span><span class="fr">剩余7天</span>
        </li>
      </body></html>`);
      return;
    }

    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const address = fake.address();
  const fakePort = typeof address === 'object' && address !== null ? address.port : 0;
  fakeBase = `http://127.0.0.1:${String(fakePort)}`;

  // 只给基址，不给任何凭据：这正是「第一次用」的状态。
  const server = await startServer({
    CHAOXING_BASE_URL: fakeBase,
    CHAOXING_LOGIN_BASE_URL: fakeBase,
    CHAOXING_POLL_MS: '60000',
  });

  try {
    await waitForOutput(server, (out) => out.includes('尚未配置学习通账号'), 8000);
    const base = `http://127.0.0.1:${String(server.port)}`;

    // 1. 未配置也能拿到状态与设置视图，面板可渲染配置引导
    const statusBefore = (await (await fetch(`${base}/api/status`)).json()) as {
      credentialSource: string;
      login: { kind: string };
    };
    assert.equal(statusBefore.credentialSource, 'none');
    assert.equal(statusBefore.login.kind, 'unconfigured');

    const settingsBefore = (await (await fetch(`${base}/api/settings`)).json()) as {
      configured: boolean;
      locked: boolean;
      username: string | null;
    };
    assert.equal(settingsBefore.configured, false);
    assert.equal(settingsBefore.locked, false);
    assert.equal(settingsBefore.username, null);

    // 2. 未配置时同步应明确拒绝，而不是报一个看不懂的上游错误
    const syncWithoutCreds = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(syncWithoutCreds.status, 409);

    // 3. 面板里填账号
    const saved = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'student', password: 'secret', fid: null }),
    });
    assert.equal(saved.status, 200);
    const savedBody = (await saved.json()) as {
      ok: boolean;
      settings: { configured: boolean; source: string; usernameMasked: string };
    };
    assert.equal(savedBody.ok, true);
    assert.equal(savedBody.settings.source, 'settings');
    assert.equal(savedBody.settings.configured, true);
    // 响应里绝不能出现明文密码或完整账号
    assert.doesNotMatch(JSON.stringify(savedBody), /secret/);

    // 4. 凭据落到 data/settings.json，权限收紧，内容不含日志痕迹
    const file = join(server.dataDir, 'settings.json');
    assert.ok(existsSync(file), '应写出 settings.json');
    const written = JSON.parse(readFileSync(file, 'utf8')) as {
      chaoxing: { username: string; password: string };
    };
    assert.equal(written.chaoxing.username, 'student');
    assert.equal(written.chaoxing.password, 'secret');

    // 5. 保存后服务端用新凭据同步了一轮，作业进库
    await waitForOutput(server, (out) => out.includes('发现 1 条作业'), 8000);
    const list = (await (await fetch(`${base}/api/assignments?status=pending`)).json()) as {
      assignments: Array<{ title: string }>;
    };
    assert.equal(list.assignments.length, 1);
    assert.match(list.assignments[0]?.title ?? '', /面板里填账号后同步到的作业/);

    // 6. 状态与库都对得上
    const statusAfter = (await (await fetch(`${base}/api/status`)).json()) as {
      credentialSource: string;
      login: { kind: string };
    };
    assert.equal(statusAfter.credentialSource, 'settings');
    assert.equal(statusAfter.login.kind, 'ok');
    assert.equal(readAssignments(server.dataDir).length, 1);

    // 7. 手动同步可用，返回真实计数
    const sync = await fetch(`${base}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(sync.status, 200);
    const summary = (await sync.json()) as { ok: boolean; inserted: number; updated: number };
    assert.equal(summary.ok, true);
    assert.equal(summary.inserted, 0, '第二轮同步不应重复入库');
  } finally {
    await server.stop();
    await new Promise<void>((resolve) => fake.close(() => resolve()));
  }
});

test('.env 里已有账号时面板只读，不允许覆盖', async () => {
  const server = await startServer({
    CHAOXING_USERNAME: 'env-user',
    CHAOXING_PASSWORD: 'env-secret',
    CHAOXING_POLL_MS: '60000',
  });

  try {
    await waitForOutput(server, (out) => out.includes('面板已就绪'), 8000);
    const base = `http://127.0.0.1:${String(server.port)}`;

    const view = (await (await fetch(`${base}/api/settings`)).json()) as {
      source: string;
      locked: boolean;
      usernameMasked: string | null;
    };
    assert.equal(view.source, 'env');
    assert.equal(view.locked, true);
    // 'env-user' 8 位：留首 3 尾 3，中间补足 3 个星号
    assert.equal(view.usernameMasked, 'env***ser');

    const attempt = await fetch(`${base}/api/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'panel-user', password: 'panel-secret' }),
    });
    assert.equal(attempt.status, 400);
    const body = (await attempt.json()) as { error: string; message: string };
    assert.equal(body.error, 'settings_rejected');
    assert.match(body.message, /\.env/);

    // 面板不能覆盖，就不该在磁盘上留下 settings.json
    assert.equal(existsSync(join(server.dataDir, 'settings.json')), false);
  } finally {
    await server.stop();
  }
});
