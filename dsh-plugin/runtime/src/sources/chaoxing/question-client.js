import { requestChaoxingHtml, } from "./request.js";
export function createChaoxingQuestionClient(options) {
    const baseUrl = options.baseUrl.replace(/\/+$/, '');
    return {
        fetchQuestions(target) {
            const query = new URLSearchParams({
                workId: target.workId,
                ut: 'null',
                classId: target.classId ?? '0',
                courseId: target.courseId,
                utenc: 'null',
            });
            return requestChaoxingHtml(`${baseUrl}/api/selectWorkQuestion?${query.toString()}`, {
                session: options.session,
                fetchImpl: options.fetchImpl,
                timeoutMs: options.timeoutMs,
                userAgent: options.userAgent,
                referer: target.referer ?? `${baseUrl}/`,
                gate: options.gate,
            });
        },
    };
}
