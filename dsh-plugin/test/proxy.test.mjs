/**
 * qtaskdo DSH Host 插件 UI 代理回归测试。
 *
 * 真实故障：DSH 重启后 qtaskdo sidecar 不在跑，作业面板加载得到
 * 502 {"message":"fetch failed"}。代理必须先确保 sidecar 可用；即使失败，
 * 也要把「qtaskdo 不在运行」这种可操作的信息交给 UI，而不是裸露底层错误。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer as createNetServer } from 'node:net';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { installTestHost } from './installed-host.mjs';

// 崩溃测试只通知自己在临时数据目录中创建的假进程，不枚举端口或杀系统进程。
const FAKE_CRASH_SUPPORT = `
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
const marker = join(process.env.DATA_DIR, 'crash-fake-sidecar');
setInterval(() => {
  if (existsSync(marker)) {
    unlinkSync(marker);
    process.exit(23);
  }
}, 25).unref();
`;

const FAKE_QTASKDO_MAIN = `
${FAKE_CRASH_SUPPORT}
import { createServer } from 'node:http';

const port = Number(process.env.FAKE_QTASKDO_PORT);
const server = createServer((request, response) => {
  if (request.url === '/api/status') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  if (request.url && request.url.startsWith('/api/assignments')) {
    if (request.url.endsWith('/submit') && request.headers['x-qtaskdo-ui'] !== '1') {
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'ui_confirmation_required' }));
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ assignments: [{ id: 1, title: 'fake assignment' }] }));
    return;
  }
  response.writeHead(404, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write('fake qtaskdo ready\\n');
});
`;

const fixture = await installTestHost(FAKE_QTASKDO_MAIN);
after(fixture.dispose);
const { apply, isAllowedProxyRequest } = fixture.host;

function createPluginContext() {
  const routes = [];
  const tools = [];
  const disposers = [];
  const ctx = {
    tools: {
      register(definition) {
        tools.push(definition);
        return () => {};
      },
    },
    webServer: {
      register(route) {
        routes.push(route);
        return () => {};
      },
    },
    effect(callback) {
      const dispose = callback();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
  };
  return {
    ctx,
    routes,
    tools,
    dispose() {
      for (const dispose of disposers.splice(0).reverse()) {
        try { dispose(); } catch {}
      }
    },
  };
}

async function freePort() {
  const server = createNetServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  server.close();
  await once(server, 'close');
  return port;
}

/**
 * 删掉测试目录，容忍 Windows 上的「进程刚退出、句柄还没释放」。
 *
 * sidecar 的 cwd 现在就是数据目录，`dispose()` 之后子进程不一定立刻退出，
 * 目录会短暂被占用：既可能报 EBUSY/EPERM，也可能因为还有文件没删完报 ENOTEMPTY。
 * 这些都是「稍等就好」，不是测试失败。
 */
async function removeDirWhenReleased(dir) {
  const retryable = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!retryable.has(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  await rm(dir, { recursive: true, force: true });
}

async function crashFakeSidecar(dataDir, port) {
  await writeFile(join(dataDir, 'crash-fake-sidecar'), '');
  await waitPortFree(port);
}

/** 等到端口真的没人监听，避免下一次探测命中还没死透的旧进程。 */
async function waitPortFree(port) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const free = await new Promise((resolve) => {
      const probe = createNetServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, '127.0.0.1', () => {
        probe.close(() => resolve(true));
      });
    });
    if (free) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail('假 sidecar 未按约定退出并释放测试端口');
}

async function invoke(route, method, path, options = {}) {
  const chunks = options.body === undefined ? [] : [Buffer.from(options.body)];
  const request = Readable.from(chunks);
  request.url = path;
  request.method = method;
  request.headers = { accept: 'application/json', ...(options.headers || {}) };
  let status = 0;
  let body = '';
  const response = {
    writeHead(code) { status = code; },
    end(chunk) { body = chunk ? Buffer.from(chunk).toString() : ''; },
  };
  await route.handler(request, response);
  return { status, body };
}

test('UI 代理在 autoStart=true 时会拉起 qtaskdo sidecar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-plugin-'));
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'main.ts'), FAKE_QTASKDO_MAIN);
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      runtimeDir: dir,
      dataDir: join(dir, 'data'),
      autoStart: true,
      requestTimeoutMs: 10000,
    });

    const result = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/assignments?status=pending&limit=50');
    assert.equal(result.status, 200);
    assert.match(result.body, /fake assignment/);
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});

test('UI 代理按风险分级放行作业写接口', () => {
  // 只读：不需要界面标记
  assert.equal(isAllowedProxyRequest('GET', '/status', {}), true);
  assert.equal(isAllowedProxyRequest('GET', '/assignments', {}), true);
  assert.equal(isAllowedProxyRequest('GET', '/assignments/1', {}), true);
  assert.equal(isAllowedProxyRequest('GET', '/assignments/1/questions', {}), true);
  assert.equal(isAllowedProxyRequest('GET', '/settings', {}), true);

  // 保存草稿：写学习通，但不需要界面标记（agent 工具也走这条）
  assert.equal(isAllowedProxyRequest('POST', '/assignments/1/draft', {}), true);

  // 界面动作：必须带 x-qtaskdo-ui，防止跨站表单伪造
  assert.equal(isAllowedProxyRequest('POST', '/sync', {}), false);
  assert.equal(isAllowedProxyRequest('POST', '/sync', { 'x-qtaskdo-ui': '1' }), true);
  assert.equal(isAllowedProxyRequest('POST', '/assignments/batch', {}), false);
  assert.equal(isAllowedProxyRequest('POST', '/assignments/batch', { 'x-qtaskdo-ui': '1' }), true);
  assert.equal(isAllowedProxyRequest('PATCH', '/assignments/1', {}), false);
  assert.equal(isAllowedProxyRequest('PATCH', '/assignments/1', { 'x-qtaskdo-ui': '1' }), true);
  assert.equal(isAllowedProxyRequest('DELETE', '/assignments/1', {}), false);
  assert.equal(isAllowedProxyRequest('DELETE', '/assignments/1', { 'x-qtaskdo-ui': '1' }), true);
  assert.equal(isAllowedProxyRequest('PUT', '/settings', {}), false);
  assert.equal(isAllowedProxyRequest('PUT', '/settings', { 'x-qtaskdo-ui': '1' }), true);

  // 正式提交：仍然必须界面标记
  assert.equal(isAllowedProxyRequest('POST', '/assignments/1/submit', {}), false);
  assert.equal(isAllowedProxyRequest('POST', '/assignments/1/submit', { 'x-qtaskdo-ui': '1' }), true);

  // 已删除的 AI 路由不再放行
  assert.equal(isAllowedProxyRequest('POST', '/assignments/1/answers', { 'x-qtaskdo-ui': '1' }), false);

  // 越权路径一律拒绝
  assert.equal(isAllowedProxyRequest('GET', '/../etc/passwd', {}), false);
  assert.equal(isAllowedProxyRequest('DELETE', '/assignments', { 'x-qtaskdo-ui': '1' }), false);
  assert.equal(isAllowedProxyRequest('POST', '/assignments/1/questions', { 'x-qtaskdo-ui': '1' }), false);
});

test('UI 代理用 GET 转发草稿预览，只放行精确的作业路径', async (t) => {
  const upstream = [];
  const draft = { ok: true, questions: [{ questionId: 'q1', index: 1, stem: '填写两空', options: [], answers: ['', '乙'] }] };
  const server = createHttpServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/status') { res.end(JSON.stringify({ ok: true })); return; }
    upstream.push([req.method, req.url]);
    res.end(JSON.stringify(draft));
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  const plugin = createPluginContext();
  t.after(async () => {
    plugin.dispose();
    await new Promise((done) => server.close(done));
  });
  apply(plugin.ctx, { baseUrl: 'http://127.0.0.1:' + server.address().port, autoStart: false });
  const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/api');
  const result = await invoke(route, 'GET', route.path + '/assignments/42/draft');
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), draft);
  for (const [method, path] of [
    ['GET', '/assignments/abc/draft'], ['GET', '/assignments/42/draft/'], ['GET', '/assignments/42/draft/history'],
    ['GET', '/assignments/42/submit'], ['PATCH', '/assignments/42/draft'],
  ]) {
    const denied = await invoke(route, method, route.path + path, { headers: { 'x-qtaskdo-ui': '1' } });
    assert.equal(denied.status, 403, method + ' ' + path);
  }
  assert.deepEqual(upstream, [['GET', '/api/assignments/42/draft']]);
});

test('UI 代理拒绝没有界面确认标记的正式提交', async () => {
  const port = await freePort();
  const plugin = createPluginContext();
  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      autoStart: false,
      requestTimeoutMs: 2000,
    });

    const result = await invoke(plugin.routes[0], 'POST', '/qtaskdo-plugin/api/assignments/1/submit', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, answers: [{ questionId: 'q1', index: 1, answer: 'A' }] }),
    });
    assert.equal(result.status, 403);
    assert.match(result.body, /qtaskdo-proxy-forbidden/);
  } finally {
    plugin.dispose();
  }
});

test('UI 代理允许带界面确认标记的正式提交', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-plugin-submit-'));
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'main.ts'), FAKE_QTASKDO_MAIN);
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      runtimeDir: dir,
      dataDir: join(dir, 'data'),
      autoStart: true,
      requestTimeoutMs: 10000,
    });

    const result = await invoke(plugin.routes[0], 'POST', '/qtaskdo-plugin/api/assignments/1/submit', {
      headers: {
        'content-type': 'application/json',
        'x-qtaskdo-ui': '1',
      },
      body: JSON.stringify({ confirm: true, answers: [{ questionId: 'q1', index: 1, answer: 'A' }] }),
    });
    assert.equal(result.status, 200);
    assert.match(result.body, /assignments/);
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});

test('UI 代理在 qtaskdo 不在跑时返回可操作的错误信息', async () => {
  const port = await freePort();
  const plugin = createPluginContext();
  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      autoStart: false,
      requestTimeoutMs: 2000,
    });

    const result = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/assignments?status=pending&limit=50');
    assert.equal(result.status, 502);
    const payload = JSON.parse(result.body);
    assert.match(payload.error.message, /qtaskdo 不在运行/);
    assert.doesNotMatch(payload.error.message, /^fetch failed$/);
  } finally {
    plugin.dispose();
  }
});

// ── sidecar 生命周期 ───────────────────────────────────────

/** 一个会写日志、并且能被外部杀掉的假 sidecar。 */
const FAKE_QTASKDO_LOGGING = `
${FAKE_CRASH_SUPPORT}
import { createServer } from 'node:http';

const port = Number(process.env.FAKE_QTASKDO_PORT);
process.stdout.write('fake qtaskdo booting\\n');
const server = createServer((request, response) => {
  if (request.url === '/api/status') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  response.writeHead(404, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: 'not found' }));
});
server.listen(port, '127.0.0.1', () => {
  process.stdout.write('fake qtaskdo ready on ' + port + '\\n');
});
`;

test('sidecar 的 stdout 落到 data/sidecar.log，面板排障能读到', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-log-'));
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'main.ts'), FAKE_QTASKDO_LOGGING);
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      runtimeDir: dir,
      dataDir: join(dir, 'data'),
      autoStart: true,
      requestTimeoutMs: 10000,
    });

    const result = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/status');
    assert.equal(result.status, 200);

    // 日志是异步写的：等一小会儿再断言，避免 flaky
    const logFile = join(dir, 'data', 'sidecar.log');
    const deadline = Date.now() + 4000;
    let text = '';
    while (Date.now() < deadline) {
      try {
        text = readFileSync(logFile, 'utf8');
        if (text.includes('ready')) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(text, /启动 sidecar/, '应记录启动动作');
    assert.match(text, /out fake qtaskdo ready/, 'sidecar stdout 应落盘');
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});

test('sidecar 被外部杀掉后，下一次请求会自动把它拉起来', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-restart-'));
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'main.ts'), FAKE_QTASKDO_LOGGING);
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      runtimeDir: dir,
      dataDir: join(dir, 'data'),
      autoStart: true,
      requestTimeoutMs: 10000,
    });

    const first = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/status');
    assert.equal(first.status, 200);

    await crashFakeSidecar(join(dir, 'data'), port);

    // 下一次请求应该自愈
    const second = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/status');
    assert.equal(second.status, 200, '杀掉后应自动重启并成功响应');
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});

// ── Config schema ──────────────────────────────────────────

test('Config 声明了设置页需要的字段与默认值', async () => {
  const mod = fixture.host;
  assert.ok(mod.Config, '应导出 Config（否则 DSH 设置页没有表单）');
  const defaults = mod.Config({});
  assert.equal(defaults.baseUrl, 'http://127.0.0.1:8787');
  assert.equal(defaults.autoStart, true);
  assert.equal(defaults.requestTimeoutMs, 120000);
  assert.equal(Object.hasOwn(defaults, 'httpPassword'), false, '设置页不应再声明普通密码');
  assert.equal(defaults.httpCredentialRef, '');
  assert.equal(mod.Config({ httpPassword: 'legacy-fixture' }).httpPassword, 'legacy-fixture', '旧配置仍可传给迁移器');
  // 面板/工具要能直接拿到规范化后的配置，缺字段不应抛错
  assert.equal(typeof defaults.qtaskdoDir, 'string');
});

test('Config 拒绝非法的 requestTimeoutMs', async () => {
  const mod = fixture.host;
  assert.throws(() => mod.Config({ requestTimeoutMs: 0 }));
  assert.throws(() => mod.Config({ requestTimeoutMs: -5 }));
  assert.equal(mod.Config({ requestTimeoutMs: 5000 }).requestTimeoutMs, 5000);
});

// ── 「交给 agent 作答」 ──────────────────────────────────────

/** 提供真实 Host 链路需要的规则快照和只读取题。 */
async function startQuestionsStub(questions, draft = { allowed: true }) {
  let reads = 0;
  const httpServer = createHttpServer((request, response) => {
    if (/^\/api\/assignments\/\d+$/.test(request.url || '')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ actions: { draft } }));
      return;
    }
    if (/^\/api\/assignments\/\d+\/questions$/.test(request.url || '')) {
      reads++;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ questions }));
      return;
    }
    if (request.url === '/api/status') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true }));
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return { port: httpServer.address().port, questionsRead: () => reads, close: () => new Promise((resolve) => httpServer.close(() => resolve())) };
}

/**
 * 测试里用的「源码目录」。
 *
 * 这些测试要验证「作业会话不能落在 qtaskdo 源码目录」，需要一个**看起来像
 * 源码目录**的路径，但绝不能写死开发者本机的路径——别人 clone 下来跑测试，
 * 断言里出现别人的盘符既没意义也容易误判。
 */
const FAKE_SOURCE_DIR = join(fixture.root, 'unavailable-source');

const SAMPLE_QUESTIONS = [
  {
    externalId: 'q1',
    index: 1,
    type: 'single_choice',
    typeLabel: '单选题',
    stem: '1+1=?',
    options: [
      { label: 'A', text: '1' },
      { label: 'B', text: '2' },
    ],
  },
  { externalId: 'q2', index: 2, type: 'judge', typeLabel: '判断题', stem: '地球是圆的', options: [] },
];

test('即使界面规则已陈旧，Host 也不为禁止写草稿的作业取题或新建会话', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS, { allowed: false, code: 'not_savable', message: '这份作业不能存草稿' });
  const plugin = createPluginContext();
  let created = 0;
  plugin.ctx.get = (name) => name === 'sessionController' ? {
    async create() { created++; return { sessionId: 'unexpected' }; }, async prompt() {},
  } : undefined;
  try {
    apply(plugin.ctx, { baseUrl: 'http://127.0.0.1:' + stub.port, autoStart: false });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ assignmentId: 42 }),
    });
    assert.equal(result.status, 409);
    assert.equal(JSON.parse(result.body).error.code, 'not_savable');
    assert.equal(stub.questionsRead(), 0);
    assert.equal(created, 0);
  } finally { plugin.dispose(); await stub.close(); }
});

test('「交给 agent 作答」创建会话并投喂题目与作业 ID', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const calls = { created: [], prompts: [] };
  plugin.ctx.get = (name) => {
    if (name !== 'sessionController') return undefined;
    return {
      async create(request) { calls.created.push(request); return { sessionId: 'sess-123' }; },
      async prompt(request) { calls.prompts.push(request); return { accepted: true }; },
    };
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });

    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    assert.ok(route, '应注册 agent 唤醒路由');

    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 42 }),
    });

    assert.equal(result.status, 200);
    const body = JSON.parse(result.body);
    assert.equal(body.ok, true);
    assert.equal(body.sessionId, 'sess-123');

    // 会话必须真的被 prompt 过，否则它在 GUI 里是 blank 不可见的
    assert.equal(calls.prompts.length, 1, '必须发一条 prompt，否则用户看不到会话');
    const prompt = calls.prompts[0];
    assert.equal(prompt.sessionId, 'sess-123');
    assert.equal(prompt.mode, 'queue');
    assert.match(prompt.requestId, /^qtaskdo-42-/);
    const text = prompt.content[0].text;
    assert.match(text, /作业 ID：42/);
    assert.match(text, /1\+1=\?/, '题目要直接塞进 prompt');
    assert.match(text, /B\. 2/, '选项要一起带上');
    assert.match(text, /qtaskdo_save_draft/, '要告诉 agent 怎么存草稿');
    assert.match(text, /不要尝试正式提交/, '提交边界必须写进 prompt');
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('「交给 agent 作答」在缺 sessionController 时给出可操作错误', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  plugin.ctx.get = () => undefined;

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 1 }),
    });
    assert.equal(result.status, 503);
    const body = JSON.parse(result.body);
    assert.equal(body.error.code, 'agent-unavailable');
    assert.match(body.error.message, /取题作答/);
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('「交给 agent 作答」拒绝非法 assignmentId 与非 POST', async () => {
  const plugin = createPluginContext();
  plugin.ctx.get = () => ({ async create() { return { sessionId: 'x' }; }, async prompt() { return { accepted: true }; } });
  apply(plugin.ctx, { autoStart: false, requestTimeoutMs: 1000 });
  const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');

  for (const bad of [0, -1, 1.5, 'abc', null]) {
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: bad }),
    });
    assert.equal(result.status, 400, 'assignmentId=' + String(bad) + ' 应被拒绝');
  }

  const get = await invoke(route, 'GET', '/qtaskdo-plugin/agent');
  assert.equal(get.status, 405);
  plugin.dispose();
});

test('「交给 agent 作答」优先按工作区归组，拿不到才退回 cwd', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];

  // 有 workspaceRegistry 且能解析：应传 workspaceId 而不是 cwd
  plugin.ctx.get = (name) => {
    if (name === 'workspaceRegistry') {
      return { async resolveByPath(path) { return path.includes('homework') ? { id: 'ws-1' } : undefined; } };
    }
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-ws' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 7 }),
    });
    assert.equal(result.status, 200);
    assert.deepEqual(created, [{ workspaceId: 'ws-1' }], '应传 workspaceId 让会话落进正确分组');
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('作业目录没注册过工作区时会主动 create，而不是掉进 Ungrouped', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];
  const createCalls = [];

  // 复刻真实 registry：resolveByPath 只查不建，作业目录是新目录所以永远查不到。
  plugin.ctx.get = (name) => {
    if (name === 'workspaceRegistry') {
      return {
        async resolveByPath() { return undefined; },
        async create(path, title) {
          createCalls.push({ path, title });
          return { id: 'ws-created' };
        },
      };
    }
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-new' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 12 }),
    });
    assert.equal(result.status, 200, result.body);
    assert.ok(createCalls.length >= 1, '必须调用 create 注册作业目录');
    for (const call of createCalls) {
      assert.match(call.path.replace(/\\/g, '/'), /\/homework$/, '注册的应是作业目录: ' + call.path);
      assert.equal(call.title, '作业');
    }
    assert.deepEqual(created, [{ workspaceId: 'ws-created' }], '创建出的工作区 id 应传给会话');
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('registry.create 抛错时退回 resolveByPath，不阻断交活', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];

  plugin.ctx.get = (name) => {
    if (name === 'workspaceRegistry') {
      return {
        async create() { throw new Error('EPERM: realpath failed'); },
        async resolveByPath() { return { id: 'ws-fallback' }; },
      };
    }
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-fb' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 13 }),
    });
    assert.equal(result.status, 200, result.body);
    assert.deepEqual(created, [{ workspaceId: 'ws-fallback' }]);
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('工作区解析失败时退回 cwd，不阻断交活', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];
  plugin.ctx.get = (name) => {
    if (name === 'workspaceRegistry') {
      return { async resolveByPath() { throw new Error('realpath failed'); } };
    }
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-cwd' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 8 }),
    });
    assert.equal(result.status, 200, '工作区解析失败不该阻断交活');
    // 关键：cwd 必须是作业目录，不能是 qtaskdo 源码目录——
    // 那里有 AGENTS.md 和开发 skill，agent 会把自己当成仓库维护者。
    assert.equal(created.length, 1);
    assert.match(created[0].cwd, /homework$/);
    assert.doesNotMatch(created[0].cwd, /qtaskdo$/);
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('prompt 失败时把已创建的 sessionId 报出来，便于排查', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  plugin.ctx.get = (name) => {
    if (name === 'sessionController') {
      return {
        async create() { return { sessionId: 'sess-orphan' }; },
        async prompt() { throw new Error('session/agent-busy'); },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 9 }),
    });
    assert.equal(result.status, 502);
    const body = JSON.parse(result.body);
    assert.equal(body.error.code, 'agent-prompt-failed');
    assert.equal(body.error.sessionId, 'sess-orphan', '必须报出 sessionId');
    assert.match(body.error.message, /sess-orphan/);
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('prompt 必须带 AbortSignal 参数（否则内部 throwIfAborted 会炸）', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const signals = [];
  plugin.ctx.get = (name) => {
    if (name === 'sessionController') {
      return {
        async create() { return { sessionId: 'sess-sig' }; },
        async prompt(request, signal) {
          signals.push(signal);
          // 复刻真实实现：Host 内部第一件事就是 signal.throwIfAborted()
          if (signal === undefined || signal === null) throw new Error("Cannot read properties of undefined (reading 'throwIfAborted')");
          return { accepted: true };
        },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 11 }),
    });
    assert.equal(result.status, 200, '应成功：' + result.body);
    assert.equal(signals.length, 1);
    assert.ok(signals[0] instanceof AbortSignal, 'prompt 必须收到真实 AbortSignal');
    assert.equal(signals[0].aborted, false);
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('默认不指定 agentPreset，保留全部工具（实验作业要操作电脑）', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];
  plugin.ctx.get = (name) => {
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-full' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 21 }),
    });
    assert.equal(result.status, 200);
    assert.equal('agentPreset' in created[0], false, '默认不传预设，保住全部工具');
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('显式配了 agentPreset 才传给会话', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];
  plugin.ctx.get = (name) => {
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-p' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
      agentPreset: 'minimal',
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 22 }),
    });
    assert.equal(result.status, 200);
    assert.equal(created[0].agentPreset, 'minimal');
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('prompt 明确允许实验作业操作电脑', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const prompts = [];
  plugin.ctx.get = (name) => {
    if (name === 'sessionController') {
      return {
        async create() { return { sessionId: 'sess-lab' }; },
        async prompt(request) { prompts.push(request); return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 23 }),
    });
    const text = prompts[0].content[0].text;
    assert.match(text, /实验作业/, '要明确允许实验作业操作电脑');
    assert.match(text, /操作电脑/, '要写清楚可以真的动手');
    // 但正式提交的边界不能松
    assert.match(text, /不要尝试正式提交/);
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('作业会话的工作目录绝不能是 qtaskdo 源码目录', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];
  // 没有 workspaceRegistry：直接走 cwd 分支，最能暴露问题
  plugin.ctx.get = (name) => {
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-dir' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 31 }),
    });

    const cwd = created[0].cwd;
    // 源码目录里有 AGENTS.md（"Private project repository"）+ 开发 skill，
    // agent 一进去就以为自己是仓库维护者。这是真实发生过的 bug。
    assert.notEqual(cwd, FAKE_SOURCE_DIR, '不能等于 qtaskdoDir 本身: ' + cwd);
    assert.equal(
      cwd.startsWith(FAKE_SOURCE_DIR),
      false,
      '作业目录不能落在源码目录里面: ' + cwd,
    );
    assert.match(cwd.replace(/\\/g, '/'), /\/homework$/, '应落在插件目录的 homework 下: ' + cwd);
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('homeworkDir 可配置，且目录会被真的建出来', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];
  plugin.ctx.get = (name) => {
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-custom' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  const custom = join(tmpdir(), 'qtaskdo-hw-' + String(Date.now()));
  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      homeworkDir: custom,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 32 }),
    });
    assert.equal(result.status, 200, result.body);
    assert.equal(created[0].cwd, custom);
    assert.equal(statSync(custom).isDirectory(), true, '作业目录应被创建');
  } finally {
    plugin.dispose();
    await stub.close();
    await rm(custom, { recursive: true, force: true });
  }
});

test('源码推导只适用于开发仓库；安装包只用包内 runtime', async () => {
  const checkout = await import('../host/paths.js');
  assert.equal(checkout.deriveQtaskdoDir(), resolve(fileURLToPath(new URL('../..', import.meta.url))));
  assert.equal(fixture.paths.deriveQtaskdoDir(), '');
  assert.equal(fixture.paths.embeddedRuntime({}).entry, join(fixture.packageDir, 'runtime', 'src', 'main.js'));
  assert.equal(fixture.paths.homeworkDirOf({}), join(fixture.packageDir, 'homework'));
});

test('工具清单只注册五个公开能力，required 是对象 schema 上的字段数组', () => {
  const plugin = createPluginContext();
  try {
    apply(plugin.ctx, { autoStart: false });
    const names = plugin.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ['qtaskdo_get_questions', 'qtaskdo_list_assignments', 'qtaskdo_save_draft', 'qtaskdo_status', 'qtaskdo_sync']);
    const draft = plugin.tools.find((tool) => tool.name === 'qtaskdo_save_draft');
    assert.deepEqual(draft.parameters.required, ['assignmentId', 'answers']);
    for (const tool of plugin.tools) {
      for (const field of Object.values(tool.parameters.properties)) assert.equal(field.required, undefined);
    }
  } finally {
    plugin.dispose();
  }
});

test('作业目录必须自成一个项目根，否则会读到 qtaskdo 的 AGENTS.md', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];
  plugin.ctx.get = (name) => {
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-root' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  const dir = join(tmpdir(), 'qtaskdo-root-' + String(Date.now()));
  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      homeworkDir: dir,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 41 }),
    });

    // 复刻 DSH 的 findProjectRoot：向上找 .git
    const { existsSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    let root = created[0].cwd;
    for (;;) {
      if (existsSync(join(root, '.git'))) break;
      const parent = resolve(join(root, '..'));
      if (parent === root) break;
      root = parent;
    }
    assert.equal(resolve(root), resolve(dir), '项目根必须停在作业目录，不能跑到 qtaskdo 上');
  } finally {
    plugin.dispose();
    await stub.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('插件包自带 runtime/ 时，sidecar 从包内启动、数据落在包外', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-embed-'));
  const dataDir = join(dir, 'userdata');
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      // 不覆盖 runtimeDir 或 qtaskdoDir，入口来自临时安装的实际 tarball。
      dataDir,
      autoStart: true,
      requestTimeoutMs: 10000,
    });

    const result = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/assignments?status=pending&limit=50');
    assert.equal(result.status, 200, result.body);
    assert.match(result.body, /fake assignment/);

    // 数据目录必须被真的创建，且在 runtime 之外（升级不丢数据）
    assert.equal(existsSync(dataDir), true, '数据目录应被创建');
    assert.equal(dataDir.startsWith(join(dir, 'runtime')), false, '数据不能放进 runtime');
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});

/**
 * 复刻真实 DSH 的 ctx.inject 形态。
 *
 * 真实故障（sidecar.log 里十几条 `ctx.get is not a function`）：DSH 传给回调的
 * 那个 context **没有 `.get`**，只有属性访问；外层 ctx 两者都有。
 * 早先的测试给回调参数伪造了 `.get`，正好把这个 bug 遮住了。
 */
test('插件加载时通过 ctx.inject 等 workspaceRegistry 就绪再注册作业工作区', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-inject-'));
  const created = [];
  const routes = [];
  let injectedDeps = null;

  const registry = {
    async create(path, title) { created.push({ path, title }); return { id: 'ws-injected' }; },
  };

  const ctx = {
    tools: { register() { return () => {}; } },
    webServer: { register(r) { routes.push(r); return () => {}; } },
    effect(cb) { return cb(); },
    get(name) { return name === 'workspaceRegistry' ? registry : undefined; },
    inject(deps, callback) {
      injectedDeps = deps;
      // 关键：回调参数**没有 .get**，与真实 DSH 一致
      callback(Object.create(null));
    },
  };

  try {
    apply(ctx, {
      autoStart: false,
      homeworkDir: join(dir, 'homework'),
    });

    assert.deepEqual(injectedDeps, ['workspaceRegistry'], '必须显式等待 workspaceRegistry');
    // 回调是异步的，等它落定
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(created.length, 1, '插件加载时就应注册作业工作区');
    assert.match(created[0].path.replace(/\\/g, '/'), /\/homework$/);
  } finally {
    await removeDirWhenReleased(dir);
  }
});

test('ctx 只有属性访问、没有 get() 时也能注册作业工作区', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-propaccess-'));
  const created = [];

  const ctx = {
    tools: { register() { return () => {}; } },
    webServer: { register() { return () => {}; } },
    effect(cb) { return cb(); },
    // 完全没有 get：只有服务属性
    workspaceRegistry: {
      async create(path, title) { created.push({ path, title }); return { id: 'ws-prop' }; },
    },
    inject(deps, callback) { callback(Object.create(null)); },
  };

  try {
    apply(ctx, { autoStart: false, homeworkDir: join(dir, 'homework') });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(created.length, 1, '属性访问也应拿到 workspaceRegistry');
    assert.match(created[0].path.replace(/\\/g, '/'), /\/homework$/);
  } finally {
    await removeDirWhenReleased(dir);
  }
});

test('工作区注册失败不会把错误变成未处理的 rejection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-injectfail-'));
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const ctx = {
    tools: { register() { return () => {}; } },
    webServer: { register() { return () => {}; } },
    effect(cb) { return cb(); },
    get() { return undefined; },
    inject(deps, callback) {
      // 回调里抛错，插件必须自己吞掉并记日志
      callback(Object.create(null));
    },
  };

  try {
    apply(ctx, { autoStart: false, homeworkDir: join(dir, 'homework') });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(unhandled, [], '不能留下未处理的 rejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await removeDirWhenReleased(dir);
  }
});

test('作业工作区建不出来时挂到 DSH 默认工作区，而不是掉进 Ungrouped', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];

  plugin.ctx.get = (name) => {
    if (name === 'workspaceRegistry') {
      return {
        // 作业目录完全注册不上
        async create() { throw new Error('EPERM: realpath failed'); },
        async resolveByPath() { return undefined; },
        list() { return [{ id: 'ws-default', isDefault: true }, { id: 'ws-other' }]; },
      };
    }
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-default-ws' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 51 }),
    });
    assert.equal(result.status, 200, result.body);
    assert.deepEqual(created, [{ workspaceId: 'ws-default' }], '应回退到默认工作区');
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('默认工作区也拿不到时才退回 cwd', async () => {
  const stub = await startQuestionsStub(SAMPLE_QUESTIONS);
  const plugin = createPluginContext();
  const created = [];

  plugin.ctx.get = (name) => {
    if (name === 'workspaceRegistry') {
      return {
        async create() { throw new Error('EPERM'); },
        async resolveByPath() { return undefined; },
        list() { return []; },
      };
    }
    if (name === 'sessionController') {
      return {
        async create(request) { created.push(request); return { sessionId: 'sess-cwd-last' }; },
        async prompt() { return { accepted: true }; },
      };
    }
    return undefined;
  };

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(stub.port)}`,
      qtaskdoDir: FAKE_SOURCE_DIR,
      autoStart: false,
      requestTimeoutMs: 10000,
    });
    const route = plugin.routes.find((r) => r.path === '/qtaskdo-plugin/agent');
    const result = await invoke(route, 'POST', '/qtaskdo-plugin/agent', {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ assignmentId: 52 }),
    });
    assert.equal(result.status, 200, result.body);
    assert.equal(created.length, 1);
    assert.match(String(created[0].cwd).replace(/\\/g, '/'), /\/homework$/);
  } finally {
    plugin.dispose();
    await stub.close();
  }
});

test('sidecar 的 cwd 在插件包外，否则 Windows 上会锁住包目录导致升级 EPERM', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-cwd-'));
  await mkdir(join(dir, 'runtime', 'src'), { recursive: true });
  // 这个假服务把 cwd 打出来，测试据此断言
  await writeFile(
    join(dir, 'runtime', 'src', 'main.ts'),
    `
import { createServer } from 'node:http';
const port = Number(process.env.FAKE_QTASKDO_PORT);
const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ cwd: process.cwd() }));
});
server.listen(port, '127.0.0.1');
`,
  );
  const dataDir = join(dir, 'userdata');
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      runtimeDir: join(dir, 'runtime'),
      dataDir,
      autoStart: true,
      requestTimeoutMs: 10000,
    });

    const result = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/status');
    assert.equal(result.status, 200, result.body);
    const { cwd } = JSON.parse(result.body);
    const normalized = String(cwd).replace(/\\/g, '/');
    assert.equal(
      normalized.startsWith(join(dir, 'runtime').replace(/\\/g, '/')),
      false,
      'sidecar 的 cwd 不能落在插件包内（会锁目录，pnpm 升级 EPERM）: ' + cwd,
    );
    assert.equal(normalized, dataDir.replace(/\\/g, '/'), 'cwd 应在数据目录');
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});

test('既没有 runtime/ 也没有 qtaskdoDir 时给出可操作的错误', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-nort-'));
  const plugin = createPluginContext();
  const port = await freePort();

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      runtimeDir: join(dir, 'missing-runtime'),
      dataDir: join(dir, 'data'),
      autoStart: true,
      requestTimeoutMs: 3000,
    });

    const result = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/assignments');
    // 找不到运行时不能静默失败，也不能假装成功
    assert.equal(result.status, 502);
    assert.match(JSON.parse(result.body).error.message, /找不到 qtaskdo 运行时/);
  } finally {
    plugin.dispose();
    await removeDirWhenReleased(dir);
  }
});

test('自包含安装（没有 qtaskdoDir）也能自动重启 sidecar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-selfheal-'));
  await mkdir(join(dir, 'runtime', 'src'), { recursive: true });
  await writeFile(join(dir, 'runtime', 'src', 'main.ts'), FAKE_QTASKDO_MAIN);
  const dataDir = join(dir, 'userdata');
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      // 关键：不给 qtaskdoDir —— 从 npm 装就是这个状态
      runtimeDir: join(dir, 'runtime'),
      dataDir,
      autoStart: true,
      requestTimeoutMs: 10000,
    });

    const first = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/assignments');
    assert.equal(first.status, 200, first.body);

    await crashFakeSidecar(dataDir, port);
    // 直接观察假服务而不走插件代理，才能证明是退避计时器重启，而不是请求触发。
    let restarted = false;
    const until = Date.now() + 7000;
    while (Date.now() < until) {
      const status = await fetch('http://127.0.0.1:' + port + '/api/status', {
        signal: AbortSignal.timeout(400),
      }).catch(() => null);
      if (status?.ok) { await status.body?.cancel(); restarted = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(restarted, '没有新面板请求时也应自动重启');

    const second = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/assignments');
    assert.equal(second.status, 200, '自愈后应恢复：' + second.body);
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});

test('.env 从数据目录读取；旧源码目录的也能兜底', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-env-'));
  await mkdir(join(dir, 'runtime', 'src'), { recursive: true });
  await writeFile(join(dir, 'runtime', 'src', 'main.ts'), FAKE_QTASKDO_MAIN);
  const dataDir = join(dir, 'userdata');
  await mkdir(dataDir, { recursive: true });
  // 放在数据目录（装好后的规范位置）
  await writeFile(join(dataDir, '.env'), 'QTASKDO_MARKER=from-data-dir\n');
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      runtimeDir: join(dir, 'runtime'),
      dataDir,
      autoStart: true,
      requestTimeoutMs: 10000,
    });

    const result = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/assignments');
    assert.equal(result.status, 200, result.body);

    // 日志要写明读了哪个 .env，否则用户猜不到账号为什么没生效
    const log = await readFile(join(dataDir, 'sidecar.log'), 'utf8');
    assert.match(log, /读取 \.env：/, '应记录 .env 来源');
    assert.match(log, /userdata/, '应指向数据目录里的 .env');
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});
test('插件加载时就自动拉起 sidecar，不等第一次调用', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-boot-'));
  await mkdir(join(dir, 'runtime', 'src'), { recursive: true });
  await writeFile(join(dir, 'runtime', 'src', 'main.ts'), FAKE_QTASKDO_MAIN);
  const dataDir = join(dir, 'userdata');
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      runtimeDir: join(dir, 'runtime'),
      dataDir,
      autoStart: true,
      requestTimeoutMs: 10000,
    });

    // 关键：一次请求都不发，只等启动钩子生效。
    // 「装上就能用」要求宿主一起来服务就在，否则面板首屏必然先闪错误。
    let up = false;
    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(`http://127.0.0.1:${String(port)}/api/status`).catch(() => null);
      if (res !== null && res.ok) { up = true; break; }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(up, true, '宿主加载后 sidecar 应自动起来');
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});

test('autoStart=false 时不会自作主张拉起 sidecar', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-noauto-'));
  await mkdir(join(dir, 'runtime', 'src'), { recursive: true });
  await writeFile(join(dir, 'runtime', 'src', 'main.ts'), FAKE_QTASKDO_MAIN);
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);

  try {
    apply(plugin.ctx, {
      baseUrl: `http://127.0.0.1:${String(port)}`,
      runtimeDir: join(dir, 'runtime'),
      dataDir: join(dir, 'userdata'),
      autoStart: false,
      requestTimeoutMs: 3000,
    });

    await new Promise((r) => setTimeout(r, 1500));
    const res = await fetch(`http://127.0.0.1:${String(port)}/api/status`).catch(() => null);
    assert.equal(res, null, 'autoStart=false 时不该启动任何进程');
  } finally {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  }
});

test('冷启动期间的多个面板请求共用一次就绪检查，不杀死正在启动的 sidecar', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-cold-'));
  const dataDir = join(dir, 'data');
  const launches = join(dataDir, 'launches');
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'src', 'main.js'), `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(launches)}, 'start\\n');
await new Promise((resolve) => setTimeout(resolve, 700));
${FAKE_QTASKDO_MAIN}`);
  const port = await freePort();
  const plugin = createPluginContext();
  process.env.FAKE_QTASKDO_PORT = String(port);
  t.after(async () => {
    plugin.dispose();
    delete process.env.FAKE_QTASKDO_PORT;
    await removeDirWhenReleased(dir);
  });
  apply(plugin.ctx, { baseUrl: 'http://127.0.0.1:' + port, runtimeDir: dir, dataDir });
  const until = Date.now() + 5000;
  while (!existsSync(launches) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 15));
  assert.ok(existsSync(launches), '应当已进入启动但尚未就绪的阶段');
  const responses = await Promise.all([1, 2, 3].map(() => invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/status')));
  for (const response of responses) assert.equal(response.status, 200, response.body);
  assert.equal(await readFile(launches, 'utf8'), 'start\n');
});

test('卸载期间未完成的探测不会在 dispose 后启动新进程', async (t) => {
  const { makeSidecar } = await import('../host/sidecar.js');
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  const server = createHttpServer(async (_req, res) => {
    if (first) {
      first = false;
      arrived.resolve();
      await release.promise;
      res.writeHead(503);
    }
    res.end('{}');
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-inflight-'));
  const sidecar = makeSidecar({ baseUrl: 'http://127.0.0.1:' + server.address().port, autoStart: true,
    qtaskdoDir: '', dataDir: dir, runtimeDir: join(fixture.packageDir, 'runtime') });
  t.after(async () => {
    sidecar.dispose();
    release.resolve();
    await new Promise((done) => server.close(done));
    await removeDirWhenReleased(dir);
  });
  const startup = sidecar.ensure();
  await arrived.promise;
  sidecar.dispose();
  release.resolve();
  await assert.rejects(startup, /已停止/);
  assert.equal(sidecar.state().running, false);
  assert.equal(existsSync(join(dir, 'sidecar.log')), false, '不应启动进程或写入启动日志');
});

test('Host 向 sidecar 取 JSON 的超时覆盖响应体，不只等到响应头', async (t) => {
  const { requestJson } = await import('../host/http.js');
  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"ok":');
    const timer = setTimeout(() => res.end('true}'), 1800);
    res.once('close', () => clearTimeout(timer));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  const cfg = { baseUrl: 'http://127.0.0.1:' + server.address().port, requestTimeoutMs: 1000 };
  await assert.rejects(requestJson(cfg, '/api/slow'), (error) => ['AbortError', 'TimeoutError'].includes(error.name));
});

test('环境口令同时保护自启进程并供 Host 认证，但不会进入代理响应或日志', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-child-auth-'));
  const dataDir = join(dir, 'data');
  const port = await freePort();
  const plugin = createPluginContext();
  const secret = 'qtaskdo-test-credential';
  process.env.QTASKDO_HTTP_PASSWORD = secret;
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'src', 'main.js'), `
import { createServer } from 'node:http';
const pass = process.env.HTTP_PASSWORD;
createServer((req, res) => {
  const ok = !!pass && req.headers.authorization === 'Bearer ' + pass;
  res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok }));
}).listen(${port}, '127.0.0.1');`);
  t.after(async () => {
    plugin.dispose();
    delete process.env.QTASKDO_HTTP_PASSWORD;
    await removeDirWhenReleased(dir);
  });
  apply(plugin.ctx, { autoStart: true, baseUrl: 'http://127.0.0.1:' + port, runtimeDir: dir, dataDir });
  const result = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/status');
  assert.equal(result.status, 200, result.body);
  assert.deepEqual(JSON.parse(result.body), { ok: true });
  const anonymous = await fetch('http://127.0.0.1:' + port + '/api/status');
  assert.equal(anonymous.status, 401);
  await anonymous.body?.cancel();
  assert.ok(!(await readFile(join(dataDir, 'sidecar.log'), 'utf8')).includes(secret));
});

test('外部 sidecar 的 401 明确报认证失败，不误启动或重启进程', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'qtaskdo-denied-'));
  const server = createHttpServer((_req, res) => { res.writeHead(401); res.end(); });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  const plugin = createPluginContext();
  t.after(async () => {
    plugin.dispose();
    await new Promise((done) => server.close(done));
    await removeDirWhenReleased(dir);
  });
  apply(plugin.ctx, { autoStart: true, baseUrl: 'http://127.0.0.1:' + server.address().port, dataDir: dir });
  const result = await invoke(plugin.routes[0], 'GET', '/qtaskdo-plugin/api/status');
  assert.equal(result.status, 502);
  assert.match(JSON.parse(result.body).error.message, /HTTP 鉴权失败/);
  const log = await readFile(join(dir, 'sidecar.log'), 'utf8').catch(() => '');
  assert.doesNotMatch(log, /启动 sidecar：/);
});
