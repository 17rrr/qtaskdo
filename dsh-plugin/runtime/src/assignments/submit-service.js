import { normalizeSubmissionAnswers, } from "./submission-answers.js";
import { createSubmissionLock, SUBMISSION_BUSY } from "./submission-lock.js";
import { planAssignmentWrites } from "./action-policy.js";
export function createSubmitSubmissionService(options) {
    const lock = options.lock ?? createSubmissionLock();
    return {
        async submit(assignment, answers) {
            const plan = planAssignmentWrites(assignment).submit;
            if (!plan.allowed)
                return { ok: false, code: plan.code, message: plan.message };
            const cleaned = normalizeSubmissionAnswers(answers, '提交');
            if (!cleaned.ok) {
                return { ok: false, code: cleaned.code, message: cleaned.message };
            }
            if (!lock.tryAcquire(assignment.id))
                return SUBMISSION_BUSY;
            try {
                const result = await options.submitClient.submit(plan.target, cleaned.answers);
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
                    options.onSubmitted?.(assignment.id);
                }
                catch (error) {
                    // 学习通已经接受了提交；本地状态回写失败只能警告，不能伪装成提交失败
                    // 让用户重试。
                    warnings.push(`提交成功，但本地作业状态更新失败：${error instanceof Error ? error.message : String(error)}`);
                }
                return {
                    ok: true,
                    submitted: result.submitted,
                    failed: [],
                    rejected: [],
                    warnings,
                    message: `已正式提交 ${String(result.submitted)} 道题`,
                };
            }
            finally {
                lock.release(assignment.id);
            }
        },
    };
}
