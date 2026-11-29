import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQuestionTarget, buildSubmissionTarget, resolveAssignmentTargets } from './targets.ts';

const base = 'https://mooc1.chaoxing.com/mooc-ans/work/task';

test('显式 workId 定位普通题目；大小写变体均能区分题目与收件箱写入目标', () => {
  for (const query of [
    'workId=42&taskrefId=91&classId=8',
    'workid=42&taskrefid=91&classid=8',
    'workId=42&taskrefid=91&clazzId=8',
    'workid=42&taskrefId=91&clazzid=8',
  ]) {
    const url = base + '?' + query;
    const assignment = { courseId: '7', externalId: '不适用于普通题目接口', url };
    assert.deepEqual(buildQuestionTarget(assignment), {
      workId: '42', courseId: '7', classId: '8', referer: url,
    });
    assert.deepEqual(buildSubmissionTarget(assignment), {
      workId: '91', courseId: '7', classId: '8',
    });
  }
});

test('只有 taskrefId 时走电脑端；缺少课程时仍可定位收件箱，但不能构造写入目标', () => {
  const assignment = { courseId: '7', externalId: '100', url: base + '?taskrefId=100' };
  assert.equal(buildQuestionTarget(assignment), null);
  assert.deepEqual(resolveAssignmentTargets({ ...assignment, courseId: null }), {
    question: null, inboxEntryId: '100', submission: null,
  });
});

test('缺少链接参数时可回退到数字作业 ID，但只向题目接口传递可信 Referer', () => {
  for (const url of [null, 'not a url', 'https://other.test/work', 'ftp://mooc1.chaoxing.com/file']) {
    assert.deepEqual(buildQuestionTarget({ courseId: ' 7 ', externalId: ' 42 ', url }), {
      workId: '42', courseId: '7', classId: null, referer: null,
    });
  }
  assert.equal(buildSubmissionTarget({ courseId: '7', externalId: 'bad', url: null }), null);
});
