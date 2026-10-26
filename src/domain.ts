/**
 * 领域类型。跨模块共用的数据结构集中在这里，避免各模块互相 import 形成环。
 */

export const TODO_STATUSES = ['pending', 'done', 'dismissed'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

export const TODO_PRIORITIES = ['low', 'normal', 'high'] as const;
export type TodoPriority = (typeof TODO_PRIORITIES)[number];

/** 一条待办。时间字段一律为带偏移的 ISO8601 字符串，可空者用 null。 */
export interface Todo {
  id: number;
  title: string;
  detail: string | null;
  dueAt: string | null;
  status: TodoStatus;
  priority: TodoPriority | null;
  /** 1 表示未经 AI 确认，需要人工复核 */
  needsReview: boolean;
  sourceGroupId: string | null;
  sourceSenderId: string | null;
  sourceSenderName: string | null;
  sourceMessageId: string | null;
  /** 原话截断摘要，最多 200 字 —— 不长期保存他人消息正文 */
  sourceSnippet: string | null;
  aiConfidence: number | null;
  notifiedAt: string | null;
  dueNotifiedAt: string | null;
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
  sourceGroupId: string | null;
  sourceSenderId: string | null;
  sourceSenderName: string | null;
  sourceMessageId: string | null;
  sourceSnippet: string | null;
  aiConfidence: number | null;
}

/** 关注群。里程碑 2 由配置写入，watched 恒为 1。 */
export interface WatchedGroup {
  groupId: string;
  name: string | null;
  watched: boolean;
  createdAt: string;
}

export interface BotContact {
  openid: string;
  userId: string | null;
  lastSeenAt: string | null;
}

export const MAX_SNIPPET_LENGTH = 200;

/** 把原话压成单行并截断到 200 字，作为来源摘要。 */
export function toSnippet(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_SNIPPET_LENGTH) return flat;
  return flat.slice(0, MAX_SNIPPET_LENGTH);
}
