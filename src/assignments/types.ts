import type { AssignmentQuestion } from '../questions.ts';

/**
 * 取题编排的结果类型。
 *
 * 题目本身的形状在 `src/questions.ts`；这里保留 re-export，避免调用方
 * 为了一个类型同时 import 两个模块。
 */

export type {
  AssignmentQuestion,
  QuestionOption,
  QuestionType,
} from '../questions.ts';

export type AssignmentAnswerErrorCode = 'missing_target' | 'fetch' | 'parse' | 'busy';

/**
 * 取题结果。qtaskdo 不生成答案：答案由外部 agent 通过
 * `POST /api/assignments/:id/draft` 或 `/submit` 交回来。
 */
export type AssignmentQuestionsResult =
  | { ok: true; questions: AssignmentQuestion[]; warnings: string[] }
  | { ok: false; code: AssignmentAnswerErrorCode; message: string };
