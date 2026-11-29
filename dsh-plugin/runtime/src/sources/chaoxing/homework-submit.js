import { parseFormStatus } from "./form-response.js";
import { isTrustedHomeworkUrl } from "./homework-page.js";
import { buildDesktopSubmitForm, parseDesktopSubmitPage, } from "./homework-submit-page.js";
import { postChaoxingForm, requestChaoxingHtml, } from "./request.js";
/**
 * 学习通作业「正式提交」客户端。
 *
 * 只走电脑端作答页：
 *   收件箱入口 → /mooc-ans/mooc2/work/dowork → POST addStudentWorkNewWeb
 *
 * 与 homework-draft.ts 的草稿保存完全分开：本模块只写 `pyFlag=3`，
 * 不构造、也不接受 `tempSave` 草稿表单。调用方必须先取得用户确认。
 */
const DEFAULT_BASE_URL = 'https://mooc1.chaoxing.com';
const SUBMIT_ACTION_PATH = '/mooc-ans/work/addStudentWorkNewWeb';
export function createChaoxingSubmitClient(options) {
    const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    return {
        async submit(target, answers) {
            if (answers.length === 0) {
                return { ok: false, error: { kind: 'parse', message: '没有可提交的答案' } };
            }
            const found = await options.inbox.findWorkEntry(target.workId);
            if (!found.ok)
                return found;
            const page = await requestChaoxingHtml(found.entry.url, {
                session: options.session,
                fetchImpl: options.fetchImpl,
                timeoutMs: options.timeoutMs,
                userAgent: options.userAgent,
                gate: options.gate,
                followRedirects: true,
                referer: `${baseUrl}/`,
            });
            if (!page.ok)
                return page;
            let pageUrl;
            try {
                pageUrl = new URL(page.url);
            }
            catch {
                return {
                    ok: false,
                    error: { kind: 'parse', message: '学习通答题页地址无法解析，已停止提交' },
                };
            }
            if (!isTrustedHomeworkUrl(pageUrl, baseUrl)) {
                return {
                    ok: false,
                    error: { kind: 'parse', message: '学习通跳转到非受信任地址，已停止提交' },
                };
            }
            const parsed = parseDesktopSubmitPage(page.html);
            if (parsed === null) {
                return {
                    ok: false,
                    error: {
                        kind: 'parse',
                        message: '电脑端答题页里没有找到提交表单；请确认作业已开始且页面结构未变化',
                    },
                };
            }
            const pageCourseId = parsed.fields.courseId ?? '';
            if (pageCourseId === '') {
                return {
                    ok: false,
                    error: {
                        kind: 'parse',
                        message: '答题页缺少 courseId，无法确认作业归属，拒绝提交',
                    },
                };
            }
            if (pageCourseId !== target.courseId) {
                return {
                    ok: false,
                    error: {
                        kind: 'parse',
                        message: `答题页属于课程 ${pageCourseId}，与本地作业 ${target.courseId} 不一致，拒绝提交`,
                    },
                };
            }
            // 收件箱入口按 workId 找，但跳转后的页面也必须能证明自己就是这份作业。
            // 优先看 URL 的 workId/taskrefId，再看提交表单的 workRelationId。
            const pageWorkId = pageUrl.searchParams.get('workId') ??
                pageUrl.searchParams.get('taskrefId') ??
                parsed.fields.workRelationId ??
                '';
            if (pageWorkId === '') {
                return {
                    ok: false,
                    error: {
                        kind: 'parse',
                        message: '答题页缺少作业 ID，无法确认是同一份作业，拒绝提交',
                    },
                };
            }
            if (pageWorkId !== target.workId) {
                return {
                    ok: false,
                    error: {
                        kind: 'parse',
                        message: `答题页作业 ${pageWorkId} 与本地作业 ${target.workId} 不一致，拒绝提交`,
                    },
                };
            }
            const built = buildDesktopSubmitForm(parsed, answers);
            if (!built.ok) {
                return {
                    ok: false,
                    error: { kind: 'parse', message: built.message },
                    issues: built.issues,
                };
            }
            let action;
            try {
                action = new URL(parsed.action, pageUrl);
            }
            catch {
                return {
                    ok: false,
                    error: { kind: 'parse', message: '学习通提交地址无法解析，已停止提交' },
                };
            }
            if (!isTrustedSubmitAction(action, baseUrl)) {
                return {
                    ok: false,
                    error: { kind: 'parse', message: '学习通提交地址不受信任，已停止提交' },
                };
            }
            appendSubmitQuery(action);
            const response = await postChaoxingForm(action.toString(), built.fields, {
                session: options.session,
                fetchImpl: options.fetchImpl,
                timeoutMs: options.timeoutMs,
                userAgent: options.userAgent,
                gate: options.gate,
                referer: page.url,
                intent: 'final-submit',
            });
            if (!response.ok)
                return response;
            const receipt = parseFormStatus(response.body, '正式提交');
            switch (receipt.outcome) {
                case 'accepted':
                    return { ok: true, submitted: built.submitted, warnings: built.warnings };
                case 'rejected':
                    return { ok: false, error: { kind: 'http', message: receipt.message } };
                case 'unknown':
                    return {
                        ok: false,
                        error: { kind: 'unknown', message: `正式提交结果未知：${receipt.message}，不要直接重试` },
                    };
            }
        },
    };
}
/**
 * 提交地址必须是受信任主机上的 addStudentWorkNewWeb；不接受任意路径，
 * 避免页面被篡改后把表单（含会话 Cookie）发到别的接口。
 */
function isTrustedSubmitAction(url, baseUrl) {
    return isTrustedHomeworkUrl(url, baseUrl) && url.pathname === SUBMIT_ACTION_PATH;
}
/** 与浏览器 confirmSubmitWork 一致：ua=pc、formType=post、saveStatus=1、version 自增。 */
function appendSubmitQuery(url) {
    url.searchParams.set('ua', 'pc');
    url.searchParams.set('formType', 'post');
    url.searchParams.set('saveStatus', '1');
    const current = url.searchParams.get('version');
    if (current !== null && /^\d+$/.test(current)) {
        url.searchParams.set('version', String(Number.parseInt(current, 10) + 1));
    }
    else {
        url.searchParams.set('version', '1');
    }
}
