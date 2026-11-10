import { toSnippet, type NewTodo, type Todo, type TodoPriority } from '../../domain.ts';
import type { Store, TodoPatch } from '../../store/index.ts';
import { isActionable } from './parse.ts';
import type { ChaoxingAssignment } from './types.ts';

/**
 * 把解析出的作业映射成待办并入库。
 *
 * 关键规则：
 * - 新作业只导入需要用户行动的 pending / unknown；已提交、已完成、已截止跳过。
 * - 已导入的作业如果平台变成已提交/已完成，会把本地 pending 待办回写为 done，
 *   否则平台已经交过的作业会一直留在待办列表里。
 * - 默认跳过已过截止时间的作业，避免第一次同步把历史作业全部翻出来。
 * - 以 `sourceKind='chaoxing' + externalId` 去重；重复同步更新标题/详情/截止/
 *   来源链接/优先级，但不把用户点过的 done / dismissed 重新打开。
 * - 状态未知或「有截止文案但解析不出绝对时间」标 needsReview。
 */

export interface ImportChaoxingOptions {
  store: Store;
  now?: () => Date;
  /** 是否导入已经过了截止时间的未交作业，默认 false */
  includeOverdue?: boolean;
}

export interface ImportChaoxingResult {
  inserted: Todo[];
  updated: Todo[];
  /** 已有且无需改动，或并发冲突后确认已存在 */
  skipped: number;
  /** 不需要行动的：已提交/已完成/已截止、已过期 */
  ignored: number;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export function importChaoxingAssignments(
  assignments: ChaoxingAssignment[],
  options: ImportChaoxingOptions,
): ImportChaoxingResult {
  const now = options.now ?? ((): Date => new Date());
  const inserted: Todo[] = [];
  const updated: Todo[] = [];
  let skipped = 0;
  let ignored = 0;

  for (const assignment of assignments) {
    const current = now();
    const existing = options.store.findBySourceExternalId('chaoxing', assignment.externalId);

    // 已有待办先对账，再判断是否需要行动：平台已经收卷的作业要回写成本地完成。
    if (existing !== null) {
      const patch = changedFields(existing, assignment, current);
      if (assignment.status === 'submitted' || assignment.status === 'completed') {
        if (existing.status === 'pending') patch.status = 'done';
      }
      if (Object.keys(patch).length === 0) {
        skipped += 1;
        continue;
      }
      const next = options.store.updateTodo(existing.id, patch);
      if (next === null) {
        skipped += 1;
        continue;
      }
      updated.push(next);
      continue;
    }

    if (!isActionable(assignment.status)) {
      ignored += 1;
      continue;
    }
    if (!options.includeOverdue && isOverdue(assignment, current)) {
      ignored += 1;
      continue;
    }

    const todo = buildNewTodo(assignment, current);
    try {
      inserted.push(options.store.insertTodo(todo));
    } catch (error) {
      // 唯一索引兜底：另一个同步（或另一个进程）恰好在查重与插入之间写入了同一作业。
      // 这条路不是错误，确认它已存在就按跳过处理；否则把原始存储错误抛出去。
      const raced = options.store.findBySourceExternalId('chaoxing', assignment.externalId);
      if (raced !== null) {
        skipped += 1;
        continue;
      }
      throw error;
    }
  }

  return { inserted, updated, skipped, ignored };
}

function isOverdue(assignment: ChaoxingAssignment, now: Date): boolean {
  if (assignment.dueAt === null) {
    // 平台可能只给「已截止」而没有可解析的绝对时间；这仍然是历史作业。
    return (
      assignment.deadlineLabel !== null && /已截止|已过期|已结束/.test(assignment.deadlineLabel)
    );
  }
  const dueMs = Date.parse(assignment.dueAt);
  return !Number.isNaN(dueMs) && dueMs < now.getTime();
}

function buildNewTodo(assignment: ChaoxingAssignment, now: Date): NewTodo {
  return {
    title: assignment.title,
    detail: buildDetail(assignment),
    dueAt: assignment.dueAt,
    priority: priorityOf(assignment, now),
    needsReview: needsReviewFor(assignment),
    sourceKind: 'chaoxing',
    sourceExternalId: assignment.externalId,
    sourceCourseId: assignment.courseId,
    sourceCourseName: assignment.courseName,
    sourceSnippet: buildSnippet(assignment),
    sourceUrl: assignment.url,
  };
}

/**
 * 已有待办更新「平台可能改」的字段。
 *
 * - 平台不再给出可解析的截止时间时保留最后一次已知值，避免把已知信息抹掉；
 *   同时标 needsReview，提示用户核对。
 * - 不更新 status：用户在面板上点了完成/忽略，下一轮同步不能把它重新打开。
 *   平台变成已提交/已完成时由调用方单独回写 pending → done。
 */
function changedFields(
  existing: Todo,
  assignment: ChaoxingAssignment,
  now: Date,
): TodoPatch {
  const patch: TodoPatch = {};
  if (existing.title !== assignment.title) patch.title = assignment.title;

  // 平台后来给出确定的状态/截止时间时，要撤掉之前的「待确认」，
  // 否则一次解析失败会让这条待办永远带着标记。
  const needsReview = needsReviewFor(assignment);
  if (existing.needsReview !== needsReview) patch.needsReview = needsReview;

  const detail = buildDetail(assignment);
  if (existing.detail !== detail) patch.detail = detail;

  if (assignment.dueAt !== null) {
    if (existing.dueAt !== assignment.dueAt) {
      patch.dueAt = assignment.dueAt;
      // 只在截止时间变化时重算优先级，避免覆盖用户手工调整过的优先级。
      patch.priority = priorityOf(assignment, now);
    }
  } else if (existing.dueAt !== null) {
    patch.needsReview = true;
  }

  const snippet = buildSnippet(assignment);
  if (existing.sourceSnippet !== snippet) patch.sourceSnippet = snippet;
  if (existing.sourceCourseName !== assignment.courseName) {
    patch.sourceCourseName = assignment.courseName;
  }
  if (existing.sourceUrl !== assignment.url) patch.sourceUrl = assignment.url;

  return patch;
}

function needsReviewFor(assignment: ChaoxingAssignment): boolean {
  const dueUncertain =
    assignment.dueAt === null &&
    assignment.deadlineLabel !== null &&
    !/已截止|已过期|已结束/.test(assignment.deadlineLabel);
  // unknown 状态可能是平台改版；截止文案解析不出绝对时间也不猜。
  return assignment.status === 'unknown' || dueUncertain;
}

function buildDetail(assignment: ChaoxingAssignment): string | null {
  const lines: string[] = [];
  if (assignment.courseName !== null) lines.push(`课程：${assignment.courseName}`);
  if (assignment.statusLabel !== '') lines.push(`状态：${assignment.statusLabel}`);
  if (assignment.deadlineLabel !== null) lines.push(`截止：${assignment.deadlineLabel}`);
  return lines.length === 0 ? null : lines.join('\n');
}

function buildSnippet(assignment: ChaoxingAssignment): string | null {
  const parts = [assignment.statusLabel, assignment.deadlineLabel].filter(
    (part): part is string => part !== null && part !== '',
  );
  return parts.length === 0 ? null : toSnippet(parts.join(' · '));
}

function priorityOf(assignment: ChaoxingAssignment, now: Date): TodoPriority {
  if (assignment.dueAt === null) return 'normal';
  const dueMs = Date.parse(assignment.dueAt);
  if (Number.isNaN(dueMs)) return 'normal';
  // 24 小时内到期标 high；其余 normal。
  return dueMs - now.getTime() <= ONE_DAY_MS ? 'high' : 'normal';
}
