import type { Assignment } from '../domain.ts';
import { planAssignmentWrites } from '../assignments/action-policy.ts';
import type { ApiDeps } from './api-types.ts';

export const UNCONFIGURED_WRITE = {
  allowed: false, code: 'chaoxing_not_configured', message: '学习通服务未初始化，请先配置账号。',
} as const;

function publicAction(plan: { allowed: true } | { allowed: false; code: string; message: string }, available: boolean) {
  if (!available) return UNCONFIGURED_WRITE;
  // 允许时不对外输出内部定位参数；发布的是可用性快照，不是写入授权。
  return plan.allowed ? { allowed: true } as const : { allowed: false, code: plan.code, message: plan.message } as const;
}

export function assignmentView(assignment: Assignment, deps: ApiDeps) {
  const { draft, submit } = planAssignmentWrites(assignment);
  return { ...assignment, actions: {
    draft: publicAction(draft, deps.assignmentsDraft != null),
    submit: publicAction(submit, deps.assignmentsSubmit != null),
  } };
}
