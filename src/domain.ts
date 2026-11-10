/**
 * 领域类型。跨模块共用的数据结构集中在这里，避免各模块互相 import 形成环。
 *
 * 当前产品只同步学习通作业，因此领域模型里不再有「来源类型」这一层：
 * 每一条记录都是一份学习通作业。
 */

export const ASSIGNMENT_STATUSES = ['pending', 'done', 'dismissed'] as const;
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number];

export const ASSIGNMENT_PRIORITIES = ['low', 'normal', 'high'] as const;
export type AssignmentPriority = (typeof ASSIGNMENT_PRIORITIES)[number];

/** 一份学习通作业。时间字段一律为带偏移的 ISO8601 字符串，可空者用 null。 */
export interface Assignment {
  id: number;
  title: string;
  detail: string | null;
  dueAt: string | null;
  status: AssignmentStatus;
  priority: AssignmentPriority | null;
  /** true 表示平台状态/截止时间不确定，需要人工复核 */
  needsReview: boolean;
  /** 学习通作业 ID（workId / taskrefId），用于同步去重与提交定位 */
  externalId: string;
  courseId: string | null;
  courseName: string | null;
  /** 平台状态与截止文案的截断摘要 */
  summary: string | null;
  /** 学习通作业页面链接 */
  url: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 新建作业的输入。id 与时间戳由仓储生成。 */
export interface NewAssignment {
  title: string;
  detail: string | null;
  dueAt: string | null;
  priority: AssignmentPriority | null;
  needsReview: boolean;
  externalId: string;
  courseId: string | null;
  courseName: string | null;
  summary: string | null;
  url: string | null;
}

export const MAX_SUMMARY_LENGTH = 200;

/** 把平台文案压成单行并截断到 200 字，作为来源摘要。 */
export function toSummary(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_SUMMARY_LENGTH) return flat;
  return flat.slice(0, MAX_SUMMARY_LENGTH);
}
