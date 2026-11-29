import { parseQuestionPage } from "../sources/chaoxing/question-parse.js";
import { resolveAssignmentTargets } from "./targets.js";
export { buildQuestionTarget, buildSubmissionTarget } from "./targets.js";
export function createAssignmentQuestionService(options) {
    const inFlight = new Set();
    async function fetchQuestionsOnce(assignment) {
        const { question: target, inboxEntryId } = resolveAssignmentTargets(assignment);
        const desktop = options.desktopQuestionClient ?? null;
        let html = null;
        let primaryError = null;
        if (target !== null) {
            const fetched = await options.questionClient.fetchQuestions(target);
            if (fetched.ok)
                html = fetched.html;
            else
                primaryError = fetched.error;
        }
        // selectWorkQuestion 不认 taskrefId；这类作业走收件箱里的电脑端入口。
        // 普通作业只在题目接口明确返回解析错误时降级，避免网络抖动触发双请求。
        if (html === null &&
            desktop !== null &&
            inboxEntryId !== null &&
            (target === null || primaryError?.kind === 'parse')) {
            const fetched = await desktop.fetchWorkHtml(inboxEntryId);
            if (fetched.ok)
                html = fetched.html;
            else
                primaryError = fetched.error;
        }
        if (html === null) {
            if (target === null && (desktop === null || inboxEntryId === null)) {
                return {
                    ok: false,
                    code: 'missing_target',
                    message: '这条作业缺少 workId / taskrefId，无法定位题目',
                };
            }
            return {
                ok: false,
                code: 'fetch',
                message: primaryError?.message ?? '无法获取学习通题目',
            };
        }
        const parsed = parseQuestionPage(html, { baseUrl: options.baseUrl });
        if (!parsed.ok) {
            return { ok: false, code: 'parse', message: parsed.error.message };
        }
        return { ok: true, questions: parsed.questions, warnings: parsed.warnings };
    }
    return {
        questions(assignment) {
            // 同一道作业同时只允许一个取题请求：学习通有风控，重复请求既浪费
            // 又容易触发验证码。
            if (inFlight.has(assignment.id)) {
                return Promise.resolve({
                    ok: false,
                    code: 'busy',
                    message: '正在获取题目，请稍候再试',
                });
            }
            inFlight.add(assignment.id);
            return fetchQuestionsOnce(assignment).finally(() => {
                inFlight.delete(assignment.id);
            });
        },
    };
}
