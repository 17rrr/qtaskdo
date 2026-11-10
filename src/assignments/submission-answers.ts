/**
 * 草稿保存与正式提交共用的答案校验。
 *
 * 两条路径的答案形状一致：题目 ID + 可选题号 + 答案文本。上限与控制字符
 * 检查放在这里，避免一条路径收紧、另一条路径漏掉。
 */

export interface SubmissionAnswer {
  questionId: string;
  /** 1-based；questionId 匹配不上时按题号兜底 */
  index: number | null;
  answer: string;
}

export type NormalizedAnswers =
  | { ok: true; answers: SubmissionAnswer[] }
  | {
      ok: false;
      code: 'no_answers' | 'invalid_answers';
      message: string;
    };

const MAX_ANSWER_LENGTH = 2000;
const MAX_QUESTION_ID_LENGTH = 200;
const MAX_ANSWERS = 100;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function normalizeSubmissionAnswers(
  answers: readonly SubmissionAnswer[],
  actionLabel: string,
): NormalizedAnswers {
  if (answers.length === 0) {
    return { ok: false, code: 'no_answers', message: `没有可${actionLabel}的答案` };
  }
  if (answers.length > MAX_ANSWERS) {
    return {
      ok: false,
      code: 'invalid_answers',
      message: `一次最多${actionLabel} ${String(MAX_ANSWERS)} 道题`,
    };
  }

  const cleaned: SubmissionAnswer[] = [];
  for (const answer of answers) {
    const questionId = answer.questionId.trim();
    const value = answer.answer.trim();
    if (questionId === '') {
      return { ok: false, code: 'invalid_answers', message: '题目 ID 不能为空' };
    }
    if (questionId.length > MAX_QUESTION_ID_LENGTH) {
      return {
        ok: false,
        code: 'invalid_answers',
        message: `题目 ID 超过 ${String(MAX_QUESTION_ID_LENGTH)} 字`,
      };
    }
    if (CONTROL_CHARS.test(questionId)) {
      return { ok: false, code: 'invalid_answers', message: '题目 ID 包含控制字符' };
    }
    if (value === '') {
      return { ok: false, code: 'invalid_answers', message: `题目 ${questionId} 的答案为空` };
    }
    if (value.length > MAX_ANSWER_LENGTH) {
      return {
        ok: false,
        code: 'invalid_answers',
        message: `题目 ${questionId} 的答案超过 ${String(MAX_ANSWER_LENGTH)} 字`,
      };
    }
    if (CONTROL_CHARS.test(value)) {
      return {
        ok: false,
        code: 'invalid_answers',
        message: `题目 ${questionId} 的答案包含控制字符`,
      };
    }
    if (answer.index !== null && (!Number.isInteger(answer.index) || answer.index <= 0)) {
      return {
        ok: false,
        code: 'invalid_answers',
        message: `题目 ${questionId} 的题号非法`,
      };
    }
    cleaned.push({ questionId, index: answer.index, answer: value });
  }
  return { ok: true, answers: cleaned };
}
