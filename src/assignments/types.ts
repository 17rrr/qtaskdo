/** 作业题目的领域类型。 */

export type QuestionType =
  | 'single_choice'
  | 'multiple_choice'
  | 'true_false'
  | 'fill_blank'
  | 'short_answer'
  | 'unknown';

export interface QuestionOption {
  /** A/B/C/D... */
  label: string;
  text: string;
}

export interface AssignmentQuestion {
  /** 作业内稳定标识；用于把答案对回题目 */
  externalId: string;
  /** 1-based 展示序号 */
  index: number;
  type: QuestionType;
  /** 服务端给出的原始题型文案，如「单选题」；没有则为 null */
  typeLabel: string | null;
  stem: string;
  options: QuestionOption[];
  /** 题目里的图片地址；文本 agent 读不到时只作为提示 */
  images: string[];
}

export type AssignmentAnswerErrorCode = 'missing_target' | 'fetch' | 'parse' | 'busy';

/**
 * 取题结果。qtaskdo 不生成答案：答案由外部 agent 通过
 * `POST /api/assignments/:id/draft` 或 `/submit` 交回来。
 */
export type AssignmentQuestionsResult =
  | { ok: true; questions: AssignmentQuestion[]; warnings: string[] }
  | { ok: false; code: AssignmentAnswerErrorCode; message: string };
