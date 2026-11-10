import type { Todo } from '../domain.ts';
import type {
  ChaoxingDraftClient,
  ChaoxingDraftResult,
  DraftSaveIssue,
} from '../sources/chaoxing/homework-draft.ts';
import {
  normalizeSubmissionAnswers,
  type SubmissionAnswer,
} from './submission-answers.ts';
import { createSubmissionLock, type SubmissionLock } from './submission-lock.ts';
import { buildSubmissionTarget } from './service.ts';

/**
 * 「人工确认后保存到学习通草稿」的编排层。
 *
 * 不正式提交：只把答案交给 ChaoxingDraftClient，由它构造 tempSave=true 表单。
 * API 层还要求 confirm=true；服务层只负责校验答案形状与调用客户端。
 */

export type DraftSubmissionAnswer = SubmissionAnswer;

export type DraftSubmissionErrorCode =
  | 'not_chaoxing'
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

export interface DraftSubmissionService {
  save(todo: Todo, answers: DraftSubmissionAnswer[]): Promise<DraftSubmissionResult>;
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
    async save(todo, answers): Promise<DraftSubmissionResult> {
      if (todo.sourceKind !== 'chaoxing') {
        return { ok: false, code: 'not_chaoxing', message: '只有学习通作业支持保存草稿' };
      }
      if (todo.status !== 'pending') {
        return {
          ok: false,
          code: 'not_savable',
          message: '只有待办状态的作业可以保存草稿；已完成/已忽略的作业请到学习通网页处理',
        };
      }

      // taskrefId 作业没有 workId；草稿客户端需要的是收件箱入口 ID。
      const target = buildSubmissionTarget(todo);
      if (target === null || todo.sourceUrl === null) {
        return {
          ok: false,
          code: 'missing_target',
          message: '这条作业缺少 workId / courseId / 作业链接，无法保存草稿',
        };
      }

      const cleaned = normalizeSubmissionAnswers(answers, '保存');
      if (!cleaned.ok) {
        return { ok: false, code: cleaned.code, message: cleaned.message };
      }

      if (!lock.tryAcquire(todo.id)) {
        return { ok: false, code: 'busy', message: '正在保存草稿或提交，请稍候再试' };
      }
      try {
        const result = await options.draftClient.save(
          {
            workId: target.workId,
            courseId: target.courseId,
            classId: target.classId,
            entryUrl: todo.sourceUrl,
          },
          cleaned.answers,
        );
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
        lock.release(todo.id);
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
