/**
 * 同一份作业的草稿和正式提交共用锁。手机端逐题读写，预览与保存并发
 * 会把不同时间的答案拼在一起；草稿与正式提交并发则可能覆盖已提交的作业。
 */

export const SUBMISSION_BUSY = {
  ok: false, code: 'busy', message: '正在读取草稿、保存草稿或提交作业，请稍候再试',
} as const;

export interface SubmissionLock {
  tryAcquire(assignmentId: number): boolean;
  release(assignmentId: number): void;
}

export function createSubmissionLock(): SubmissionLock {
  const active = new Set<number>();
  return {
    tryAcquire(assignmentId) {
      if (active.has(assignmentId)) return false;
      active.add(assignmentId);
      return true;
    },
    release(assignmentId) {
      active.delete(assignmentId);
    },
  };
}
