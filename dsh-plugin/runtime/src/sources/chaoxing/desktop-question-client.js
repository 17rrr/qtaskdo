import { requestChaoxingHtml, } from "./request.js";
export function createChaoxingDesktopQuestionClient(options) {
    return {
        async fetchWorkHtml(workId) {
            const found = await options.inbox.findWorkEntry(workId);
            if (!found.ok)
                return found;
            return requestChaoxingHtml(found.entry.url, {
                session: options.session,
                fetchImpl: options.fetchImpl,
                timeoutMs: options.timeoutMs,
                userAgent: options.userAgent,
                gate: options.gate,
                followRedirects: true,
                referer: 'https://i.chaoxing.com/',
            });
        },
    };
}
