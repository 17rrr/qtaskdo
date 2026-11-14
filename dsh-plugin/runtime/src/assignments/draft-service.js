import { normalizeSubmissionAnswers, } from "./submission-answers.js";
import { createSubmissionLock } from "./submission-lock.js";
import { buildSubmissionTarget } from "./service.js";
export function createDraftSubmissionService(options) {
    const lock = options.lock ?? createSubmissionLock();
    return {
        async save(assignment, answers) {
            if (assignment.status !== 'pending') {
                return {
                    ok: false,
                    code: 'not_savable',
                    message: '只有待办状态的作业可以保存草稿；已完成/已忽略的作业请到学习通网页处理',
                };
            }
            // taskrefId 作业没有 workId；草稿客户端需要的是收件箱入口 ID。
            const target = buildSubmissionTarget(assignment);
            if (target === null || assignment.url === null) {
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
            if (!lock.tryAcquire(assignment.id)) {
                return { ok: false, code: 'busy', message: '正在保存草稿或提交，请稍候再试' };
            }
            try {
                const result = await options.draftClient.save({
                    workId: target.workId,
                    courseId: target.courseId,
                    classId: target.classId,
                    entryUrl: assignment.url,
                }, cleaned.answers);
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
