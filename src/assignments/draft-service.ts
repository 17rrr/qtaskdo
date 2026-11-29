import type { Assignment } from '../domain.ts';
import type { DraftPreviewQuestion } from '../questions.ts';
import type {
  ChaoxingDraftClient,
  ChaoxingDraftResult,
  DraftSaveIssue,
} from '../sources/chaoxing/homework-draft.ts';
import {
  normalizeSubmissionAnswers,
  type SubmissionAnswer,
} from './submission-answers.ts';
import { createSubmissionLock, SUBMISSION_BUSY, type SubmissionLock } from './submission-lock.ts';
import { planAssignmentWrites } from './action-policy.ts';

/**
 * 「人工确认后保存到学习通草稿」的编排层。
 *
 * 不正式提交：只把答案交给 ChaoxingDraftClient，由它构造 tempSave=true 表单。
 * API 层还要求 confirm=true；服务层只负责校验答案形状与调用客户端。
 */

export type DraftSubmissionAnswer = SubmissionAnswer;

export type DraftSubmissionErrorCode =
  | 'missing_target'
  | 'no_answers'
  | 'invalid_answers'
  | 'not_savable'
  | 'busy'
  | 'upstream';

export type DraftSubmissionResult =
  | {
      ok: true;
      saved: number;
      failed: DraftSaveIssue[];
      rejected: DraftSaveIssue[];
      warnings: string[];
      message: string;
    }
  | { ok: false; code: DraftSubmissionErrorCode; message: string };

export type DraftPreviewResult =
  | { ok: true; questions: DraftPreviewQuestion[] }
  | { ok: false; code: 'not_pending' | 'missing_target' | 'busy' | 'upstream'; message: string };

export interface DraftSubmissionService {
  preview(assignment: Assignment): Promise<DraftPreviewResult>;
  save(assignment: Assignment, answers: DraftSubmissionAnswer[]): Promise<DraftSubmissionResult>;
}

export interface DraftSubmissionServiceOptions {
  draftClient: ChaoxingDraftClient;
  /** 与正式提交服务共用同一个锁；不传则本服务单独加锁 */
  lock?: SubmissionLock;
}

export function createDraftSubmissionService(
  options: DraftSubmissionServiceOptions,
): DraftSubmissionService {
  const lock = options.lock ?? createSubmissionLock();

  return {
    async preview(assignment): Promise<DraftPreviewResult> {
      const plan = planAssignmentWrites(assignment).draft;
      if (!plan.allowed) {
        return plan.code === 'not_savable'
          ? { ok: false, code: 'not_pending', message: '只有待办作业可以预览未提交的草稿' }
          : { ok: false, code: 'missing_target', message: '缺少作业标识、课程或链接，无法读取学习通草稿' };
      }
      if (!lock.tryAcquire(assignment.id)) return SUBMISSION_BUSY;
      try {
        const result = await options.draftClient.preview(plan.target);
        return result.ok ? result : { ok: false, code: 'upstream', message: result.error.message };
      } finally {
        lock.release(assignment.id);
      }
    },

    async save(assignment, answers): Promise<DraftSubmissionResult> {
      const plan = planAssignmentWrites(assignment).draft;
      if (!plan.allowed) return { ok: false, code: plan.code, message: plan.message };

      const cleaned = normalizeSubmissionAnswers(answers, '保存');
      if (!cleaned.ok) {
        return { ok: false, code: cleaned.code, message: cleaned.message };
      }

      if (!lock.tryAcquire(assignment.id)) return SUBMISSION_BUSY;
      try {
        const result = await options.draftClient.save(plan.target, cleaned.answers);
        if (!result.ok) {
          return { ok: false, code: 'upstream', message: result.error.message };
        }
        return {
          ok: true,
          saved: result.saved,
          failed: result.failed,
          rejected: result.rejected,
          warnings: result.warnings,
          message: draftMessage(result),
        };
      } finally {
        lock.release(assignment.id);
      }
    },
  };
}

function draftMessage(result: Extract<ChaoxingDraftResult, { ok: true }>): string {
  const parts = [`已保存 ${String(result.saved)} 道题到学习通草稿`];
  if (result.rejected.length > 0) parts.push(`${String(result.rejected.length)} 道被拒绝`);
  if (result.failed.length > 0) parts.push(`${String(result.failed.length)} 道保存失败`);
  return parts.join('；');
}
