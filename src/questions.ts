/**
 * 作业题目的领域类型。
 *
 * 题目抓取（`sources/chaoxing`）与作答编排（`assignments`）共用这些形状；
 * 放在顶层是为了避免 `sources → assignments` 的反向依赖。
 */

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

export interface DraftPreviewQuestion {
  questionId: string;
  /** 手机作答页从 0 编号，对外与题目列表统一从 1 开始。 */
  index: number;
  stem: string;
  options: QuestionOption[];
  /** 填空保留每个空的位置；其他题返回已保存的答案，未填写时为空数组。 */
  answers: string[];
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
