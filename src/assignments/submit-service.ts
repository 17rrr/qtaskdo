import type { Todo } from '../domain.ts';
import type { ChaoxingSubmitClient } from '../sources/chaoxing/homework-submit.ts';
import type { SubmitMappingIssue } from '../sources/chaoxing/homework-submit-page.ts';
import {
  normalizeSubmissionAnswers,
  type SubmissionAnswer,
} from './submission-answers.ts';
import { createSubmissionLock, type SubmissionLock } from './submission-lock.ts';
import { buildSubmissionTarget } from './service.ts';

/**
 * 「人工确认后正式提交学习通作业」的编排层。
 *
 * 与草稿保存分开：这里只调用正式提交客户端，客户端只会写 pyFlag=3。
 * API 层还要求 confirm=true；服务层负责校验答案形状、题号匹配和并发保护。
 * 任何一题缺少答案都会整单拒绝，不提交部分为空的作业。
 */

export type SubmitSubmissionAnswer = SubmissionAnswer;

export type SubmitSubmissionErrorCode =
  | 'not_chaoxing'
  | 'missing_target'
  | 'no_answers'
  | 'invalid_answers'
  | 'incomplete'
  | 'not_submittable'
  | 'busy'
  | 'unknown'
  | 'upstream';

export type SubmitSubmissionResult =
  | {
      ok: true;
      submitted: number;
      failed: SubmitMappingIssue[];
      rejected: SubmitMappingIssue[];
      warnings: string[];
      message: string;
    }
  | {
      ok: false;
      code: SubmitSubmissionErrorCode;
      message: string;
      issues?: SubmitMappingIssue[];
    };

export interface SubmitSubmissionService {
  submit(todo: Todo, answers: SubmitSubmissionAnswer[]): Promise<SubmitSubmissionResult>;
}

export interface SubmitSubmissionServiceOptions {
  submitClient: ChaoxingSubmitClient;
  /** 与草稿保存服务共用同一个锁；不传则本服务单独加锁 */
  lock?: SubmissionLock;
  /** 学习通明确返回成功后调用；用于把本地待办标完成，避免重复提交 */
  onSubmitted?: (todoId: number) => void;
}

export function createSubmitSubmissionService(
  options: SubmitSubmissionServiceOptions,
): SubmitSubmissionService {
  const lock = options.lock ?? createSubmissionLock();

  return {
    async submit(todo, answers): Promise<SubmitSubmissionResult> {
      if (todo.sourceKind !== 'chaoxing') {
        return { ok: false, code: 'not_chaoxing', message: '只有学习通作业支持正式提交' };
      }
      // 学习通允许多次提交；done 只代表上一次提交成功，不能因此禁止再次提交。
      // dismissed 是用户明确忽略，才拒绝。
      if (todo.status === 'dismissed') {
        return {
          ok: false,
          code: 'not_submittable',
          message: '已忽略的作业不能正式提交；如需提交请先把待办恢复为待办状态',
        };
      }

      const target = buildSubmissionTarget(todo);
      if (target === null || todo.sourceUrl === null) {
        return {
          ok: false,
          code: 'missing_target',
          message: '这条作业缺少 workId / courseId / 作业链接，无法正式提交',
        };
      }

      const cleaned = normalizeSubmissionAnswers(answers, '提交');
      if (!cleaned.ok) {
        return { ok: false, code: cleaned.code, message: cleaned.message };
      }

      if (!lock.tryAcquire(todo.id)) {
        return { ok: false, code: 'busy', message: '正在保存草稿或提交，请稍候再试' };
      }
      try {
        const result = await options.submitClient.submit(target, cleaned.answers);
        if (!result.ok) {
          if (result.issues !== undefined) {
            return {
              ok: false,
              code: 'incomplete',
              message: result.error.message,
              issues: result.issues,
            };
          }
          if (result.error.kind === 'unknown') {
            return { ok: false, code: 'unknown', message: result.error.message };
          }
          return { ok: false, code: 'upstream', message: result.error.message };
        }
        const warnings = [...result.warnings];
        try {
          options.onSubmitted?.(todo.id);
        } catch (error) {
          // 学习通已经接受了提交；本地状态回写失败只能警告，不能伪装成提交失败
          // 让用户重试。
          warnings.push(
            `提交成功，但本地待办状态更新失败：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return {
          ok: true,
          submitted: result.submitted,
          failed: [],
          rejected: [],
          warnings,
          message: `已正式提交 ${String(result.submitted)} 道题`,
        };
      } finally {
        lock.release(todo.id);
      }
    },
  };
}
