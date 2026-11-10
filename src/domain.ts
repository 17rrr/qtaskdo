/**
 * 领域类型。跨模块共用的数据结构集中在这里，避免各模块互相 import 形成环。
 */

export const TODO_STATUSES = ['pending', 'done', 'dismissed'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export const TODO_PRIORITIES = ['low', 'normal', 'high'] as const;
export type TodoPriority = (typeof TODO_PRIORITIES)[number];

/** 待办来源：学习通同步的作业，或用户手工录入。 */
export const TODO_SOURCE_KINDS = ['chaoxing', 'manual'] as const;
export type TodoSourceKind = (typeof TODO_SOURCE_KINDS)[number];

/** 一条待办。时间字段一律为带偏移的 ISO8601 字符串，可空者用 null。 */
export interface Todo {
  id: number;
  title: string;
  detail: string | null;
  dueAt: string | null;
  status: TodoStatus;
  priority: TodoPriority | null;
  /** 1 表示平台状态/截止时间不确定，需要人工复核 */
  needsReview: boolean;
  sourceKind: TodoSourceKind;
  /** 学习通作业 ID（workId / taskrefId），用于同步去重与提交定位 */
  sourceExternalId: string | null;
  /** 学习通课程 ID */
  sourceCourseId: string | null;
  /** 学习通课程名 */
  sourceCourseName: string | null;
  /** 平台状态与截止文案的截断摘要 */
  sourceSnippet: string | null;
  /** 学习通作业页面链接 */
  sourceUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 新建待办的输入。id 与时间戳由仓储生成。 */
export interface NewTodo {
  title: string;
  detail: string | null;
  dueAt: string | null;
  priority: TodoPriority | null;
  needsReview: boolean;
  sourceKind: TodoSourceKind;
  sourceExternalId: string | null;
  sourceCourseId: string | null;
  sourceCourseName: string | null;
  sourceSnippet: string | null;
  sourceUrl: string | null;
}

export const MAX_SNIPPET_LENGTH = 200;

/** 把原话压成单行并截断到 200 字，作为来源摘要。 */
export function toSnippet(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_SNIPPET_LENGTH) return flat;
  return flat.slice(0, MAX_SNIPPET_LENGTH);
}
