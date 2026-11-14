import { requestChaoxingHtml, } from "./request.js";
export function createChaoxingClient(options) {
    const baseUrl = options.baseUrl.replace(/\/+$/, '');
    const endpoint = `${baseUrl}/work/stu-work?ut=s`;
    return {
        fetchHomeworkHtml() {
            return requestChaoxingHtml(endpoint, {
                session: options.session,
                fetchImpl: options.fetchImpl,
                timeoutMs: options.timeoutMs,
                userAgent: options.userAgent,
                referer: `${baseUrl}/`,
                gate: options.gate,
            });
        },
    };
}
