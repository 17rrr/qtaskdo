/** 作业题目与 AI 答案草稿的领域类型。 */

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
  /** 作业内稳定标识；用于把 AI 返回的答案对回题目 */
  externalId: string;
  /** 1-based 展示序号 */
  index: number;
  type: QuestionType;
  /** 服务端给出的原始题型文案，如「单选题」；没有则为 null */
  typeLabel: string | null;
  stem: string;
  options: QuestionOption[];
  /** 题目里的图片地址；当前文本模型不能读图，只作为提示 */
  images: string[];
}

export interface AnswerDraft {
  questionExternalId: string;
  /** 单选 A；多选 A,C；判断 对/错；填空/简答为文字 */
  answer: string;
  explanation: string | null;
  /** 0..1；模型自评，低置信度必须人工核对 */
  confidence: number;
  model: string;
}

/** 一次「抓题 + 作答」给面板的视图。 */
export interface AssignmentAnswerView {
  questions: AssignmentQuestion[];
  drafts: AnswerDraft[];
  warnings: string[];
  aiEnabled: boolean;
  model: string | null;
  /** AI 调用失败时的可读原因；题目仍然返回，便于人工作答 */
  aiError: string | null;
}

export type AssignmentAnswerErrorCode =
  | 'not_chaoxing'
  | 'missing_target'
  | 'fetch'
  | 'parse'
  | 'busy';

export type AnswerAssignmentResult =
  | ({ ok: true } & AssignmentAnswerView)
  | { ok: false; code: AssignmentAnswerErrorCode; message: string };

/** 模式 B：只取题目，不调用服务端 AI；答案由外部 agent 自己生成。 */
export type AssignmentQuestionsResult =
  | { ok: true; questions: AssignmentQuestion[]; warnings: string[] }
  | { ok: false; code: AssignmentAnswerErrorCode; message: string };
