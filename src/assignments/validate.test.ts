import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AssignmentQuestion } from './types.ts';
import { AnswerValidationError, validateAnswerDrafts } from './validate.ts';

const QUESTIONS: AssignmentQuestion[] = [
  {
    externalId: 'q1',
    index: 1,
    type: 'single_choice',
    typeLabel: '单选题',
    stem: '单选题干',
    options: [
      { label: 'A', text: '甲' },
      { label: 'B', text: '乙' },
    ],
    images: [],
  },
  {
    externalId: 'q2',
    index: 2,
    type: 'multiple_choice',
    typeLabel: '多选题',
    stem: '多选题干',
    options: [
      { label: 'A', text: '甲' },
      { label: 'B', text: '乙' },
      { label: 'C', text: '丙' },
    ],
    images: [],
  },
  {
    externalId: 'q3',
    index: 3,
    type: 'true_false',
    typeLabel: '判断题',
    stem: '判断题干',
    options: [],
    images: [],
  },
];

test('规整单选、多选、判断题答案', () => {
  const result = validateAnswerDrafts(
    [
      { question_id: 'q1', answer: ' b ', explanation: '解析', confidence: 0.9 },
      { question_id: 'q2', answer: 'c,a', confidence: 1.5 },
      { question_id: 'q3', answer: '正确', confidence: -1 },
    ],
    QUESTIONS,
    'test-model',
  );

  assert.deepEqual(result.drafts, [
    { questionExternalId: 'q1', answer: 'B', explanation: '解析', confidence: 0.9, model: 'test-model' },
    { questionExternalId: 'q2', answer: 'A,C', explanation: null, confidence: 1, model: 'test-model' },
    { questionExternalId: 'q3', answer: '对', explanation: null, confidence: 0, model: 'test-model' },
  ]);
  assert.deepEqual(result.warnings, []);
});

test('多选答案支持中文连接词，且不把括号里的解释当成选项', () => {
  const withConjunction = validateAnswerDrafts(
    [{ question_id: 'q2', answer: 'A和C', confidence: 0.8 }],
    [QUESTIONS[1]!],
    'm',
  );
  assert.equal(withConjunction.drafts[0]?.answer, 'A,C');

  const withExplanation = validateAnswerDrafts(
    [{ question_id: 'q2', answer: 'A,C（B不对）', confidence: 0.8 }],
    [QUESTIONS[1]!],
    'm',
  );
  assert.equal(withExplanation.drafts[0]?.answer, 'A,C');
});

test('未知题目 id 被忽略并给出警告，不串题', () => {
  const result = validateAnswerDrafts(
    [
      { question_id: 'q1', answer: 'A', confidence: 0.8 },
      { question_id: 'missing', answer: 'B', confidence: 0.8 },
      { question_id: 'q2', answer: 'A', confidence: 0.8 },
      { question_id: 'q3', answer: '错', confidence: 0.8 },
    ],
    QUESTIONS,
    'm',
  );
  assert.equal(result.drafts.length, 3);
  assert.ok(result.warnings.some((w) => w.includes('missing')));
});

test('部分题目格式错误时保留其他有效答案', () => {
  const result = validateAnswerDrafts(
    [
      { question_id: 'q1', answer: 'AB', confidence: 0.8 },
      { question_id: 'q2', answer: 'A,B', confidence: 0.8 },
      { question_id: 'q3', answer: '不确定', confidence: 0.8 },
    ],
    QUESTIONS,
    'm',
  );
  assert.deepEqual(
    result.drafts.map((draft) => draft.questionExternalId),
    ['q2'],
  );
  assert.ok(result.warnings.some((w) => w.includes('单选题')));
  assert.ok(result.warnings.some((w) => w.includes('判断题')));
});

test('一条有效答案都没有时抛错并带可回传的 feedback', () => {
  assert.throws(
    () => validateAnswerDrafts([{ question_id: 'q1', answer: 'X' }], QUESTIONS, 'm'),
    (error: unknown) => {
      assert.ok(error instanceof AnswerValidationError);
      assert.match(error.feedback, /选项 X 不存在/);
      return true;
    },
  );
});

test('非数组返回直接判失败', () => {
  assert.throws(
    () => validateAnswerDrafts({ answer: 'A' }, QUESTIONS, 'm'),
    (error: unknown) => error instanceof AnswerValidationError,
  );
});

test('缺少答案的题目会进警告', () => {
  const result = validateAnswerDrafts(
    [{ question_id: 'q1', answer: 'A', confidence: 0.8 }],
    QUESTIONS,
    'm',
  );
  assert.ok(result.warnings.some((w) => w.includes('第 2 题没有 AI 答案')));
  assert.ok(result.warnings.some((w) => w.includes('第 3 题没有 AI 答案')));
});

test('多选只取开头连续的选项字母，不把解析里的 D 当成答案', () => {
  const result = validateAnswerDrafts(
    [{ question_id: 'q2', answer: 'A、C（D 不对）', confidence: 0.8 }],
    QUESTIONS,
    'm',
  );
  assert.equal(result.drafts[0]?.answer, 'A,C');
});

test('填空数字答案与判断题布尔答案都能规整', () => {
  const questions: AssignmentQuestion[] = [
    {
      externalId: 'fill',
      index: 1,
      type: 'fill_blank',
      typeLabel: '填空题',
      stem: '2 + 2 = ?',
      options: [],
      images: [],
    },
    {
      externalId: 'tf',
      index: 2,
      type: 'true_false',
      typeLabel: '判断题',
      stem: '地球是圆的',
      options: [],
      images: [],
    },
  ];
  const result = validateAnswerDrafts(
    [
      { question_id: 'fill', answer: 42, confidence: 0.9 },
      { question_id: 'tf', answer: true, confidence: 0.9 },
    ],
    questions,
    'm',
  );
  assert.equal(result.drafts[0]?.answer, '42');
  assert.equal(result.drafts[1]?.answer, '对');
});

test('未解析到选项的选择题会提示答案无法核对', () => {
  const questions: AssignmentQuestion[] = [
    {
      externalId: 'q',
      index: 1,
      type: 'single_choice',
      typeLabel: '单选题',
      stem: '题干',
      options: [],
      images: [],
    },
  ];
  const result = validateAnswerDrafts([{ question_id: 'q', answer: 'B', confidence: 0.5 }], questions, 'm');
  assert.equal(result.drafts[0]?.answer, 'B');
  assert.ok(result.warnings.some((w) => w.includes('未解析到选项')));
});
