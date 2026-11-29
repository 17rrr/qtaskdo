import { planAssignmentWrites } from "../assignments/action-policy.js";
export const UNCONFIGURED_WRITE = {
    allowed: false, code: 'chaoxing_not_configured', message: '学习通服务未初始化，请先配置账号。',
};
function publicAction(plan, available) {
    if (!available)
        return UNCONFIGURED_WRITE;
    // 允许时不对外输出内部定位参数；发布的是可用性快照，不是写入授权。
    return plan.allowed ? { allowed: true } : { allowed: false, code: plan.code, message: plan.message };
}
export function assignmentView(assignment, deps) {
    const { draft, submit } = planAssignmentWrites(assignment);
    return { ...assignment, actions: {
            draft: publicAction(draft, deps.assignmentsDraft != null),
            submit: publicAction(submit, deps.assignmentsSubmit != null),
        } };
}
