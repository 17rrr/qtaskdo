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
import type { AssignmentQuestion } from '../assignments/types.ts';
import type { NewTodo } from '../domain.ts';

const TZ = 'Asia/Shanghai';

function deps(store?: Store): ApiDeps {
  const s = store ?? openStore({ dataDir: ':memory:' });
  s.migrate();
  const tracker = createStatusTracker(() => new Date('2025-10-27T10:00:00Z'));
  return {
    store: s,
    timeZone: TZ,
    status: () =>
      tracker.snapshot({ aiEnabled: false, chaoxingEnabled: false, timeZone: TZ }),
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

/** 同步调用助手：断言该路由确实同步返回。 */
function call(request: ApiRequest, d: ApiDeps): ApiResponse {
  const result = handleApiRequest(request, d);
  assert.ok(!(result instanceof Promise), `${request.method} ${request.path} 不应返回 Promise`);
  return result;
}

function insertChaoxing(store: Store, overrides: Partial<NewTodo> = {}) {
  return store.insertTodo({
    title: '学习通作业',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    sourceKind: 'chaoxing',
    sourceExternalId: '42',
    sourceCourseId: '7',
    sourceCourseName: '课程',
    sourceSnippet: null,
    sourceUrl: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&workId=42',
    ...overrides,
  });
}

const QUESTIONS: AssignmentQuestion[] = [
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
];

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
    sourceKind: string;
  };
  assert.equal(created.title, '写周报');
  assert.equal(created.status, 'pending');
  assert.equal(created.priority, 'high');
  assert.equal(created.needsReview, false);
  assert.equal(created.sourceKind, 'manual');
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
  const d = deps();
  assert.equal(call(req('POST', '/api/todos', { body: { title: 'a', detail: {} } }), d).status, 400);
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
  const d = deps();
  const created = call(req('POST', '/api/todos', { body: { title: 'A' } }), d);
  const id = (created.json as { id: number }).id;

  const bad = [
    { title: '  ' },
    { detail: 42 },
    { priority: 'URGENT' },
    { needsReview: 'yes' },
    { dueAt: 'not-a-date' },
    { status: 'unknown' },
  ];
  for (const body of bad) {
    assert.equal(
      call(req('PATCH', `/api/todos/${String(id)}`, { body }), d).status,
      400,
      `${JSON.stringify(body)} 应 400`,
    );
  }
  d.store.close();
});

test('PATCH 不存在的 id 返回 404（不是静默成功）', () => {
  const d = deps();
  assert.equal(call(req('PATCH', '/api/todos/999', { body: { status: 'done' } }), d).status, 404);
  d.store.close();
});

test('PATCH 空 body 或全是未知字段时返回 400，不是静默 200', () => {
  const d = deps();
  const created = call(req('POST', '/api/todos', { body: { title: 'A' } }), d);
  const id = (created.json as { id: number }).id;

  for (const body of [{}, { totallyUnknownField: 123 }, { due_at: '2025-10-28T15:00' }]) {
    const response = call(req('PATCH', `/api/todos/${String(id)}`, { body }), d);
    assert.equal(response.status, 400, `${JSON.stringify(body)} 应 400`);
    const payload = response.json as { error: string; accepted?: string[] };
    assert.equal(payload.error, 'no_known_fields');
    assert.ok(payload.accepted?.includes('dueAt'), '应提示正确拼写 dueAt');
  }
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

test('按状态、课程与关键字筛选', () => {
  const d = deps();
  insertChaoxing(d.store, { title: '课程作业', sourceCourseId: 'course-1' });
  const second = insertChaoxing(d.store, {
    title: '另一门课',
    sourceExternalId: 'work-2',
    sourceCourseId: 'course-2',
  });
  call(req('PATCH', `/api/todos/${String(second.id)}`, { body: { status: 'done' } }), d);

  const pending = call(req('GET', '/api/todos', { query: { status: 'pending' } }), d);
  assert.deepEqual(
    (pending.json as { todos: Array<{ title: string }> }).todos.map((t) => t.title),
    ['课程作业'],
  );

  const course = call(req('GET', '/api/todos', { query: { courseId: 'course-2' } }), d);
  assert.deepEqual(
    (course.json as { todos: Array<{ title: string }> }).todos.map((t) => t.title),
    ['另一门课'],
  );

  const keyword = call(req('GET', '/api/todos', { query: { keyword: '课程' } }), d);
  assert.deepEqual(
    (keyword.json as { todos: Array<{ title: string }> }).todos.map((t) => t.title),
    ['课程作业'],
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

// ── 运行状态 ───────────────────────────────────────────────

test('GET /api/status 返回运行状态快照', () => {
  const d = deps();
  const response = call(req('GET', '/api/status'), d);
  assert.equal(response.status, 200);
  const status = response.json as Record<string, unknown>;
  assert.deepEqual(status.recentErrors, []);
  assert.equal(status.aiEnabled, false);
  assert.equal(status.chaoxingEnabled, false);
  assert.equal(status.now, '2025-10-27T18:00:00+08:00');
  d.store.close();
});

test('状态收集器只保留最近若干条错误，且最新的在前', () => {
  const tracker = createStatusTracker(() => new Date('2025-10-27T10:00:00Z'));
  for (let i = 0; i < 30; i += 1) tracker.recordError('chaoxing', `错误 ${String(i)}`);

  const snapshot = tracker.snapshot({ aiEnabled: false, chaoxingEnabled: true, timeZone: TZ });
  assert.equal(snapshot.recentErrors.length, 20, '应截断到上限');
  assert.equal(snapshot.recentErrors[0]?.message, '错误 29', '最新的排在最前');
  assert.equal(snapshot.chaoxingEnabled, true);
});

test('未知路径与方法返回 404 / 405', () => {
  const d = deps();
  assert.equal(call(req('GET', '/api/nope'), d).status, 404);
  assert.equal(call(req('PUT', '/api/todos'), d).status, 405);
  assert.equal(call(req('GET', '/other'), d).status, 404);
  d.store.close();
});

// ── 学习通答题 ─────────────────────────────────────────────

test('POST /api/todos/:id/answers 抓题并返回 AI 草稿，不存在的服务返回 503', async () => {
  const d = deps();
  const todo = insertChaoxing(d.store);

  const withoutService = await handleApiRequest(
    req('POST', `/api/todos/${String(todo.id)}/answers`),
    d,
  );
  assert.equal(withoutService.status, 503);

  const assignments: AssignmentAnswerService = {
    async answer(target) {
      assert.equal(target.id, todo.id);
      return {
        ok: true,
        questions: QUESTIONS,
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
    async questions() {
      return { ok: true, questions: QUESTIONS, warnings: [] };
    },
  };
  d.assignments = assignments;

  const response = await handleApiRequest(
    req('POST', `/api/todos/${String(todo.id)}/answers`),
    d,
  );
  assert.equal(response.status, 200);
  const body = response.json as { ok: boolean; drafts: Array<{ answer: string }> };
  assert.equal(body.ok, true);
  assert.equal(body.drafts[0]?.answer, 'B');

  const wrongMethod = await handleApiRequest(
    req('GET', `/api/todos/${String(todo.id)}/answers`),
    d,
  );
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
  const todo = insertChaoxing(d.store);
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
      return { ok: true, questions: QUESTIONS, warnings: ['模式 B'] };
    },
  };

  const response = await handleApiRequest(req('GET', path), d);
  assert.equal(response.status, 200);
  const body = response.json as {
    ok: boolean;
    questions: Array<{ externalId: string }>;
    warnings: string[];
  };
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
  const todo = insertChaoxing(d.store);

  d.assignments = {
    async answer() {
      return { ok: false, code: 'fetch', message: '登录失效' };
    },
    async questions() {
      return { ok: false, code: 'fetch', message: '登录失效' };
    },
  };
  const upstream = await handleApiRequest(
    req('POST', `/api/todos/${String(todo.id)}/answers`),
    d,
  );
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
  const badTarget = await handleApiRequest(
    req('POST', `/api/todos/${String(todo.id)}/answers`),
    d,
  );
  assert.equal(badTarget.status, 400);
  d.store.close();
});

test('POST /api/todos/:id/draft 需要显式确认，并调用草稿保存服务', async () => {
  const d = deps();
  const todo = insertChaoxing(d.store);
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
  const todo = insertChaoxing(d.store, {
    title: '学习通实验',
    sourceUrl:
      'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=42&courseId=7',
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
  assert.equal((noConfirm.json as { error: string }).error, 'confirmation_required');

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

test('正式提交的 incomplete / busy / upstream / unknown 映射为 400 / 409 / 502', async () => {
  const d = deps();
  const todo = insertChaoxing(d.store, { title: '学习通实验' });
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
  assert.deepEqual((incomplete.json as { issues: unknown }).issues, [
    { questionId: 'q2', index: 2, message: '未作答' },
  ]);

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
  assert.equal((ambiguous.json as { error: string }).error, 'unknown');
  d.store.close();
});

test('草稿保存的 busy / upstream / invalid_answers 映射为 409 / 502 / 400', async () => {
  const d = deps();
  const todo = insertChaoxing(d.store);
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
