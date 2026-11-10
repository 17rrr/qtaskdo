import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Todo } from '../domain.ts';
import type { ChaoxingSubmitClient } from '../sources/chaoxing/homework-submit.ts';
import { createSubmissionLock } from './submission-lock.ts';
import { createSubmitSubmissionService } from './submit-service.ts';

function todo(overrides: Partial<Todo> = {}): Todo {
  return {
    id: 1,
    title: '实验二',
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
      'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=42&courseId=7&classId=8',
    aiConfidence: null,
    notifiedAt: null,
    dueNotifiedAt: null,
    createdAt: '2026-11-09T00:00:00.000Z',
    updatedAt: '2026-11-09T00:00:00.000Z',
    ...overrides,
  };
}

function client(
  result: Awaited<ReturnType<ChaoxingSubmitClient['submit']>>,
): { client: ChaoxingSubmitClient; calls: Array<{ workId: string; courseId: string }> } {
  const calls: Array<{ workId: string; courseId: string }> = [];
  return {
    calls,
    client: {
      async submit(target) {
        calls.push(target);
        return result;
      },
    },
  };
}

test('正式提交服务把 taskrefId 作业交给提交客户端，成功后回调标完成', async () => {
  const fake = client({ ok: true, submitted: 1, warnings: [] });
  const marked: number[] = [];
  const service = createSubmitSubmissionService({
    submitClient: fake.client,
    onSubmitted: (todoId) => marked.push(todoId),
  });

  const result = await service.submit(todo(), [
    { questionId: 'questionq1', index: 1, answer: '测试提交' },
  ]);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.submitted, 1);
  assert.match(result.message, /已正式提交 1 道题/);
  assert.deepEqual(fake.calls, [{ workId: '42', courseId: '7', classId: '8' }]);
  assert.deepEqual(marked, [1]);
});

test('正式提交服务拒绝非学习通、缺目标和空答案', async () => {
  const fake = client({ ok: true, submitted: 1, warnings: [] });
  const service = createSubmitSubmissionService({ submitClient: fake.client });

  const notChaoxing = await service.submit(todo({ sourceKind: 'qq_group' }), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(notChaoxing.ok, false);
  if (!notChaoxing.ok) assert.equal(notChaoxing.code, 'not_chaoxing');

  const missing = await service.submit(todo({ sourceUrl: null }), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, 'missing_target');

  const dismissed = await service.submit(todo({ status: 'dismissed' }), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(dismissed.ok, false);
  if (!dismissed.ok) assert.equal(dismissed.code, 'not_submittable');

  const empty = await service.submit(todo(), []);
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.code, 'no_answers');

  const invalid = await service.submit(todo(), [
    { questionId: 'q1', index: 1, answer: '' },
  ]);
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.code, 'invalid_answers');

  assert.deepEqual(fake.calls, []);
});

test('已提交成功（done）的作业仍允许再次提交，学习通允许多次提交', async () => {
  const fake = client({ ok: true, submitted: 1, warnings: [] });
  const service = createSubmitSubmissionService({ submitClient: fake.client });

  const result = await service.submit(todo({ status: 'done' }), [
    { questionId: 'questionq1', index: 1, answer: 'B' },
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(fake.calls, [{ workId: '42', courseId: '7', classId: '8' }]);
});

test('题目没答完时返回 incomplete，不当作上游故障', async () => {
  const fake = client({
    ok: false,
    error: { kind: 'parse', message: '有 1 道题没有可提交的答案，已取消正式提交' },
    issues: [{ questionId: 'questionq2', index: 2, message: '未作答' }],
  });
  const service = createSubmitSubmissionService({ submitClient: fake.client });

  const result = await service.submit(todo(), [
    { questionId: 'questionq1', index: 1, answer: 'B' },
  ]);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'incomplete');
  assert.equal(result.issues?.[0]?.questionId, 'questionq2');
});

test('与草稿保存共用锁时，对方持锁则返回 busy', async () => {
  const lock = createSubmissionLock();
  assert.equal(lock.tryAcquire(1), true);
  const fake = client({ ok: true, submitted: 1, warnings: [] });
  const service = createSubmitSubmissionService({ submitClient: fake.client, lock });

  const result = await service.submit(todo(), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'busy');
  assert.deepEqual(fake.calls, []);
  lock.release(1);
});

test('上游失败与并发提交分别返回 upstream / busy', async () => {
  const upstream = client({ ok: false, error: { kind: 'auth', message: '登录失效' } });
  const service = createSubmitSubmissionService({ submitClient: upstream.client });
  const failed = await service.submit(todo(), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.code, 'upstream');

  const ambiguous = client({
    ok: false,
    error: { kind: 'unknown', message: '提交结果未知' },
  });
  const ambiguousService = createSubmitSubmissionService({
    submitClient: ambiguous.client,
  });
  const unknownResult = await ambiguousService.submit(todo(), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(unknownResult.ok, false);
  if (!unknownResult.ok) assert.equal(unknownResult.code, 'unknown');

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow: ChaoxingSubmitClient = {
    async submit() {
      await gate;
      return { ok: true, submitted: 1, warnings: [] };
    },
  };
  const busyService = createSubmitSubmissionService({ submitClient: slow });
  const first = busyService.submit(todo(), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  const second = await busyService.submit(todo(), [
    { questionId: 'q1', index: 1, answer: 'B' },
  ]);
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, 'busy');
  release();
  assert.equal((await first).ok, true);
});
