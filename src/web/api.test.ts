import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createStatusTracker,
  handleApiRequest,
  type ApiDeps,
  type ApiRequest,
  type ApiResponse,
} from './api.ts';
import { openStore, type Store } from '../store/index.ts';
import type {
  DraftSubmissionAnswer,
  DraftSubmissionService,
} from '../assignments/draft-service.ts';
import type { SubmitSubmissionService } from '../assignments/submit-service.ts';
import type { AssignmentAnswerService } from '../assignments/service.ts';
import type { AnswerAssignmentResult } from '../assignments/types.ts';
import type { NapCatApi } from '../onebot/api.ts';
import type { EndpointAdapter, ProcessView } from '../endpoint/types.ts';

const TZ = 'Asia/Shanghai';

/** 造一个 NapCat 假实现 */
function fakeNapCat(result: Awaited<ReturnType<NapCatApi['listGroups']>>): NapCatApi {
  return { listGroups: () => Promise.resolve(result) };
}

/** 没在跑的进程视图；用例只在需要「运行中」时覆盖 */
function stoppedProcess(): ProcessView {
  return {
    state: 'stopped',
    pid: null,
    startedAt: null,
    exitCode: null,
    loginPhase: { key: 'unknown', label: '未知' },
    logTail: [],
    hasQrcode: false,
    spawnedAuxCount: 0,
  };
}

/** NapCat 适配器的桩：默认「未安装」，需要时由各用例覆盖 */
function stubSetup(overrides: Partial<EndpointAdapter> = {}): EndpointAdapter {
  return {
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
    process: () => stoppedProcess(),
    control: () => Promise.resolve(stoppedProcess()),
    qrcode: () => null,
    ...overrides,
  };
}

function deps(store?: Store, napcat: NapCatApi | null = null, setup?: EndpointAdapter): ApiDeps {
  const s = store ?? openStore({ dataDir: ':memory:' });
  s.migrate();
  const tracker = createStatusTracker(() => new Date('2025-10-27T10:00:00Z'));
  return {
    store: s,
    timeZone: TZ,
    status: () => tracker.snapshot({ aiEnabled: false, pushEnabled: false, timeZone: TZ }),
    napcat,
    napcatSetup: setup ?? stubSetup(),
  };
}

function req(
  method: string,
  path: string,
  options: {
    query?: Record<string, string>;
    body?: unknown;
    contentType?: string | null;
  } = {},
): ApiRequest {
  return {
    method,
    path,
    query: new URLSearchParams(options.query ?? {}),
    body: options.body,
    contentType: options.contentType === undefined ? 'application/json' : options.contentType,
  };
}

/**
 * 同步调用助手：断言该路由确实同步返回。
 * 同步路由占绝大多数，这样用例不必每条都写 await。
 */
function call(request: ApiRequest, d: ApiDeps): ApiResponse {
  const result = handleApiRequest(request, d);
  assert.ok(!(result instanceof Promise), `${request.method} ${request.path} 不应返回 Promise`);
  return result;
}

// ── 待办：读 ───────────────────────────────────────────────

test('GET /api/todos 返回空列表', () => {
  const d = deps();
  const response = call(req('GET', '/api/todos'), d);
  assert.equal(response.status, 200);
  assert.deepEqual(response.json, { todos: [] });
  d.store.close();
});

test('GET /api/todos/:id 读取单条，不存在返回 404，非法 id 返回 400', () => {
  const d = deps();
  const created = call(req('POST', '/api/todos', { body: { title: 'A' } }), d);
  const id = (created.json as { id: number }).id;

  const found = call(req('GET', `/api/todos/${String(id)}`), d);
  assert.equal(found.status, 200);
  assert.equal((found.json as { title: string }).title, 'A');

  assert.equal(call(req('GET', '/api/todos/9999'), d).status, 404);
  assert.equal(call(req('GET', '/api/todos/abc'), d).status, 400);
  d.store.close();
});

// ── 待办：写 ───────────────────────────────────────────────

test('POST /api/todos 手工新增并返回创建后的对象', () => {
  const d = deps();
  const response = call(
    req('POST', '/api/todos', { body: { title: '写周报', priority: 'high' } }),
    d,
  );
  assert.equal(response.status, 201);
  const created = response.json as {
    id: number;
    title: string;
    status: string;
    priority: string;
    needsReview: boolean;
  };
  assert.equal(created.title, '写周报');
  assert.equal(created.status, 'pending');
  assert.equal(created.priority, 'high');
  assert.equal(created.needsReview, false, '手工补录不需要再让号主自己核对');
  assert.ok(created.id > 0);
  d.store.close();
});

test('POST 缺标题返回 400', () => {
  const d = deps();
  assert.equal(call(req('POST', '/api/todos', { body: {} }), d).status, 400);
  assert.equal(call(req('POST', '/api/todos', { body: { title: '  ' } }), d).status, 400);
  assert.equal(call(req('POST', '/api/todos'), d).status, 400);
  d.store.close();
});

test('POST 的裸时间按配置时区解释并存成带偏移字符串', () => {
  const d = deps();
  const response = call(
    req('POST', '/api/todos', { body: { title: '交报告', dueAt: '2025-10-28T15:00' } }),
    d,
  );
  assert.equal(response.status, 201);
  assert.equal((response.json as { dueAt: string }).dueAt, '2025-10-28T15:00:00+08:00');
  d.store.close();
});

test('dueAt 缺省 / null / 空串都表示无截止时间', () => {
  const d = deps();
  for (const body of [{ title: 'a' }, { title: 'b', dueAt: null }, { title: 'c', dueAt: '' }]) {
    const response = call(req('POST', '/api/todos', { body }), d);
    assert.equal(response.status, 201, `${JSON.stringify(body)} 应被接受`);
    assert.equal((response.json as { dueAt: string | null }).dueAt, null);
  }
  d.store.close();
});

test('非法截止时间返回 400 而不是存个假时间', () => {
  const d = deps();
  const response = call(req('POST', '/api/todos', { body: { title: 'x', dueAt: '明天下午' } }), d);
  assert.equal(response.status, 400);
  assert.deepEqual(response.json, { error: 'invalid_due_at' });
  assert.equal(d.store.listTodos().length, 0, '不应写入任何东西');
  d.store.close();
});

test('POST 的可选字段非法时返回 400，不静默存成 null', () => {
  // 之前 detail:{} 会 201 并落库 null，让前端以为写成功了。
  const d = deps();
  assert.equal(
    call(req('POST', '/api/todos', { body: { title: 'a', detail: {} } }), d).status,
    400,
  );
  assert.equal(
    call(req('POST', '/api/todos', { body: { title: 'b', priority: 'URGENT' } }), d).status,
    400,
  );
  assert.equal(d.store.listTodos().length, 0);
  d.store.close();
});

test('PATCH 局部更新只改点名字段并返回更新后对象', () => {
  const d = deps();
  const created = call(req('POST', '/api/todos', { body: { title: 'A' } }), d);
  const id = (created.json as { id: number }).id;

  const patched = call(req('PATCH', `/api/todos/${String(id)}`, { body: { status: 'done' } }), d);
  assert.equal(patched.status, 200);
  const todo = patched.json as { status: string; title: string };
  assert.equal(todo.status, 'done');
  assert.equal(todo.title, 'A', '未点名的字段不应变');
  d.store.close();
});

test('PATCH 可清空截止时间与优先级', () => {
  const d = deps();
  const created = call(
    req('POST', '/api/todos', {
      body: { title: 'A', dueAt: '2025-10-28T15:00', priority: 'high' },
    }),
    d,
  );
  const id = (created.json as { id: number }).id;

  const patched = call(
    req('PATCH', `/api/todos/${String(id)}`, { body: { dueAt: null, priority: null } }),
    d,
  );
  const todo = patched.json as { dueAt: string | null; priority: string | null };
  assert.equal(todo.dueAt, null);
  assert.equal(todo.priority, null);
  d.store.close();
});

test('PATCH 各字段的校验策略一致：非法值一律 400', () => {
  // 曾经 status 报 400，而 priority / needsReview / detail 静默吞值，
  // 同一文件里三种策略会让调用方无法判断值有没有生效。
  const d = deps();
  const created = call(req('POST', '/api/todos', { body: { title: 'A' } }), d);
  const id = (created.json as { id: number }).id;

  const cases: Array<[Record<string, unknown>, string]> = [
    [{ status: 'nope' }, 'invalid_status'],
    [{ priority: 'URGENT' }, 'invalid_priority'],
    [{ needsReview: 'yes' }, 'invalid_needs_review'],
    [{ detail: {} }, 'invalid_detail'],
    [{ dueAt: '明天' }, 'invalid_due_at'],
  ];
  for (const [body, expected] of cases) {
    const response = call(req('PATCH', `/api/todos/${String(id)}`, { body }), d);
    assert.equal(response.status, 400, `${JSON.stringify(body)} 应 400`);
    assert.deepEqual(response.json, { error: expected });
  }

  // 非法输入不应改动任何字段
  const todo = d.store.getTodo(id);
  assert.equal(todo?.status, 'pending');
  assert.equal(todo?.priority, null);
  d.store.close();
});

test('PATCH 不存在的 id 返回 404（不是静默成功）', () => {
  const d = deps();
  assert.equal(
    call(req('PATCH', '/api/todos/12345', { body: { status: 'done' } }), d).status,
    404,
  );
  d.store.close();
});

test('DELETE 删除后返回 200，再删返回 404', () => {
  const d = deps();
  const created = call(req('POST', '/api/todos', { body: { title: 'A' } }), d);
  const id = (created.json as { id: number }).id;

  assert.equal(call(req('DELETE', `/api/todos/${String(id)}`), d).status, 200);
  assert.equal(call(req('DELETE', `/api/todos/${String(id)}`), d).status, 404);
  d.store.close();
});

// ── 待办：筛选 ─────────────────────────────────────────────

test('按状态与关键字筛选', () => {
  const d = deps();
  call(req('POST', '/api/todos', { body: { title: '写周报' } }), d);
  const second = call(req('POST', '/api/todos', { body: { title: '交报告' } }), d);
  call(
    req('PATCH', `/api/todos/${String((second.json as { id: number }).id)}`, {
      body: { status: 'done' },
    }),
    d,
  );

  const pending = call(req('GET', '/api/todos', { query: { status: 'pending' } }), d);
  assert.deepEqual(
    (pending.json as { todos: Array<{ title: string }> }).todos.map((t) => t.title),
    ['写周报'],
  );

  const keyword = call(req('GET', '/api/todos', { query: { keyword: '报告' } }), d);
  assert.deepEqual(
    (keyword.json as { todos: Array<{ title: string }> }).todos.map((t) => t.title),
    ['交报告'],
  );
  d.store.close();
});

test('status=all 表示不过滤', () => {
  const d = deps();
  call(req('POST', '/api/todos', { body: { title: 'A' } }), d);
  const response = call(req('GET', '/api/todos', { query: { status: 'all' } }), d);
  assert.equal((response.json as { todos: unknown[] }).todos.length, 1);
  d.store.close();
});

test('非法 limit 返回 400，过大 limit 被夹紧', () => {
  const d = deps();
  assert.equal(call(req('GET', '/api/todos', { query: { limit: 'abc' } }), d).status, 400);
  assert.equal(call(req('GET', '/api/todos', { query: { limit: '0' } }), d).status, 400);
  assert.equal(call(req('GET', '/api/todos', { query: { limit: '99999' } }), d).status, 200);
  d.store.close();
});

// ── 关注群 ─────────────────────────────────────────────────

test('GET /api/groups 返回关注群', () => {
  const d = deps();
  d.store.syncWatchedGroups(['111', '222']);
  const response = call(req('GET', '/api/groups'), d);
  assert.equal(response.status, 200);
  const groups = (response.json as { groups: Array<{ groupId: string }> }).groups;
  assert.deepEqual(
    groups.map((g) => g.groupId),
    ['111', '222'],
  );
  d.store.close();
});

test('POST /api/groups 新增关注群（用户故事 10）', () => {
  const d = deps();
  const response = call(req('POST', '/api/groups', { body: { groupId: '333', name: '实验室群' } }), d);
  assert.equal(response.status, 201);
  const group = response.json as { groupId: string; name: string; watched: boolean };
  assert.equal(group.groupId, '333');
  assert.equal(group.name, '实验室群');
  assert.equal(group.watched, true);
  assert.deepEqual(
    d.store.listWatchedGroups().map((g) => g.groupId),
    ['333'],
  );
  d.store.close();
});

test('POST /api/groups 校验群号', () => {
  const d = deps();
  assert.equal(call(req('POST', '/api/groups', { body: {} }), d).status, 400);
  assert.equal(call(req('POST', '/api/groups', { body: { groupId: 'abc' } }), d).status, 400);
  assert.equal(call(req('POST', '/api/groups'), d).status, 400);
  d.store.close();
});

test('DELETE /api/groups/:id 取消关注', () => {
  const d = deps();
  d.store.syncWatchedGroups(['111', '222']);
  const response = call(req('DELETE', '/api/groups/111'), d);
  assert.equal(response.status, 200);
  assert.equal((response.json as { watched: boolean }).watched, false);
  assert.deepEqual(
    d.store.listWatchedGroups().map((g) => g.groupId),
    ['222'],
  );
  assert.equal(call(req('DELETE', '/api/groups/999'), d).status, 404);
  d.store.close();
});

test('未配置 NapCat 时 /api/groups/available 返回 503 与可读说明', async () => {
  const d = deps();
  const response = await handleApiRequest(req('GET', '/api/groups/available'), d);
  assert.ok(!(response instanceof Promise));
  assert.equal(response.status, 503);
  assert.equal((response.json as { error: string }).error, 'napcat_not_configured');
  d.store.close();
});

test('配置 NapCat 后能拉取群列表并标出已关注（用户故事 9）', async () => {
  const store = openStore({ dataDir: ':memory:' });
  store.migrate();
  store.syncWatchedGroups(['111']);
  const d = deps(
    store,
    fakeNapCat({
      ok: true,
      groups: [
        { groupId: '111', groupName: '已有群' },
        { groupId: '222', groupName: '新群' },
      ],
    }),
  );

  const response = await handleApiRequest(req('GET', '/api/groups/available'), d);
  assert.ok(!(response instanceof Promise));
  assert.equal(response.status, 200);
  const groups = (response.json as { groups: Array<{ groupId: string; watched: boolean }> }).groups;
  assert.deepEqual(
    groups.map((g) => `${g.groupId}:${String(g.watched)}`),
    ['111:true', '222:false'],
  );
  store.close();
});

test('NapCat 拉取失败时返回 503 而不是 500', async () => {
  const store = openStore({ dataDir: ':memory:' });
  store.migrate();
  const d = deps(store, fakeNapCat({ ok: false, reason: '连接 NapCat 失败：ECONNREFUSED' }));
  const response = await handleApiRequest(req('GET', '/api/groups/available'), d);
  assert.ok(!(response instanceof Promise));
  assert.equal(response.status, 503);
  assert.equal((response.json as { error: string }).error, 'napcat_unavailable');
  assert.match((response.json as { message: string }).message, /ECONNREFUSED/);
  store.close();
});

// ── 运行状态 ───────────────────────────────────────────────

test('GET /api/status 返回运行状态快照', () => {
  const d = deps();
  const response = call(req('GET', '/api/status'), d);
  assert.equal(response.status, 200);
  const status = response.json as Record<string, unknown>;
  assert.equal(status.connection, 'connecting');
  assert.equal(status.lastMessageAt, null);
  assert.deepEqual(status.bufferCounts, {});
  assert.deepEqual(status.recentErrors, []);
  d.store.close();
});

test('状态收集器记录连接、消息、缓冲与错误', () => {
  const tracker = createStatusTracker(() => new Date('2025-10-27T10:00:00Z'));
  tracker.setConnection('connected');
  tracker.recordMessage('2025-10-27T02:00:00.000Z');
  tracker.setBufferCounts({ '111': 3 });
  tracker.recordError('push', '推送失败');

  const snapshot = tracker.snapshot({ aiEnabled: true, pushEnabled: true, timeZone: TZ });
  assert.equal(snapshot.connection, 'connected');
  assert.equal(snapshot.lastMessageAt, '2025-10-27T02:00:00.000Z');
  assert.deepEqual(snapshot.bufferCounts, { '111': 3 });
  assert.equal(snapshot.recentErrors.length, 1);
  assert.equal(snapshot.recentErrors[0]?.source, 'push');
  assert.equal(snapshot.aiEnabled, true);
});

test('状态收集器只保留最近若干条错误，且最新的在前', () => {
  const tracker = createStatusTracker(() => new Date('2025-10-27T10:00:00Z'));
  for (let i = 0; i < 30; i += 1) tracker.recordError('ws', `错误 ${String(i)}`);

  const snapshot = tracker.snapshot({ aiEnabled: false, pushEnabled: false, timeZone: TZ });
  assert.equal(snapshot.recentErrors.length, 20, '应截断到上限');
  assert.equal(snapshot.recentErrors[0]?.message, '错误 29', '最新的排在最前');
});

// ── 路由兜底 ───────────────────────────────────────────────

test('未知路径与方法返回 404 / 405', () => {
  const d = deps();
  assert.equal(call(req('GET', '/api/nope'), d).status, 404);
  assert.equal(call(req('PUT', '/api/todos'), d).status, 405);
  assert.equal(call(req('GET', '/other'), d).status, 404);
  d.store.close();
});

test('POST /api/groups 的 name 非法时返回 400，不静默存成 null', () => {
  // 回归：name 曾是 priority/detail 之外唯一还会静默吞值的字段。
  const d = deps();
  for (const bad of [{ evil: 1 }, 123, ['x']]) {
    const response = call(req('POST', '/api/groups', { body: { groupId: '555', name: bad } }), d);
    assert.equal(response.status, 400, `name=${JSON.stringify(bad)} 应 400`);
    assert.deepEqual(response.json, { error: 'invalid_group_name' });
  }
  assert.equal(d.store.listWatchedGroups().length, 0, '非法输入不应写入');

  // 不传 / null / 空串都合法
  for (const ok of [undefined, null, '']) {
    const body = ok === undefined ? { groupId: '666' } : { groupId: '666', name: ok };
    const response = call(req('POST', '/api/groups', { body }), d);
    assert.equal(response.status, 201, `name=${String(ok)} 应被接受`);
  }
  d.store.close();
});

test('PATCH 空 body 或全是未知字段时返回 400，不是静默 200', () => {
  // 回归：曾经 {} 与 {due_at:...}（拼错字段名）都返回 200，调用方以为改成功了。
  const d = deps();
  const created = call(req('POST', '/api/todos', { body: { title: 'A' } }), d);
  const id = (created.json as { id: number }).id;

  for (const body of [{}, { totallyUnknownField: 123 }, { due_at: '2025-10-28T15:00' }]) {
    const response = call(req('PATCH', `/api/todos/${String(id)}`, { body }), d);
    assert.equal(response.status, 400, `${JSON.stringify(body)} 应 400`);
    const payload = response.json as { error: string; accepted?: string[] };
    assert.equal(payload.error, 'no_known_fields');
    assert.ok(Array.isArray(payload.accepted), '错误体应列出可接受字段名');
    assert.ok(payload.accepted?.includes('dueAt'), '应提示正确拼写 dueAt');
  }
  d.store.close();
});

test('PATCH 至少一个已知字段时正常更新', () => {
  const d = deps();
  const created = call(req('POST', '/api/todos', { body: { title: 'A' } }), d);
  const id = (created.json as { id: number }).id;
  const response = call(
    req('PATCH', `/api/todos/${String(id)}`, { body: { title: 'B', junk: 1 } }),
    d,
  );
  assert.equal(response.status, 200, '有已知字段时未知字段被忽略即可');
  assert.equal((response.json as { title: string }).title, 'B');
  d.store.close();
});

test('AI 错误能通过状态收集器进入面板（用户故事 64）', () => {
  // 要求「推送错误、AI 错误、WS 错误的最近记录」三类，ai 不能缺。
  const tracker = createStatusTracker(() => new Date('2025-10-27T10:00:00Z'));
  tracker.recordError('ai', 'AI 抽取重试仍失败，降级为规则抽取：超时');
  tracker.recordError('ws', 'WS 连接错误');
  tracker.recordError('push', '推送失败');

  const snapshot = tracker.snapshot({ aiEnabled: false, pushEnabled: true, timeZone: TZ });
  const sources = snapshot.recentErrors.map((e) => e.source).sort();
  assert.deepEqual(sources, ['ai', 'push', 'ws'], '三类错误都要能被面板看到');
});

// ── NapCat 安装引导 ─────────────────────────────────────────

test('GET /api/napcat 返回当前阶段与指引', () => {
  const d = deps();
  const response = call(req('GET', '/api/napcat'), d);
  assert.equal(response.status, 200);
  const view = response.json as { stage: string; hint: string; targetUrl: string };
  assert.equal(view.stage, 'not_installed');
  assert.match(view.hint, /NapCat/);
  assert.equal(view.targetUrl, 'ws://127.0.0.1:16700');
  d.store.close();
});

test('GET /api/napcat/status 与 /api/napcat 等价', () => {
  const d = deps();
  assert.equal(call(req('GET', '/api/napcat/status'), d).status, 200);
  d.store.close();
});

test('未安装时写入配置返回 409 并说明原因，而不是 500', () => {
  const d = deps();
  const response = call(req('POST', '/api/napcat/configure', { body: {} }), d);
  assert.equal(response.status, 409);
  assert.equal((response.json as { error: string }).error, 'napcat_not_installed');
  d.store.close();
});

test('没有账号配置时写入返回 409 no_account', () => {
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'no_account', label: '待登录', severity: 'warn' },
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [],
      hint: '请先登录 QQ',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: null,
    }),
  });
  const d = deps(undefined, null, setup);
  const response = call(req('POST', '/api/napcat/configure', { body: {} }), d);
  assert.equal(response.status, 409);
  assert.equal((response.json as { error: string }).error, 'no_account');
  d.store.close();
});

test('写入成功时返回结果与新阶段，前端不必再请求一次', () => {
  let configured = false;
  const setup = stubSetup({
    detect: () => ({
      stage: configured
        ? { key: 'configured_offline', label: '待连接', severity: 'warn' }
        : { key: 'not_configured', label: '待配置', severity: 'warn' },
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [{ id: '123456', configPath: '/napcat/config/onebot11_123456.json' }],
      hint: 'ok',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: null,
    }),
    configure: (account) => {
      configured = true;
      return [
        {
          account: account ?? '123456',
          configPath: '/napcat/config/onebot11_123456.json',
          changed: true,
          backupPath: '/napcat/config/onebot11_123456.json.bak',
          error: null,
        },
      ];
    },
  });
  const d = deps(undefined, null, setup);

  const response = call(req('POST', '/api/napcat/configure', { body: {} }), d);
  assert.equal(response.status, 200);
  const body = response.json as {
    results: Array<{ changed: boolean; error: string | null }>;
    status: { stage: string };
  };
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0]?.changed, true);
  assert.equal(body.results[0]?.error, null);
  assert.equal(body.status.stage, 'configured_offline', '应直接带回写后的阶段');
  d.store.close();
});

test('指定 qq 时只作用于该账号', () => {
  const seen: Array<string | null> = [];
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'not_configured', label: '待配置', severity: 'warn' },
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [
        { id: '111', configPath: '/c/onebot11_111.json' },
        { id: '222', configPath: '/c/onebot11_222.json' },
      ],
      hint: 'ok',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: null,
    }),
    configure: (account) => {
      seen.push(account);
      return [{ account: account ?? '', configPath: '/c/x.json', changed: true, backupPath: null, error: null }];
    },
  });
  const d = deps(undefined, null, setup);

  call(req('POST', '/api/napcat/configure', { body: { qq: '222' } }), d);
  assert.deepEqual(seen, ['222']);
  d.store.close();
});

test('qq 非法时返回 400，不去碰文件', () => {
  const setup = stubSetup({
    configure: () => {
      throw new Error('不该被调用');
    },
  });
  const d = deps(undefined, null, setup);
  for (const bad of [{ qq: 'abc' }, { qq: 123 }, { qq: '  ' }]) {
    assert.equal(call(req('POST', '/api/napcat/configure', { body: bad }), d).status, 400);
  }
  d.store.close();
});

test('全部账号写入失败时返回 500 并逐条给出原因', () => {
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'not_configured', label: '待配置', severity: 'warn' },
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [{ id: '111', configPath: '/c/onebot11_111.json' }],
      hint: 'ok',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: null,
    }),
    configure: () => [
      { account: '111', configPath: '/c/onebot11_111.json', changed: false, backupPath: null, error: '磁盘只读' },
    ],
  });
  const d = deps(undefined, null, setup);

  const response = call(req('POST', '/api/napcat/configure', { body: {} }), d);
  assert.equal(response.status, 500);
  const results = (response.json as { results: Array<{ error: string | null }> }).results;
  assert.equal(results[0]?.error, '磁盘只读');
  d.store.close();
});

test('配置抛异常时返回 500 而不是让进程崩掉', () => {
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'not_configured', label: '待配置', severity: 'warn' },
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [{ id: '111', configPath: '/c/onebot11_111.json' }],
      hint: 'ok',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: null,
    }),
    configure: () => {
      throw new Error('EACCES');
    },
  });
  const d = deps(undefined, null, setup);
  const response = call(req('POST', '/api/napcat/configure', { body: {} }), d);
  assert.equal(response.status, 500);
  assert.match((response.json as { message: string }).message, /EACCES/);
  d.store.close();
});

test('写入接口不接受 GET', () => {
  const d = deps();
  assert.equal(call(req('GET', '/api/napcat/configure'), d).status, 405);
  d.store.close();
});

test('写入配置后若 NapCat 正在运行，提示需要重启才生效', () => {
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'not_configured', label: '待配置', severity: 'warn' },
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [{ id: '111', configPath: '/c/onebot11_111.json' }],
      hint: 'ok',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: null,
    }),
    configure: () => [
      { account: '111', configPath: '/c/onebot11_111.json', changed: true, backupPath: '/c/x.bak', error: null },
    ],
    process: () => ({
      state: 'running',
      pid: 1234,
      startedAt: Date.parse('2026-10-27T00:00:00.000Z'),
      exitCode: null,
      loginPhase: { key: 'waiting_qrcode', label: '等待扫码' },
      logTail: [],
      hasQrcode: false,
      spawnedAuxCount: 1,
    }),
  });
  const d = deps(undefined, null, setup);
  const response = call(req('POST', '/api/napcat/configure', { body: {} }), d);
  assert.equal(response.status, 200);
  const json = response.json as { message: string; napcatRunning: boolean; changed: boolean };
  assert.equal(json.napcatRunning, true);
  assert.equal(json.changed, true);
  assert.match(json.message, /重启/, '应提示 NapCat 需要重启才生效');
  d.store.close();
});

test('NapCat 没在运行时，写入配置后提示启动即可', () => {
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'not_configured', label: '待配置', severity: 'warn' },
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [{ id: '111', configPath: '/c/onebot11_111.json' }],
      hint: 'ok',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: null,
    }),
    configure: () => [
      { account: '111', configPath: '/c/onebot11_111.json', changed: true, backupPath: null, error: null },
    ],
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
  });
  const d = deps(undefined, null, setup);
  const response = call(req('POST', '/api/napcat/configure', { body: {} }), d);
  const json = response.json as { message: string };
  assert.match(json.message, /启动/, '应提示启动 NapCat');
  assert.doesNotMatch(json.message, /重启/);
  d.store.close();
});

test('安装目录消失后仍然能停止 NapCat（不能被 not_installed 拦住）', async () => {
  // 场景：NapCat 在跑，但它的目录被移动/重命名了。
  // 此时 detect() 报 not_installed，可进程还在。
  // 若停止也被拦成 409，用户就永远停不掉它 —— 面板报错，任务管理器里进程还在。
  let stopped = false;
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'not_installed', label: '未检测到', severity: 'muted' },
      installDir: null,
      configDir: null,
      accounts: [],
      hint: '没找到 NapCat',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: null,
    }),
    control: (action) => {
      if (action === 'stop') stopped = true;
      return Promise.resolve({
        state: 'stopped',
        pid: null,
        startedAt: null,
        exitCode: null,
        loginPhase: { key: 'unknown', label: '未知' },
        logTail: [],
        hasQrcode: false,
        spawnedAuxCount: 0,
      });
    },
  });
  const d = deps(undefined, null, setup);
  const response = await handleApiRequest(req('POST', '/api/napcat/process', { body: { action: 'stop' } }), d);

  assert.equal(response.status, 200, '停止不该被 not_installed 拦成 409');
  assert.equal(stopped, true, '停止指令应该真的传下去');
  d.store.close();
});

test('安装目录不存在时仍然拒绝启动', async () => {
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'not_installed', label: '未检测到', severity: 'muted' },
      installDir: null,
      configDir: null,
      accounts: [],
      hint: '没找到 NapCat',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: null,
    }),
  });
  const d = deps(undefined, null, setup);
  const response = await handleApiRequest(req('POST', '/api/napcat/process', { body: { action: 'start' } }), d);
  assert.equal(response.status, 409);
  d.store.close();
});

test('GET /api/napcat 带上 NapCat WebUI 地址', () => {
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'not_configured', label: '待配置', severity: 'warn' },
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [{ id: '123456', configPath: '/napcat/config/onebot11_123456.json' }],
      hint: '点下面写入配置',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: { url: 'http://127.0.0.1:6099/webui?token=t', enabled: true },
    }),
  });
  const d = deps(undefined, null, setup);

  const response = call(req('GET', '/api/napcat'), d);
  assert.equal(response.status, 200);
  const view = response.json as { webui: { url: string; enabled: boolean } | null };
  assert.deepEqual(view.webui, { url: 'http://127.0.0.1:6099/webui?token=t', enabled: true });

  d.store.close();
});

test('GET /api/napcat 在没有 webui.json 时返回 webui: null', () => {
  const d = deps();
  const response = call(req('GET', '/api/napcat'), d);
  const view = response.json as { webui: unknown };
  assert.equal(view.webui, null);
  d.store.close();
});

// ── 临时兼容层的线上形状（Task 5 删掉兼容层时，这些用例也要一起删）──────────
//
// 面板此刻仍按旧形状渲染：stage 必须是字符串、账号键必须叫 qq、loginPhase 必须是
// 字符串、startedAt 必须是 ISO。删掉 api.ts 里那三个翻译函数中的一个，面板会静默
// 变成空白或永远不显示二维码，而其余 335 条测试照样全绿——所以这里按字面钉住。

test('兼容层：GET /api/napcat 的线上形状仍是旧的', () => {
  const d = deps();
  const view = call(req('GET', '/api/napcat'), d).json as Record<string, unknown>;

  assert.deepEqual(Object.keys(view).sort(), [
    'accounts',
    'configDir',
    'hint',
    'installDir',
    'stage',
    'targetUrl',
    'webui',
  ]);
  assert.equal(typeof view.stage, 'string', 'stage 必须是字符串，对象会让面板显示空白');
  assert.ok(Array.isArray(view.accounts));
  d.store.close();
});

test('兼容层：GET /api/napcat/process 的 loginPhase 与 startedAt 仍是旧形状', () => {
  const d = deps();
  const view = call(req('GET', '/api/napcat/process'), d).json as Record<string, unknown>;

  assert.equal(typeof view.loginPhase, 'string', 'loginPhase 必须是字符串');
  assert.equal(view.loginPhase, 'unknown');
  assert.equal(view.startedAt, null);
  assert.equal(typeof view.hasQrcode, 'boolean');
  d.store.close();
});

test('兼容层：configure 结果里账号键仍叫 qq', () => {
  const setup = stubSetup({
    detect: () => ({
      stage: { key: 'not_configured', label: '待配置', severity: 'warn' },
      hint: '点下面写入配置',
      targetUrl: 'ws://127.0.0.1:16700',
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [{ id: '123456', configPath: '/napcat/config/onebot11_123456.json' }],
      webui: null,
    }),
    configure: () => [
      {
        account: '123456',
        configPath: '/napcat/config/onebot11_123456.json',
        changed: true,
        backupPath: null,
        error: null,
      },
    ],
  });
  const d = deps(undefined, null, setup);

  const response = call(req('POST', '/api/napcat/configure', { body: {} }), d);
  assert.equal(response.status, 200);
  const body = response.json as { results: Array<Record<string, unknown>> };
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0]?.qq, '123456', '内部字段 account 必须翻译成面板认识的 qq');
  assert.ok(!('account' in (body.results[0] ?? {})), '不该把内部字段泄漏到线上');
  d.store.close();
});
test('POST /api/todos/:id/answers 抓题并返回 AI 草稿，不存在的服务返回 503', async () => {
  const d = deps();
  const todo = d.store.insertTodo({
    title: '学习通作业',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    sourceGroupId: '7',
    sourceSenderId: null,
    sourceSenderName: '课程',
    sourceMessageId: '42',
    sourceSnippet: null,
    sourceKind: 'chaoxing',
    sourceUrl: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&workId=42',
    aiConfidence: null,
  });

  const withoutService = await handleApiRequest(req('POST', `/api/todos/${String(todo.id)}/answers`), d);
  assert.equal(withoutService.status, 503);

  const questions = [
    {
      externalId: 'q1',
      index: 1,
      type: 'single_choice' as const,
      typeLabel: '单选题',
      stem: '1+1=?',
      options: [
        { label: 'A', text: '1' },
        { label: 'B', text: '2' },
      ],
      images: [],
    },
  ];
  const assignments: AssignmentAnswerService = {
    async answer(target) {
      assert.equal(target.id, todo.id);
      return {
        ok: true,
        questions,
        drafts: [
          {
            questionExternalId: 'q1',
            answer: 'B',
            explanation: null,
            confidence: 0.9,
            model: 'm',
          },
        ],
        warnings: [],
        aiEnabled: true,
        model: 'm',
        aiError: null,
      };
    },
    async questions(target) {
      assert.equal(target.id, todo.id);
      return { ok: true, questions, warnings: ['模式 B 测试'] };
    },
  };
  d.assignments = assignments;

  const response = await handleApiRequest(req('POST', `/api/todos/${String(todo.id)}/answers`), d);
  assert.equal(response.status, 200);
  const body = response.json as AnswerAssignmentResult;
  assert.equal(body.ok, true);
  if (body.ok) assert.equal(body.drafts[0]?.answer, 'B');

  const wrongMethod = await handleApiRequest(req('GET', `/api/todos/${String(todo.id)}/answers`), d);
  assert.equal(wrongMethod.status, 405);

  const wrongType = await handleApiRequest(
    req('POST', `/api/todos/${String(todo.id)}/answers`, {
      contentType: 'application/x-www-form-urlencoded',
    }),
    d,
  );
  assert.equal(wrongType.status, 415);

  d.store.close();
});

test('GET /api/todos/:id/questions 只返回题目，不调用 AI 草稿', async () => {
  const d = deps();
  const todo = d.store.insertTodo({
    title: '学习通作业',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    sourceGroupId: '7',
    sourceSenderId: null,
    sourceSenderName: null,
    sourceMessageId: '42',
    sourceSnippet: null,
    sourceKind: 'chaoxing',
    sourceUrl: 'https://mooc1.chaoxing.com/task?workId=42&courseId=7',
    aiConfidence: null,
  });
  const path = `/api/todos/${String(todo.id)}/questions`;

  const withoutService = await handleApiRequest(req('GET', path), d);
  assert.equal(withoutService.status, 503);

  let answered = false;
  d.assignments = {
    async answer() {
      answered = true;
      return { ok: false, code: 'fetch', message: '不应调用 AI 草稿' };
    },
    async questions(target) {
      assert.equal(target.id, todo.id);
      return {
        ok: true,
        questions: [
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
            images: [],
          },
        ],
        warnings: ['模式 B'],
      };
    },
  };

  const response = await handleApiRequest(req('GET', path), d);
  assert.equal(response.status, 200);
  const body = response.json as { ok: boolean; questions: Array<{ externalId: string }>; warnings: string[] };
  assert.equal(body.ok, true);
  assert.equal(body.questions[0]?.externalId, 'q1');
  assert.deepEqual(body.warnings, ['模式 B']);
  assert.equal(answered, false, '取题接口不应触发服务端 AI');

  const wrongMethod = await handleApiRequest(req('POST', path), d);
  assert.equal(wrongMethod.status, 405);

  d.store.close();
});

test('AI 答题路由把抓题失败映射成 502，把非法目标映射成 400', async () => {
  const d = deps();
  const todo = d.store.insertTodo({
    title: '学习通作业',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    sourceGroupId: '7',
    sourceSenderId: null,
    sourceSenderName: null,
    sourceMessageId: '42',
    sourceSnippet: null,
    sourceKind: 'chaoxing',
    sourceUrl: null,
    aiConfidence: null,
  });

  d.assignments = {
    async answer() {
      return { ok: false, code: 'fetch', message: '登录失效' };
    },
    async questions() {
      return { ok: false, code: 'fetch', message: '登录失效' };
    },
  };
  const upstream = await handleApiRequest(req('POST', `/api/todos/${String(todo.id)}/answers`), d);
  assert.equal(upstream.status, 502);
  const upstreamQuestions = await handleApiRequest(
    req('GET', `/api/todos/${String(todo.id)}/questions`),
    d,
  );
  assert.equal(upstreamQuestions.status, 502);

  d.assignments = {
    async answer() {
      return { ok: false, code: 'missing_target', message: '缺少 workId' };
    },
    async questions() {
      return { ok: false, code: 'missing_target', message: '缺少 workId' };
    },
  };
  const badTarget = await handleApiRequest(req('POST', `/api/todos/${String(todo.id)}/answers`), d);
  assert.equal(badTarget.status, 400);

  d.store.close();
});

test('POST /api/todos/:id/draft 需要显式确认，并调用草稿保存服务', async () => {
  const d = deps();
  const todo = d.store.insertTodo({
    title: '学习通作业',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    sourceGroupId: '7',
    sourceSenderId: null,
    sourceSenderName: null,
    sourceMessageId: '42',
    sourceSnippet: null,
    sourceKind: 'chaoxing',
    sourceUrl: 'https://mooc1.chaoxing.com/task?workId=42&courseId=7',
    aiConfidence: null,
  });
  const path = `/api/todos/${String(todo.id)}/draft`;

  const withoutService = await handleApiRequest(
    req('POST', path, { body: { confirm: true, answers: [] } }),
    d,
  );
  assert.equal(withoutService.status, 503);

  const calls: Array<{ id: number; answers: DraftSubmissionAnswer[] }> = [];
  const service: DraftSubmissionService = {
    async save(target, answers) {
      calls.push({ id: target.id, answers });
      return {
        ok: true,
        saved: answers.length,
        failed: [],
        rejected: [],
        warnings: [],
        message: `已保存 ${String(answers.length)} 道题`,
      };
    },
  };
  d.assignmentsDraft = service;

  const noConfirm = await handleApiRequest(
    req('POST', path, { body: { answers: [{ questionId: 'q1', answer: 'B' }] } }),
    d,
  );
  assert.equal(noConfirm.status, 400);

  const response = await handleApiRequest(
    req('POST', path, {
      body: {
        confirm: true,
        answers: [{ questionId: 'q1', index: 1, answer: 'B' }],
      },
    }),
    d,
  );
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.id, todo.id);
  assert.deepEqual(calls[0]?.answers, [{ questionId: 'q1', index: 1, answer: 'B' }]);

  const wrongType = await handleApiRequest(
    req('POST', path, {
      contentType: 'application/x-www-form-urlencoded',
      body: { confirm: true, answers: [] },
    }),
    d,
  );
  assert.equal(wrongType.status, 415);

  d.store.close();
});

test('POST /api/todos/:id/submit 需要显式确认，并调用正式提交服务', async () => {
  const d = deps();
  const todo = d.store.insertTodo({
    title: '学习通实验',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    sourceGroupId: '7',
    sourceSenderId: null,
    sourceSenderName: null,
    sourceMessageId: '42',
    sourceSnippet: null,
    sourceKind: 'chaoxing',
    sourceUrl:
      'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=42&courseId=7',
    aiConfidence: null,
  });
  const path = `/api/todos/${String(todo.id)}/submit`;

  const withoutService = await handleApiRequest(
    req('POST', path, { body: { confirm: true, answers: [] } }),
    d,
  );
  assert.equal(withoutService.status, 503);

  const calls: Array<{ id: number; answers: DraftSubmissionAnswer[] }> = [];
  const service: SubmitSubmissionService = {
    async submit(target, answers) {
      calls.push({ id: target.id, answers });
      return {
        ok: true,
        submitted: answers.length,
        failed: [],
        rejected: [],
        warnings: [],
        message: `已正式提交 ${String(answers.length)} 道题`,
      };
    },
  };
  d.assignmentsSubmit = service;

  const noConfirm = await handleApiRequest(
    req('POST', path, { body: { answers: [{ questionId: 'q1', answer: 'B' }] } }),
    d,
  );
  assert.equal(noConfirm.status, 400);
  if (typeof noConfirm.json === 'object' && noConfirm.json !== null) {
    assert.equal((noConfirm.json as { error: string }).error, 'confirmation_required');
  }

  const wrongType = await handleApiRequest(
    req('POST', path, {
      contentType: 'application/x-www-form-urlencoded',
      body: { confirm: true, answers: [] },
    }),
    d,
  );
  assert.equal(wrongType.status, 415);

  const response = await handleApiRequest(
    req('POST', path, {
      body: {
        confirm: true,
        answers: [{ questionId: 'q1', index: 1, answer: '测试提交' }],
      },
    }),
    d,
  );
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.answers, [
    { questionId: 'q1', index: 1, answer: '测试提交' },
  ]);

  d.store.close();
});

test('正式提交的 incomplete / busy / upstream 映射成 400 / 409 / 502', async () => {
  const d = deps();
  const todo = d.store.insertTodo({
    title: '学习通实验',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    sourceGroupId: '7',
    sourceSenderId: null,
    sourceSenderName: null,
    sourceMessageId: '42',
    sourceSnippet: null,
    sourceKind: 'chaoxing',
    sourceUrl:
      'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=42&courseId=7',
    aiConfidence: null,
  });
  const path = `/api/todos/${String(todo.id)}/submit`;
  const body = { confirm: true, answers: [{ questionId: 'q1', answer: 'B' }] };

  d.assignmentsSubmit = {
    async submit() {
      return {
        ok: false,
        code: 'incomplete',
        message: '有 1 道题没有可提交的答案',
        issues: [{ questionId: 'q2', index: 2, message: '未作答' }],
      };
    },
  };
  const incomplete = await handleApiRequest(req('POST', path, { body }), d);
  assert.equal(incomplete.status, 400);
  if (typeof incomplete.json === 'object' && incomplete.json !== null) {
    assert.deepEqual((incomplete.json as { issues: unknown }).issues, [
      { questionId: 'q2', index: 2, message: '未作答' },
    ]);
  }

  d.assignmentsSubmit = {
    async submit() {
      return { ok: false, code: 'busy', message: '正在提交' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { body }), d)).status, 409);

  d.assignmentsSubmit = {
    async submit() {
      return { ok: false, code: 'upstream', message: '登录失效' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { body }), d)).status, 502);

  d.assignmentsSubmit = {
    async submit() {
      return { ok: false, code: 'unknown', message: '提交结果未知' };
    },
  };
  const ambiguous = await handleApiRequest(req('POST', path, { body }), d);
  assert.equal(ambiguous.status, 502);
  if (typeof ambiguous.json === 'object' && ambiguous.json !== null) {
    assert.equal((ambiguous.json as { error: string }).error, 'unknown');
  }

  d.store.close();
});

test('草稿保存的 busy / upstream 错误映射成 409 / 502', async () => {
  const d = deps();
  const todo = d.store.insertTodo({
    title: '学习通作业',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    sourceGroupId: '7',
    sourceSenderId: null,
    sourceSenderName: null,
    sourceMessageId: '42',
    sourceSnippet: null,
    sourceKind: 'chaoxing',
    sourceUrl: 'https://mooc1.chaoxing.com/task?workId=42&courseId=7',
    aiConfidence: null,
  });
  const path = `/api/todos/${String(todo.id)}/draft`;
  const body = { confirm: true, answers: [{ questionId: 'q1', answer: 'B' }] };

  d.assignmentsDraft = {
    async save() {
      return { ok: false, code: 'busy', message: '正在保存' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { body }), d)).status, 409);

  d.assignmentsDraft = {
    async save() {
      return { ok: false, code: 'upstream', message: '登录失效' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { body }), d)).status, 502);

  d.assignmentsDraft = {
    async save() {
      return { ok: false, code: 'invalid_answers', message: '答案包含控制字符' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { body }), d)).status, 400);

  d.store.close();
});
