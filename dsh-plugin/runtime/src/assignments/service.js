import { parseQuestionPage } from "../sources/chaoxing/question-parse.js";
export function createAssignmentQuestionService(options) {
    const inFlight = new Set();
    async function fetchQuestionsOnce(assignment) {
        const target = buildQuestionTarget(assignment);
        const desktop = options.desktopQuestionClient ?? null;
        const desktopWorkId = desktop === null ? null : desktopWorkIdOf(assignment);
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
            desktopWorkId !== null &&
            (target === null || primaryError?.kind === 'parse')) {
            const fetched = await desktop.fetchWorkHtml(desktopWorkId);
            if (fetched.ok)
                html = fetched.html;
            else
                primaryError = fetched.error;
        }
        if (html === null) {
            if (target === null && (desktop === null || desktopWorkId === null)) {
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
export function buildQuestionTarget(assignment) {
    const courseId = digitsOf(assignment.courseId);
    const urlWorkId = queryValue(assignment.url, 'workId');
    // 部分作业链接只有 taskrefId，没有 workId。externalId 此时存的是
    // taskrefId，不能当作 workId 去查题目，否则会拿到别的作业/空页面。
    const taskrefId = queryValue(assignment.url, 'taskrefId');
    const workId = urlWorkId ?? (taskrefId === null ? digitsOf(assignment.externalId) : null);
    if (courseId === null || workId === null)
        return null;
    return {
        workId,
        courseId,
        classId: queryValue(assignment.url, 'classId') ??
            queryValue(assignment.url, 'clazzId') ??
            queryValue(assignment.url, 'clazzid'),
        referer: safeReferer(assignment.url),
    };
}
/**
 * 正式提交需要的是「收件箱入口 ID」，不是 selectWorkQuestion 的 workId。
 * taskrefId 作业的 externalId 就是 taskrefId，普通作业优先用链接里的 workId。
 */
export function buildSubmissionTarget(assignment) {
    const workId = desktopWorkIdOf(assignment);
    const courseId = digitsOf(assignment.courseId);
    if (workId === null || courseId === null)
        return null;
    return {
        workId,
        courseId,
        classId: queryValue(assignment.url, 'classId') ??
            queryValue(assignment.url, 'clazzId') ??
            queryValue(assignment.url, 'clazzid'),
    };
}
/** 电脑端收件箱用 taskrefId 找入口；普通作业退回 workId。 */
function desktopWorkIdOf(assignment) {
    return (queryValue(assignment.url, 'taskrefId') ??
        queryValue(assignment.url, 'workId') ??
        digitsOf(assignment.externalId));
}
function digitsOf(value) {
    if (value === null)
        return null;
    const trimmed = value.trim();
    return /^\d+$/.test(trimmed) ? trimmed : null;
}
function queryValue(url, name) {
    if (url === null)
        return null;
    try {
        const value = new URL(url).searchParams.get(name);
        if (value === null || !/^\d+$/.test(value))
            return null;
        return value;
    }
    catch {
        return null;
    }
}
function safeReferer(url) {
    if (url === null)
        return null;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
            return null;
        const host = parsed.hostname.toLowerCase();
        if (host !== 'chaoxing.com' && !host.endsWith('.chaoxing.com'))
            return null;
        return parsed.toString();
    }
    catch {
        return null;
    }
}
