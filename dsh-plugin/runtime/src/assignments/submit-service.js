import { normalizeSubmissionAnswers, } from "./submission-answers.js";
import { createSubmissionLock } from "./submission-lock.js";
import { buildSubmissionTarget } from "./service.js";
export function createSubmitSubmissionService(options) {
    const lock = options.lock ?? createSubmissionLock();
    return {
        async submit(assignment, answers) {
            // 学习通允许多次提交；done 只代表上一次提交成功，不能因此禁止再次提交。
            // dismissed 是用户明确忽略，才拒绝。
            if (assignment.status === 'dismissed') {
                return {
                    ok: false,
                    code: 'not_submittable',
                    message: '已忽略的作业不能正式提交；如需提交请先把作业恢复为待办状态',
                };
            }
            const target = buildSubmissionTarget(assignment);
            if (target === null || assignment.url === null) {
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
            if (!lock.tryAcquire(assignment.id)) {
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
