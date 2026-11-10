import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Todo } from '../domain.ts';
import type { ChaoxingDesktopQuestionClient } from '../sources/chaoxing/desktop-question-client.ts';
import type {
  ChaoxingQuestionClient,
  ChaoxingQuestionTarget,
} from '../sources/chaoxing/question-client.ts';
import type { AnswerSolver } from './solver.ts';
import { buildQuestionTarget, createAssignmentAnswerService } from './service.ts';

const HTML = `
  <div class="TiMu" data-question-id="q1">
    <div class="Zy_TItle">【单选题】1 + 1 = ?</div>
    <ul class="Zy_ulTop">
      <li><i class="fl">A</i><p>1</p></li>
      <li><i class="fl">B</i><p>2</p></li>
    </ul>
  </div>`;

function todo(overrides: Partial<Todo> = {}): Todo {
  return {
    id: 1,
    title: '作业',
    detail: null,
    dueAt: null,
    status: 'pending',
    priority: null,
    needsReview: false,
    sourceGroupId: '7',
    sourceSenderId: null,
    sourceSenderName: '课程',
    sourceMessageId: '42',
    sourceSnippet: null,
    sourceKind: 'chaoxing',
    sourceUrl: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&classId=8&workId=42',
    aiConfidence: null,
    notifiedAt: null,
    dueNotifiedAt: null,
    createdAt: '2026-11-09T00:00:00.000Z',
    updatedAt: '2026-11-09T00:00:00.000Z',
    ...overrides,
  };
}

function questionClient(result: Awaited<ReturnType<ChaoxingQuestionClient['fetchQuestions']>>): {
  client: ChaoxingQuestionClient;
  targets: ChaoxingQuestionTarget[];
} {
  const targets: ChaoxingQuestionTarget[] = [];
  return {
    targets,
    client: {
      async fetchQuestions(target) {
        targets.push(target);
        return result;
      },
    },
  };
}

function desktopClient(
  result: Awaited<ReturnType<ChaoxingDesktopQuestionClient['fetchWorkHtml']>>,
): { client: ChaoxingDesktopQuestionClient; workIds: string[] } {
  const workIds: string[] = [];
  return {
    workIds,
    client: {
      async fetchWorkHtml(workId) {
        workIds.push(workId);
        return result;
      },
    },
  };
}

test('从待办还原 workId/courseId/classId，workId 可从链接兜底', () => {
  assert.deepEqual(buildQuestionTarget(todo()), {
    workId: '42',
    courseId: '7',
    classId: '8',
    referer:
      'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&classId=8&workId=42',
  });

  const fromUrl = buildQuestionTarget(
    todo({
      sourceMessageId: 'not-a-number',
      sourceUrl:
        'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?workId=99&courseId=7&clazzId=10',
    }),
  );
  assert.equal(fromUrl?.workId, '99');
  assert.equal(fromUrl?.classId, '10');

  // taskrefId 不是 workId，不能拿它去查题目
  assert.equal(
    buildQuestionTarget(
      todo({
        sourceMessageId: '100',
        sourceUrl:
          'https://mooc1.chaoxing.com/mooc-ans/mtaskmsgspecial?taskrefId=100&courseId=7',
      }),
    ),
    null,
  );

  assert.equal(buildQuestionTarget(todo({ sourceGroupId: null })), null);
});

test('抓题 + AI 答案成功，返回题目与草稿', async () => {
  const { client, targets } = questionClient({ ok: true, html: HTML, url: 'u' });
  const solver: AnswerSolver = {
    model: 'test-model',
    async solve() {
      return [{ question_id: 'q1', answer: 'B', explanation: '1+1=2', confidence: 0.99 }];
    },
  };
  const service = createAssignmentAnswerService({
    questionClient: client,
    solver,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.answer(todo());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 1);
  assert.equal(result.drafts[0]?.answer, 'B');
  assert.equal(result.aiEnabled, true);
  assert.equal(result.model, 'test-model');
  assert.equal(result.aiError, null);
  assert.equal(targets[0]?.workId, '42');
});

test('模式 B：只取题目，不调用服务端 AI', async () => {
  const { client } = questionClient({ ok: true, html: HTML, url: 'u' });
  let solved = false;
  const solver: AnswerSolver = {
    model: 'test-model',
    async solve() {
      solved = true;
      return [];
    },
  };
  const service = createAssignmentAnswerService({
    questionClient: client,
    solver,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.questions(todo());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 1);
  assert.equal(result.questions[0]?.externalId, 'q1');
  assert.equal(solved, false, 'questions() 不应调用 AI');
});

test('AI 未配置时仍返回题目，方便人工作答', async () => {
  const { client } = questionClient({ ok: true, html: HTML, url: 'u' });
  const service = createAssignmentAnswerService({
    questionClient: client,
    solver: null,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.answer(todo());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 1);
  assert.equal(result.drafts.length, 0);
  assert.equal(result.aiEnabled, false);
  assert.match(result.aiError ?? '', /未配置 AI/);
});

test('AI 第一次格式错误时带 feedback 重试一次', async () => {
  const { client } = questionClient({ ok: true, html: HTML, url: 'u' });
  const feedbacks: Array<string | undefined> = [];
  const solver: AnswerSolver = {
    model: 'm',
    async solve(_questions, feedback) {
      feedbacks.push(feedback);
      if (feedback === undefined) return { not: 'an array' };
      return [{ question_id: 'q1', answer: 'B', confidence: 0.8 }];
    },
  };
  const service = createAssignmentAnswerService({
    questionClient: client,
    solver,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.answer(todo());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.drafts.length, 1);
  assert.equal(feedbacks.length, 2);
  assert.match(feedbacks[1] ?? '', /不是 JSON 数组/);
});

test('AI 两次都失败时保留题目并回报错误', async () => {
  const { client } = questionClient({ ok: true, html: HTML, url: 'u' });
  const errors: string[] = [];
  let calls = 0;
  const solver: AnswerSolver = {
    model: 'm',
    async solve() {
      calls += 1;
      throw new Error('model down');
    },
  };
  const service = createAssignmentAnswerService({
    questionClient: client,
    solver,
    baseUrl: 'https://mooc1.chaoxing.com',
    onAiError: (message) => errors.push(message),
  });

  const result = await service.answer(todo());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 1);
  assert.equal(result.drafts.length, 0);
  assert.match(result.aiError ?? '', /model down/);
  assert.equal(errors.length, 1);
  assert.equal(calls, 1, '网络/传输错误不应重试');
});

test('抓题失败与解析失败分别返回结构化错误', async () => {
  const fetchFail = createAssignmentAnswerService({
    questionClient: questionClient({
      ok: false,
      error: { kind: 'auth', message: '登录失效' },
    }).client,
    solver: null,
    baseUrl: 'https://mooc1.chaoxing.com',
  });
  const fetchResult = await fetchFail.answer(todo());
  assert.equal(fetchResult.ok, false);
  if (!fetchResult.ok) {
    assert.equal(fetchResult.code, 'fetch');
    assert.match(fetchResult.message, /登录失效/);
  }

  const parseFail = createAssignmentAnswerService({
    questionClient: questionClient({ ok: true, html: '<p>无题目</p>', url: 'u' }).client,
    solver: null,
    baseUrl: 'https://mooc1.chaoxing.com',
  });
  const parseResult = await parseFail.answer(todo());
  assert.equal(parseResult.ok, false);
  if (!parseResult.ok) assert.equal(parseResult.code, 'parse');
});

test('taskrefId 作业通过收件箱电脑端入口取题', async () => {
  const desktop = desktopClient({ ok: true, html: HTML, url: 'dowork' });
  const service = createAssignmentAnswerService({
    questionClient: questionClient({
      ok: false,
      error: { kind: 'parse', message: '此作业已被老师删除' },
    }).client,
    desktopQuestionClient: desktop.client,
    solver: null,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.answer(
    todo({
      sourceMessageId: '100',
      sourceUrl:
        'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=100&courseId=7&classId=8',
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 1);
  assert.equal(result.aiEnabled, false);
  assert.deepEqual(desktop.workIds, ['100']);
});

test('普通作业的登录失败不会触发电脑端降级', async () => {
  const desktop = desktopClient({ ok: true, html: HTML, url: 'dowork' });
  const service = createAssignmentAnswerService({
    questionClient: questionClient({
      ok: false,
      error: { kind: 'auth', message: '登录失效' },
    }).client,
    desktopQuestionClient: desktop.client,
    solver: null,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.answer(todo());
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'fetch');
    assert.match(result.message, /登录失效/);
  }
  assert.deepEqual(desktop.workIds, []);
});

test('没有电脑端题目源时 taskrefId 作业返回 missing_target', async () => {
  const service = createAssignmentAnswerService({
    questionClient: questionClient({ ok: true, html: HTML, url: 'u' }).client,
    solver: null,
    baseUrl: 'https://mooc1.chaoxing.com',
  });
  const result = await service.answer(
    todo({
      sourceMessageId: '100',
      sourceUrl:
        'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=100&courseId=7',
    }),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'missing_target');
});

test('非学习通待办拒绝调用题目接口', async () => {
  let called = false;
  const service = createAssignmentAnswerService({
    questionClient: {
      async fetchQuestions() {
        called = true;
        return { ok: true, html: HTML, url: 'u' };
      },
    },
    solver: null,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.answer(todo({ sourceKind: 'qq_group' }));
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'not_chaoxing');
  assert.equal(called, false);
});
