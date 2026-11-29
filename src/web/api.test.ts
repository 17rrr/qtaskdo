import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createStatusTracker,
  handleApiRequest,
  loginStateFromError,
  type ApiDeps,
  type ApiRequest,
  type ApiResponse,
} from './api.ts';
import { openStore, type Store } from '../store/index.ts';
import {
  createDraftSubmissionService,
  type DraftSubmissionAnswer,
  type DraftSubmissionService,
} from '../assignments/draft-service.ts';
import { createSubmitSubmissionService, type SubmitSubmissionService } from '../assignments/submit-service.ts';
import type { AssignmentQuestionService } from '../assignments/service.ts';
import type { AssignmentQuestion } from '../questions.ts';
import type { NewAssignment } from '../domain.ts';

const TZ = 'Asia/Shanghai';

async function unexpectedDraftPreview(): Promise<never> {
  throw new Error('写入请求不应调用草稿预览');
}

function deps(store?: Store): ApiDeps {
  const s = store ?? openStore({ dataDir: ':memory:' });
  s.migrate();
  const tracker = createStatusTracker(() => new Date('2025-10-27T10:00:00Z'));
  return {
    store: s,
    timeZone: TZ,
    status: () => tracker.snapshot({ timeZone: TZ }),
  };
}

function req(
  method: string,
  path: string,
  options: {
    query?: Record<string, string>;
    body?: unknown;
    contentType?: string | null;
    uiConfirmed?: boolean;
  } = {},
): ApiRequest {
  return {
    method,
    path,
    query: new URLSearchParams(options.query ?? {}),
    body: options.body,
    contentType: options.contentType === undefined ? 'application/json' : options.contentType,
    uiConfirmed: options.uiConfirmed === true,
  };
}

/** 同步调用助手：断言该路由确实同步返回。 */
function call(request: ApiRequest, d: ApiDeps): ApiResponse {
  const result = handleApiRequest(request, d);
  assert.ok(!(result instanceof Promise), `${request.method} ${request.path} 不应返回 Promise`);
  return result;
}

function insertAssignment(store: Store, overrides: Partial<NewAssignment> = {}) {
  return store.insertAssignment({
    title: '学习通作业',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    externalId: '42',
    courseId: '7',
    courseName: '课程',
    summary: null,
    url: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&workId=42',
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

// ── 作业：读 ───────────────────────────────────────────────

test('GET /api/assignments 返回空列表', () => {
  const d = deps();
  const response = call(req('GET', '/api/assignments'), d);
  assert.equal(response.status, 200);
  assert.deepEqual(response.json, { assignments: [] });
  d.store.close();
});

test('GET /api/assignments/:id 读取单条，不存在返回 404，非法 id 返回 400', () => {
  const d = deps();
  const created = insertAssignment(d.store);

  const found = call(req('GET', `/api/assignments/${String(created.id)}`), d);
  assert.equal(found.status, 200);
  assert.equal((found.json as { title: string }).title, '学习通作业');

  assert.equal(call(req('GET', '/api/assignments/9999'), d).status, 404);
  assert.equal(call(req('GET', '/api/assignments/abc'), d).status, 400);
  d.store.close();
});

test('作业列表、详情、PATCH 与实际写入使用相同的操作规则', async (t) => {
  const d = deps(); t.after(() => d.store.close());
  const row = insertAssignment(d.store);
  const path = '/api/assignments/' + row.id;
  let upstream = 0;
  d.assignmentsDraft = createDraftSubmissionService({ draftClient: {
    preview: unexpectedDraftPreview,
    async save() { upstream++; throw new Error('不应调用草稿上游'); },
  } });
  d.assignmentsSubmit = createSubmitSubmissionService({ submitClient: {
    async submit() { upstream++; return { ok: true, submitted: 1, warnings: [] }; },
  } });
  const allow = { allowed: true };
  type Wire = { actions: { draft: { allowed: boolean; code?: string; message?: string }; submit: { allowed: boolean; code?: string; message?: string } } };
  const detail = () => (call(req('GET', path), d).json as Wire).actions;
  const list = () => (call(req('GET', '/api/assignments'), d).json as { assignments: Wire[] }).assignments[0]?.actions;
  const original = detail();
  assert.deepEqual(original, { draft: allow, submit: allow });
  assert.deepEqual(list(), original);

  const payload = { confirm: true, actions: original, answers: [{ questionId: 'q1', answer: 'A' }] };
  for (const status of ['done', 'dismissed'] as const) {
    const updated = call(req('PATCH', path, { body: { status } }), d).json as Wire;
    const actions = detail();
    assert.deepEqual(actions, updated.actions);
    assert.deepEqual(actions, list());
    assert.equal(actions.draft.allowed, false);
    assert.equal(actions.draft.code, 'not_savable');
    const draft = await handleApiRequest(req('POST', path + '/draft', { body: payload }), d);
    assert.deepEqual(draft.json, { error: actions.draft.code, message: actions.draft.message });
    assert.equal(actions.submit.allowed, status === 'done');
    const submit = await handleApiRequest(req('POST', path + '/submit', { uiConfirmed: true, body: payload }), d);
    if (status === 'done') assert.equal(submit.status, 200);
    else assert.deepEqual(submit.json, { error: actions.submit.code, message: actions.submit.message });
  }
  assert.equal(upstream, 1, '只有已完成作业经过人工确认的再次提交可以到达上游');

  call(req('PATCH', path, { body: { status: 'pending' } }), d);
  d.store.updateAssignment(row.id, { url: null });
  assert.equal(detail().draft.code, 'missing_target');
  assert.equal(detail().submit.code, 'missing_target');
  d.assignmentsDraft = null;
  assert.equal(detail().draft.code, 'chaoxing_not_configured');
  assert.equal(detail().submit.code, 'missing_target');
});

// ── 作业：写 ───────────────────────────────────────────────

test('POST /api/assignments 不再支持手工创建', () => {
  const d = deps();
  const response = call(req('POST', '/api/assignments', { body: { title: 'A' } }), d);
  assert.equal(response.status, 405);
  assert.equal(d.store.listAssignments().length, 0);
  d.store.close();
});

test('PATCH 局部更新只改点名字段并返回更新后对象', () => {
  const d = deps();
  const created = insertAssignment(d.store);

  const patched = call(
    req('PATCH', `/api/assignments/${String(created.id)}`, { body: { status: 'done' } }),
    d,
  );
  assert.equal(patched.status, 200);
  const assignment = patched.json as { status: string; title: string };
  assert.equal(assignment.status, 'done');
  assert.equal(assignment.title, '学习通作业', '未点名的字段不应变');
  d.store.close();
});

test('PATCH 可清空截止时间与优先级', () => {
  const d = deps();
  const created = insertAssignment(d.store, {
    dueAt: '2025-10-28T15:00:00+08:00',
    priority: 'high',
  });

  const patched = call(
    req('PATCH', `/api/assignments/${String(created.id)}`, {
      body: { dueAt: null, priority: null },
    }),
    d,
  );
  const assignment = patched.json as { dueAt: string | null; priority: string | null };
  assert.equal(assignment.dueAt, null);
  assert.equal(assignment.priority, null);
  d.store.close();
});

test('PATCH 各字段的校验策略一致：非法值一律 400', () => {
  const d = deps();
  const created = insertAssignment(d.store);
  const id = created.id;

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
      call(req('PATCH', `/api/assignments/${String(id)}`, { body }), d).status,
      400,
      `${JSON.stringify(body)} 应 400`,
    );
  }
  d.store.close();
});

test('PATCH 不存在的 id 返回 404（不是静默成功）', () => {
  const d = deps();
  assert.equal(
    call(req('PATCH', '/api/assignments/999', { body: { status: 'done' } }), d).status,
    404,
  );
  d.store.close();
});

test('PATCH 空 body 或全是未知字段时返回 400，不是静默 200', () => {
  const d = deps();
  const created = insertAssignment(d.store);
  const id = created.id;

  for (const body of [{}, { totallyUnknownField: 123 }, { due_at: '2025-10-28T15:00' }]) {
    const response = call(req('PATCH', `/api/assignments/${String(id)}`, { body }), d);
    assert.equal(response.status, 400, `${JSON.stringify(body)} 应 400`);
    const payload = response.json as { error: string; accepted?: string[] };
    assert.equal(payload.error, 'no_known_fields');
    assert.ok(payload.accepted?.includes('dueAt'), '应提示正确拼写 dueAt');
  }
  d.store.close();
});

test('DELETE 删除后返回 200，再删返回 404', () => {
  const d = deps();
  const created = insertAssignment(d.store);
  const id = created.id;

  assert.equal(call(req('DELETE', `/api/assignments/${String(id)}`), d).status, 200);
  assert.equal(call(req('DELETE', `/api/assignments/${String(id)}`), d).status, 404);
  d.store.close();
});

// ── 作业：筛选 ─────────────────────────────────────────────

test('按状态、课程与关键字筛选', () => {
  const d = deps();
  insertAssignment(d.store, { title: '课程作业', courseId: 'course-1' });
  const second = insertAssignment(d.store, {
    title: '另一门课',
    externalId: 'work-2',
    courseId: 'course-2',
  });
  call(req('PATCH', `/api/assignments/${String(second.id)}`, { body: { status: 'done' } }), d);

  const pending = call(req('GET', '/api/assignments', { query: { status: 'pending' } }), d);
  assert.deepEqual(
    (pending.json as { assignments: Array<{ title: string }> }).assignments.map((a) => a.title),
    ['课程作业'],
  );

  const course = call(req('GET', '/api/assignments', { query: { courseId: 'course-2' } }), d);
  assert.deepEqual(
    (course.json as { assignments: Array<{ title: string }> }).assignments.map((a) => a.title),
    ['另一门课'],
  );

  const keyword = call(req('GET', '/api/assignments', { query: { keyword: '课程' } }), d);
  assert.deepEqual(
    (keyword.json as { assignments: Array<{ title: string }> }).assignments.map((a) => a.title),
    ['课程作业'],
  );
  d.store.close();
});

test('status=all 表示不过滤', () => {
  const d = deps();
  insertAssignment(d.store);
  const response = call(req('GET', '/api/assignments', { query: { status: 'all' } }), d);
  assert.equal((response.json as { assignments: unknown[] }).assignments.length, 1);
  d.store.close();
});

test('非法 limit 返回 400，过大 limit 被夹紧', () => {
  const d = deps();
  assert.equal(call(req('GET', '/api/assignments', { query: { limit: 'abc' } }), d).status, 400);
  assert.equal(call(req('GET', '/api/assignments', { query: { limit: '0' } }), d).status, 400);
  assert.equal(call(req('GET', '/api/assignments', { query: { limit: '99999' } }), d).status, 200);
  d.store.close();
});

// ── 运行状态 ───────────────────────────────────────────────

test('GET /api/status 返回运行状态快照', () => {
  const d = deps();
  const response = call(req('GET', '/api/status'), d);
  assert.equal(response.status, 200);
  const status = response.json as Record<string, unknown>;
  assert.deepEqual(status.recentErrors, []);
  assert.equal(status.credentialSource, 'none', '默认没有凭据');
  assert.deepEqual(status.login, { kind: 'unknown' });
  assert.equal(status.now, '2025-10-27T18:00:00+08:00');
  d.store.close();
});

test('状态收集器只保留最近若干条错误，且最新的在前', () => {
  const tracker = createStatusTracker(() => new Date('2025-10-27T10:00:00Z'));
  for (let i = 0; i < 30; i += 1) tracker.recordError('chaoxing', `错误 ${String(i)}`);

  const snapshot = tracker.snapshot({ timeZone: TZ });
  assert.equal(snapshot.recentErrors.length, 20, '应截断到上限');
  assert.equal(snapshot.recentErrors[0]?.message, '错误 29', '最新的排在最前');
});

test('状态收集器区分凭据来源与登录失败类型', () => {
  const tracker = createStatusTracker(() => new Date('2025-10-27T10:00:00Z'));
  tracker.setCredentialSource('settings');
  tracker.recordLogin({ kind: 'ok', at: '2025-10-27T10:00:00.000Z' });
  assert.equal(tracker.snapshot({ timeZone: TZ }).login.kind, 'ok');
  assert.equal(tracker.snapshot({ timeZone: TZ }).credentialSource, 'settings');

  tracker.recordLogin(loginStateFromError('verification', '需要验证码'));
  const failed = tracker.snapshot({ timeZone: TZ });
  assert.equal(failed.login.kind, 'verification');
  if (failed.login.kind === 'verification') {
    assert.match(failed.login.message, /验证码/);
  }

  tracker.recordLogin(loginStateFromError('auth', '账号密码错误'));
  assert.equal(tracker.snapshot({ timeZone: TZ }).login.kind, 'auth');
  tracker.recordLogin(loginStateFromError('network', '请求超时'));
  assert.equal(tracker.snapshot({ timeZone: TZ }).login.kind, 'network');
});

test('未知路径与方法返回 404 / 405', () => {
  const d = deps();
  assert.equal(call(req('GET', '/api/nope'), d).status, 404);
  assert.equal(call(req('PUT', '/api/assignments'), d).status, 405);
  assert.equal(call(req('GET', '/other'), d).status, 404);
  d.store.close();
});

// ── 取题 ───────────────────────────────────────────────────

test('GET /api/assignments/:id/questions 只返回题目，答案由外部 agent 生成', async () => {
  const d = deps();
  const assignment = insertAssignment(d.store);
  const path = `/api/assignments/${String(assignment.id)}/questions`;

  const withoutService = await handleApiRequest(req('GET', path), d);
  assert.equal(withoutService.status, 503);

  d.assignments = {
    async questions(target) {
      assert.equal(target.id, assignment.id);
      return { ok: true, questions: QUESTIONS, warnings: ['题目图片未解析'] };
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
  assert.deepEqual(body.warnings, ['题目图片未解析']);

  const wrongMethod = await handleApiRequest(req('POST', path), d);
  assert.equal(wrongMethod.status, 405);
  d.store.close();
});

test('qtaskdo 不再暴露 /answers 路由（不内置 AI）', async () => {
  const d = deps();
  const assignment = insertAssignment(d.store);
  d.assignments = {
    async questions() {
      return { ok: true, questions: QUESTIONS, warnings: [] };
    },
  };

  const response = await handleApiRequest(
    req('POST', `/api/assignments/${String(assignment.id)}/answers`, { body: {} }),
    d,
  );
  assert.equal(response.status, 404);
  d.store.close();
});

test('取题路由把抓题失败映射成 502，把非法目标映射成 400', async () => {
  const d = deps();
  const assignment = insertAssignment(d.store);
  const path = `/api/assignments/${String(assignment.id)}/questions`;

  d.assignments = {
    async questions() {
      return { ok: false, code: 'fetch', message: '登录失效' };
    },
  };
  const upstream = await handleApiRequest(req('GET', path), d);
  assert.equal(upstream.status, 502);

  d.assignments = {
    async questions() {
      return { ok: false, code: 'missing_target', message: '缺少 workId' };
    },
  };
  const badTarget = await handleApiRequest(req('GET', path), d);
  assert.equal(badTarget.status, 400);

  d.assignments = {
    async questions() {
      return { ok: false, code: 'busy', message: '正在获取题目' };
    },
  };
  const busy = await handleApiRequest(req('GET', path), d);
  assert.equal(busy.status, 409);
  d.store.close();
});

test('GET /draft 只调用预览，未配置、作业不存在与读取失败有各自回执', async (t) => {
  const d = deps();
  t.after(() => d.store.close());
  const row = insertAssignment(d.store);
  const path = `/api/assignments/${row.id}/draft`;
  assert.equal((await handleApiRequest(req('GET', path), d)).status, 503);
  assert.equal((await handleApiRequest(req('GET', '/api/assignments/999/draft'), d)).status, 404);
  const questions = [{ questionId: 'q1', index: 1, stem: '1+1=?', options: [], answers: ['2'] }];
  d.assignmentsDraft = {
    async save() { throw new Error('预览不应写草稿'); },
    async preview(assignment) {
      assert.equal(assignment.id, row.id);
      return { ok: true, questions };
    },
  };
  const request = req('GET', path, { contentType: null });
  assert.deepEqual(await handleApiRequest(request, d), { status: 200, json: { ok: true, questions } });
  for (const [code, status] of [['upstream', 502], ['busy', 409], ['not_pending', 409], ['missing_target', 400]] as const) {
    d.assignmentsDraft.preview = async () => ({ ok: false, code, message: '读取失败' });
    const response = await handleApiRequest(request, d);
    assert.deepEqual(response, { status, json: { error: code, message: '读取失败' } });
  }
});

test('POST /api/assignments/:id/draft 需要显式确认，并调用草稿保存服务', async () => {
  const d = deps();
  const assignment = insertAssignment(d.store);
  const path = `/api/assignments/${String(assignment.id)}/draft`;

  const withoutService = await handleApiRequest(
    req('POST', path, { body: { confirm: true, answers: [] } }),
    d,
  );
  assert.equal(withoutService.status, 503);

  const calls: Array<{ id: number; answers: DraftSubmissionAnswer[] }> = [];
  const service: DraftSubmissionService = {
    preview: unexpectedDraftPreview,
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
  assert.equal(calls[0]?.id, assignment.id);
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

test('POST /api/assignments/:id/submit 需要显式确认，并调用正式提交服务', async () => {
  const d = deps();
  const assignment = insertAssignment(d.store, {
    title: '学习通实验',
    url: 'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=42&courseId=7',
  });
  const path = `/api/assignments/${String(assignment.id)}/submit`;

  const withoutService = await handleApiRequest(
    req('POST', path, { uiConfirmed: true, body: { confirm: true, answers: [] } }),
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

  const withoutUiConfirmation = await handleApiRequest(
    req('POST', path, {
      body: {
        confirm: true,
        answers: [{ questionId: 'q1', index: 1, answer: '测试提交' }],
      },
    }),
    d,
  );
  assert.equal(withoutUiConfirmation.status, 403);
  assert.equal((withoutUiConfirmation.json as { error: string }).error, 'ui_confirmation_required');
  assert.equal(calls.length, 0);

  const noConfirm = await handleApiRequest(
    req('POST', path, { uiConfirmed: true, body: { answers: [{ questionId: 'q1', answer: 'B' }] } }),
    d,
  );
  assert.equal(noConfirm.status, 400);
  assert.equal((noConfirm.json as { error: string }).error, 'confirmation_required');

  const wrongType = await handleApiRequest(
    req('POST', path, {
      uiConfirmed: true,
      contentType: 'application/x-www-form-urlencoded',
      body: { confirm: true, answers: [] },
    }),
    d,
  );
  assert.equal(wrongType.status, 415);

  const response = await handleApiRequest(
    req('POST', path, {
      uiConfirmed: true,
      body: {
        confirm: true,
        answers: [{ questionId: 'q1', index: 1, answer: '测试提交' }],
      },
    }),
    d,
  );
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.answers, [{ questionId: 'q1', index: 1, answer: '测试提交' }]);
  d.store.close();
});

test('正式提交的 incomplete / busy / upstream / unknown 映射为 400 / 409 / 502', async () => {
  const d = deps();
  const assignment = insertAssignment(d.store, { title: '学习通实验' });
  const path = `/api/assignments/${String(assignment.id)}/submit`;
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
  const incomplete = await handleApiRequest(req('POST', path, { uiConfirmed: true, body }), d);
  assert.equal(incomplete.status, 400);
  assert.deepEqual((incomplete.json as { issues: unknown }).issues, [
    { questionId: 'q2', index: 2, message: '未作答' },
  ]);

  d.assignmentsSubmit = {
    async submit() {
      return { ok: false, code: 'busy', message: '正在提交' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { uiConfirmed: true, body }), d)).status, 409);

  d.assignmentsSubmit = {
    async submit() {
      return { ok: false, code: 'upstream', message: '登录失效' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { uiConfirmed: true, body }), d)).status, 502);

  d.assignmentsSubmit = {
    async submit() {
      return { ok: false, code: 'unknown', message: '提交结果未知' };
    },
  };
  const ambiguous = await handleApiRequest(req('POST', path, { uiConfirmed: true, body }), d);
  assert.equal(ambiguous.status, 502);
  assert.equal((ambiguous.json as { error: string }).error, 'unknown');
  d.store.close();
});

test('草稿保存的 busy / upstream / invalid_answers 映射为 409 / 502 / 400', async () => {
  const d = deps();
  const assignment = insertAssignment(d.store);
  const path = `/api/assignments/${String(assignment.id)}/draft`;
  const body = { confirm: true, answers: [{ questionId: 'q1', answer: 'B' }] };

  d.assignmentsDraft = {
    preview: unexpectedDraftPreview,
    async save() {
      return { ok: false, code: 'busy', message: '正在保存' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { body }), d)).status, 409);

  d.assignmentsDraft = {
    preview: unexpectedDraftPreview,
    async save() {
      return { ok: false, code: 'upstream', message: '登录失效' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { body }), d)).status, 502);

  d.assignmentsDraft = {
    preview: unexpectedDraftPreview,
    async save() {
      return { ok: false, code: 'invalid_answers', message: '答案包含控制字符' };
    },
  };
  assert.equal((await handleApiRequest(req('POST', path, { body }), d)).status, 400);
  d.store.close();
});

// ── 设置 / 同步 / 批量 ─────────────────────────────────────

test('GET 和 PUT /api/settings 共用公开字段白名单，不透传读取实现的额外属性', async (t) => {
  const d = deps();
  t.after(() => d.store.close());
  assert.equal(call(req('GET', '/api/settings'), d).status, 503);

  const publicView = {
    source: 'settings' as const,
    locked: false,
    configured: true,
    usernameMasked: '138*****000',
    fid: '503',
    path: 'data/settings.json',
  };
  // 结构类型允许提供方携带额外字段，HTTP 不能仅依赖类型声明来脱敏。
  d.settings = {
    read: () => ({
      ...publicView,
      username: '13800138000', password: 'fixture-secret', cookie: 'fixture-cookie',
      internal: { other: 'not public' },
    }),
    save: async () => ({ ok: true }),
  };
  assert.deepEqual(call(req('GET', '/api/settings'), d), { status: 200, json: publicView });
  const saved = await handleApiRequest(req('PUT', '/api/settings', {
    body: { username: '13800138000', password: 'fixture-secret', fid: '503' },
  }), d);
  assert.deepEqual(saved, { status: 200, json: { ok: true, settings: publicView } });
});

test('PUT /api/settings 校验入参并把错误透给前端', async () => {
  const d = deps();
  const saved: unknown[] = [];
  d.settings = {
    read: () => ({
      source: 'settings' as const,
      locked: false,
      configured: true,
      usernameMasked: '*',
      fid: null,
      path: 'data/settings.json',
    }),
    save: async (input) => {
      saved.push(input);
      return { ok: true as const };
    },
  };

  // 非 JSON 请求体
  const wrongType = await handleApiRequest(
    req('PUT', '/api/settings', {
      body: { username: 'u', password: 'p' },
      contentType: 'application/x-www-form-urlencoded',
    }),
    d,
  );
  assert.equal(wrongType.status, 415);

  // 缺字段
  const missing = await handleApiRequest(
    req('PUT', '/api/settings', { body: { username: 'u' } }),
    d,
  );
  assert.equal(missing.status, 400);

  // fid 必须是数字
  const badFid = await handleApiRequest(
    req('PUT', '/api/settings', { body: { username: 'u', password: 'p', fid: 'x;drop' } }),
    d,
  );
  assert.equal(badFid.status, 400);

  // 控制字符
  const control = await handleApiRequest(
    req('PUT', '/api/settings', { body: { username: 'u\nX', password: 'p' } }),
    d,
  );
  assert.equal(control.status, 400);

  // 正常保存
  const ok = await handleApiRequest(
    req('PUT', '/api/settings', { body: { username: ' u ', password: 'p', fid: '503' } }),
    d,
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(saved, [{ username: ' u ', password: 'p', fid: '503' }]);
  d.store.close();
});

test('PUT /api/settings 把「.env 已锁定」这类拒绝映射成 400', async () => {
  const d = deps();
  d.settings = {
    read: () => ({
      source: 'env' as const,
      locked: true,
      configured: true,
      usernameMasked: '*',
      fid: null,
      path: 'data/settings.json',
    }),
    save: async () => ({ ok: false as const, message: '.env 里已经配置了学习通账号' }),
  };
  const response = await handleApiRequest(
    req('PUT', '/api/settings', { body: { username: 'u', password: 'p' } }),
    d,
  );
  assert.equal(response.status, 400);
  const body = response.json as { error: string; message: string };
  assert.equal(body.error, 'settings_rejected');
  assert.match(body.message, /\.env/);
  d.store.close();
});

test('手动同步失败或已取消都不能返回 HTTP 成功和零计数', async (t) => {
  const d = deps();
  t.after(() => d.store.close());
  const path = req('POST', '/api/sync');
  for (const [reason, status] of [['auth', 502], ['parse', 502], ['internal', 500]] as const) {
    d.sync = async () => ({ status: 'failed', reason });
    const response = await handleApiRequest(path, d);
    assert.equal(response.status, status);
    assert.deepEqual(response.json, {
      ok: false, status: 'failed', error: 'sync_failed', reason, message: (response.json as { message: string }).message,
    });
    assert.ok((response.json as { message: string }).message);
  }
  d.sync = async () => { throw new Error('private fixture diagnostic'); };
  const unexpected = await handleApiRequest(path, d);
  assert.equal(unexpected.status, 500);
  assert.equal((unexpected.json as { reason: string }).reason, 'internal');
  assert.doesNotMatch(JSON.stringify(unexpected.json), /private fixture diagnostic/);
  d.sync = async () => ({ status: 'cancelled' });
  const cancelled = await handleApiRequest(path, d);
  assert.equal(cancelled.status, 409);
  assert.equal((cancelled.json as { error: string }).error, 'sync_cancelled');
  assert.equal((cancelled.json as { status: string }).status, 'cancelled');
  assert.ok(!Object.hasOwn(cancelled.json as object, 'inserted'));
});

test('POST /api/sync 未配置凭据时返回 409，配置后回同步结果', async () => {
  const d = deps();
  assert.equal((await handleApiRequest(req('POST', '/api/sync'), d)).status, 503);

  d.sync = async () => null;
  const notConfigured = await handleApiRequest(req('POST', '/api/sync'), d);
  assert.equal(notConfigured.status, 409);
  const body = notConfigured.json as { error: string; message: string };
  assert.equal(body.error, 'chaoxing_not_configured');
  assert.match(body.message, /账号/);

  d.sync = async () => ({ status: 'success', inserted: 2, updated: 1, skipped: 0, ignored: 3 });
  const ok = await handleApiRequest(req('POST', '/api/sync'), d);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true, status: 'success', inserted: 2, updated: 1, skipped: 0, ignored: 3 });

  // GET 不允许：同步是写操作（会打学习通）
  assert.equal((await handleApiRequest(req('GET', '/api/sync'), d)).status, 405);
  d.store.close();
});

test('POST /api/assignments/batch 批量标记完成/忽略/删除，逐条回报失败', () => {
  const d = deps();
  const a = insertAssignment(d.store, { externalId: '1' });
  const b = insertAssignment(d.store, { externalId: '2' });
  const missingId = 9999;

  const done = call(
    req('POST', '/api/assignments/batch', {
      body: { action: 'done', ids: [a.id, b.id, missingId] },
    }),
    d,
  );
  assert.equal(done.status, 200);
  const doneBody = done.json as {
    ok: boolean;
    succeeded: number[];
    failed: Array<{ id: number; message: string }>;
  };
  assert.equal(doneBody.ok, false, '有一条不存在，整批不算全成功');
  assert.deepEqual(doneBody.succeeded, [a.id, b.id]);
  assert.equal(doneBody.failed[0]?.id, missingId);
  assert.equal(d.store.getAssignment(a.id)?.status, 'done');
  assert.equal(d.store.getAssignment(b.id)?.status, 'done');

  const dismiss = call(
    req('POST', '/api/assignments/batch', { body: { action: 'dismiss', ids: [a.id] } }),
    d,
  );
  assert.equal(dismiss.status, 200);
  assert.equal(d.store.getAssignment(a.id)?.status, 'dismissed');

  const remove = call(
    req('POST', '/api/assignments/batch', { body: { action: 'delete', ids: [b.id] } }),
    d,
  );
  assert.equal(remove.status, 200);
  assert.equal(d.store.getAssignment(b.id), null);
  const removeBody = remove.json as { note: string };
  assert.match(removeBody.note, /学习通上的作业不受影响/);

  d.store.close();
});

test('POST /api/assignments/batch 拒绝非法 action / ids / 超量', () => {
  const d = deps();
  const assignment = insertAssignment(d.store);
  const path = '/api/assignments/batch';

  assert.equal(call(req('POST', path, { body: { action: 'nuke', ids: [assignment.id] } }), d).status, 400);
  assert.equal(call(req('POST', path, { body: { action: 'done', ids: [] } }), d).status, 400);
  assert.equal(call(req('POST', path, { body: { action: 'done', ids: ['1'] } }), d).status, 400);
  assert.equal(call(req('POST', path, { body: { action: 'done', ids: [0] } }), d).status, 400);
  assert.equal(
    call(
      req('POST', path, { body: { action: 'done', ids: Array.from({ length: 201 }, (_, i) => i + 1) } }),
      d,
    ).status,
    400,
  );
  // GET 不支持：批量是写操作
  assert.equal(call(req('GET', path), d).status, 405);
  d.store.close();
});
