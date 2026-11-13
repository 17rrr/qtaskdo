import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Assignment } from '../domain.ts';
import type { ChaoxingDesktopQuestionClient } from '../sources/chaoxing/desktop-question-client.ts';
import type {
  ChaoxingQuestionClient,
  ChaoxingQuestionTarget,
} from '../sources/chaoxing/question-client.ts';
import { buildQuestionTarget, createAssignmentQuestionService } from './service.ts';

const HTML = `
  <div class="TiMu" data-question-id="q1">
    <div class="Zy_TItle">【单选题】1 + 1 = ?</div>
    <ul class="Zy_ulTop">
      <li><i class="fl">A</i><p>1</p></li>
      <li><i class="fl">B</i><p>2</p></li>
    </ul>
  </div>`;

function assignment(overrides: Partial<Assignment> = {}): Assignment {
  return {
    id: 1,
    title: '作业',
    detail: null,
    dueAt: null,
    status: 'pending',
    priority: null,
    needsReview: false,
    externalId: '42',
    courseId: '7',
    courseName: '课程',
    summary: null,
    url: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&classId=8&workId=42',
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

test('从作业还原 workId/courseId/classId，workId 可从链接兜底', () => {
  assert.deepEqual(buildQuestionTarget(assignment()), {
    workId: '42',
    courseId: '7',
    classId: '8',
    referer:
      'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&classId=8&workId=42',
  });

  const fromUrl = buildQuestionTarget(
    assignment({
      externalId: 'not-a-number',
      url:
        'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?workId=99&courseId=7&clazzId=10',
    }),
  );
  assert.equal(fromUrl?.workId, '99');
  assert.equal(fromUrl?.classId, '10');

  // taskrefId 不是 workId，不能拿它去查题目
  assert.equal(
    buildQuestionTarget(
      assignment({
        externalId: '100',
        url:
          'https://mooc1.chaoxing.com/mooc-ans/mtaskmsgspecial?taskrefId=100&courseId=7',
      }),
    ),
    null,
  );

  assert.equal(buildQuestionTarget(assignment({ courseId: null })), null);
});

test('取题返回题目与警告，不调用任何模型', async () => {
  const { client, targets } = questionClient({ ok: true, html: HTML, url: 'u' });
  const service = createAssignmentQuestionService({
    questionClient: client,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.questions(assignment());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 1);
  assert.equal(result.questions[0]?.externalId, 'q1');
  assert.equal(targets[0]?.workId, '42');
});

test('同一道作业并发取题时返回 busy，避免重复请求学习通', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = createAssignmentQuestionService({
    questionClient: {
      async fetchQuestions() {
        await gate;
        return { ok: true, html: HTML, url: 'u' };
      },
    },
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const first = service.questions(assignment());
  const second = await service.questions(assignment());
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, 'busy');

  release();
  const settled = await first;
  assert.equal(settled.ok, true);
});

test('抓题失败与解析失败分别返回结构化错误', async () => {
  const fetchFail = createAssignmentQuestionService({
    questionClient: questionClient({
      ok: false,
      error: { kind: 'auth', message: '登录失效' },
    }).client,
    baseUrl: 'https://mooc1.chaoxing.com',
  });
  const fetchResult = await fetchFail.questions(assignment());
  assert.equal(fetchResult.ok, false);
  if (!fetchResult.ok) {
    assert.equal(fetchResult.code, 'fetch');
    assert.match(fetchResult.message, /登录失效/);
  }

  const parseFail = createAssignmentQuestionService({
    questionClient: questionClient({ ok: true, html: '<p>无题目</p>', url: 'u' }).client,
    baseUrl: 'https://mooc1.chaoxing.com',
  });
  const parseResult = await parseFail.questions(assignment());
  assert.equal(parseResult.ok, false);
  if (!parseResult.ok) assert.equal(parseResult.code, 'parse');
});

test('taskrefId 作业通过收件箱电脑端入口取题', async () => {
  const desktop = desktopClient({ ok: true, html: HTML, url: 'dowork' });
  const service = createAssignmentQuestionService({
    questionClient: questionClient({
      ok: false,
      error: { kind: 'parse', message: '此作业已被老师删除' },
    }).client,
    desktopQuestionClient: desktop.client,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.questions(
    assignment({
      externalId: '100',
      url:
        'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=100&courseId=7&classId=8',
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.questions.length, 1);
  assert.deepEqual(desktop.workIds, ['100']);
});

test('普通作业的登录失败不会触发电脑端降级', async () => {
  const desktop = desktopClient({ ok: true, html: HTML, url: 'dowork' });
  const service = createAssignmentQuestionService({
    questionClient: questionClient({
      ok: false,
      error: { kind: 'auth', message: '登录失效' },
    }).client,
    desktopQuestionClient: desktop.client,
    baseUrl: 'https://mooc1.chaoxing.com',
  });

  const result = await service.questions(assignment());
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'fetch');
    assert.match(result.message, /登录失效/);
  }
  assert.deepEqual(desktop.workIds, []);
});

test('没有电脑端题目源时 taskrefId 作业返回 missing_target', async () => {
  const service = createAssignmentQuestionService({
    questionClient: questionClient({ ok: true, html: HTML, url: 'u' }).client,
    baseUrl: 'https://mooc1.chaoxing.com',
  });
  const result = await service.questions(
    assignment({
      externalId: '100',
      url:
        'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=100&courseId=7',
    }),
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'missing_target');
});
