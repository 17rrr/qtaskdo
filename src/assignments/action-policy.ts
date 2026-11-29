import type { Assignment } from '../domain.ts';
import { buildSubmissionTarget, type ChaoxingSubmissionTarget } from './targets.ts';

type Denial<C extends string> = { allowed: false; code: C; message: string };
type WritePlan<T, C extends string> = { allowed: true; target: T } | Denial<C | 'missing_target'>;

interface AssignmentWritePlans {
  draft: WritePlan<ChaoxingSubmissionTarget & { entryUrl: string }, 'not_savable'>;
  submit: WritePlan<ChaoxingSubmissionTarget, 'not_submittable'>;
}

/**
 * 同一份作业先决定能否写、写到哪里；草稿与正式提交的执行流程仍分开。
 * 此处只决定稳定前置条件，答案完整性、在途锁与人工确认必须在写入时另行验证。
 */
export function planAssignmentWrites(assignment: Assignment): AssignmentWritePlans {
  const target = buildSubmissionTarget(assignment);
  const entryUrl = assignment.url;
  const draft: AssignmentWritePlans['draft'] = assignment.status !== 'pending'
    ? { allowed: false, code: 'not_savable', message: '只有待办状态的作业可以保存草稿' }
    : target !== null && entryUrl
      ? { allowed: true, target: { ...target, entryUrl } }
      : { allowed: false, code: 'missing_target', message: '这条作业缺少 workId / courseId / 作业链接，无法保存草稿' };

  // 学习通允许重新提交已完成的作业；重新提交仍须人确认，已忽略的作业则禁止。
  const submit: AssignmentWritePlans['submit'] = assignment.status === 'dismissed'
    ? { allowed: false, code: 'not_submittable', message: '已忽略的作业不能正式提交；如需提交请先把作业恢复为待办状态' }
    : target !== null && entryUrl
      ? { allowed: true, target }
      : { allowed: false, code: 'missing_target', message: '这条作业缺少 workId / courseId / 作业链接，无法正式提交' };
  return { draft, submit };
}
