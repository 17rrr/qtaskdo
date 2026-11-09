import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Todo } from '../domain.ts';
import type {
  ChaoxingDraftClient,
  ChaoxingDraftTarget,
  ChaoxingDraftAnswer,
} from '../sources/chaoxing/homework-draft.ts';
import { createDraftSubmissionService } from './draft-service.ts';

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
    sourceUrl:
      'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&classId=8&workId=42',
    aiConfidence: null,
    notifiedAt: null,
    dueNotifiedAt: null,
    createdAt: '2026-11-09T00:00:00.000Z',
    updatedAt: '2026-11-09T00:00:00.000Z',
    ...overrides,
  };
}

function fakeClient(
  result: Awaited<ReturnType<ChaoxingDraftClient['save']>> = {
    ok: true,
    saved: 1,
    failed: [],
    rejected: [],
    warnings: [],
  },
): {
  client: ChaoxingDraftClient;
  targets: ChaoxingDraftTarget[];
  answers: ChaoxingDraftAnswer[][];
} {
  const targets: ChaoxingDraftTarget[] = [];
  const answers: ChaoxingDraftAnswer[][] = [];
  return {
    targets,
    answers,
    client: {
      async save(target, nextAnswers) {
        targets.push(target);
        answers.push(nextAnswers);
        return result;
      },
    },
  };
}

test('把人工确认的答案交给草稿客户端，并返回保存摘要', async () => {
  const { client, targets, answers } = fakeClient();
  const service = createDraftSubmissionService({ draftClient: client });

  const result = await service.save(todo(), [
    { questionId: ' q1 ', index: 1, answer: ' B ' },
  ]);

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.saved, 1);
  assert.match(result.message, /已保存 1 道题/);
  assert.deepEqual(targets[0], {
    workId: '42',
    courseId: '7',
    classId: '8',
    entryUrl:
      'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=7&classId=8&workId=42',
  });
  assert.deepEqual(answers[0], [{ questionId: 'q1', index: 1, answer: 'B' }]);
});

test('非学习通、缺少目标、空答案与控制字符都被拒绝', async () => {
  const { client } = fakeClient();
  const service = createDraftSubmissionService({ draftClient: client });

  const notChaoxing = await service.save(todo({ sourceKind: 'qq_group' }), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(notChaoxing.ok, false);
  if (!notChaoxing.ok) assert.equal(notChaoxing.code, 'not_chaoxing');

  const missing = await service.save(todo({ sourceGroupId: null }), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'missing_target');

  const empty = await service.save(todo(), []);
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.code, 'no_answers');

  const control = await service.save(todo(), [
    { questionId: 'q1', index: 1, answer: 'B\u0000' },
  ]);
  assert.equal(control.ok, false);
  if (!control.ok) {
    assert.equal(control.code, 'invalid_answers');
    assert.match(control.message, /控制字符/);
  }

  const badId = await service.save(todo(), [
    { questionId: 'q\u0000', index: 1, answer: 'B' },
  ]);
  assert.equal(badId.ok, false);
  if (!badId.ok) assert.equal(badId.code, 'invalid_answers');

  const tooMany = await service.save(
    todo(),
    Array.from({ length: 101 }, (_, index) => ({
      questionId: `q${String(index)}`,
      index: index + 1,
      answer: 'B',
    })),
  );
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.match(tooMany.message, /最多保存 100 道题/);
});

test('草稿客户端失败映射为 upstream', async () => {
  const { client } = fakeClient({
    ok: false,
    error: { kind: 'auth', message: '登录失效' },
  });
  const service = createDraftSubmissionService({ draftClient: client });
  const result = await service.save(todo(), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'upstream');
    assert.match(result.message, /登录失效/);
  }
});

test('同一道待办并发保存只允许一个请求', async () => {
  const deferred: { release: (() => void) | null } = { release: null };
  const gate = new Promise<void>((resolve) => {
    deferred.release = resolve;
  });
  const service = createDraftSubmissionService({
    draftClient: {
      async save() {
        await gate;
        return { ok: true, saved: 1, failed: [], rejected: [], warnings: [] };
      },
    },
  });

  const first = service.save(todo(), [{ questionId: 'q1', index: 1, answer: 'B' }]);
  const second = await service.save(todo(), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, 'busy');
  deferred.release?.();
  assert.equal((await first).ok, true);
});
