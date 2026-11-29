import { normalizeSubmissionAnswers, } from "./submission-answers.js";
import { createSubmissionLock, SUBMISSION_BUSY } from "./submission-lock.js";
import { planAssignmentWrites } from "./action-policy.js";
export function createDraftSubmissionService(options) {
    const lock = options.lock ?? createSubmissionLock();
    return {
        async preview(assignment) {
            const plan = planAssignmentWrites(assignment).draft;
            if (!plan.allowed) {
                return plan.code === 'not_savable'
                    ? { ok: false, code: 'not_pending', message: '只有待办作业可以预览未提交的草稿' }
                    : { ok: false, code: 'missing_target', message: '缺少作业标识、课程或链接，无法读取学习通草稿' };
            }
            if (!lock.tryAcquire(assignment.id))
                return SUBMISSION_BUSY;
            try {
                const result = await options.draftClient.preview(plan.target);
                return result.ok ? result : { ok: false, code: 'upstream', message: result.error.message };
            }
            finally {
                lock.release(assignment.id);
            }
        },
        async save(assignment, answers) {
            const plan = planAssignmentWrites(assignment).draft;
            if (!plan.allowed)
                return { ok: false, code: plan.code, message: plan.message };
            const cleaned = normalizeSubmissionAnswers(answers, '保存');
            if (!cleaned.ok) {
                return { ok: false, code: cleaned.code, message: cleaned.message };
            }
            if (!lock.tryAcquire(assignment.id))
                return SUBMISSION_BUSY;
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
            }
            finally {
                lock.release(assignment.id);
            }
        },
    };
}
function draftMessage(result) {
    const parts = [`已保存 ${String(result.saved)} 道题到学习通草稿`];
    if (result.rejected.length > 0)
        parts.push(`${String(result.rejected.length)} 道被拒绝`);
    if (result.failed.length > 0)
        parts.push(`${String(result.failed.length)} 道保存失败`);
    return parts.join('；');
}
