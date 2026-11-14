import { createDraftSubmissionService } from "./assignments/draft-service.js";
import { createAssignmentQuestionService } from "./assignments/service.js";
import { createSubmissionLock } from "./assignments/submission-lock.js";
import { createSubmitSubmissionService } from "./assignments/submit-service.js";
import { loginStateFromError } from "./web/api.js";
import { createChaoxingPasswordSession, createCookieSession } from "./sources/chaoxing/auth.js";
import { createChaoxingClient } from "./sources/chaoxing/client.js";
import { createChaoxingDesktopQuestionClient } from "./sources/chaoxing/desktop-question-client.js";
import { createChaoxingDraftClient } from "./sources/chaoxing/homework-draft.js";
import { createChaoxingSubmitClient } from "./sources/chaoxing/homework-submit.js";
import { createChaoxingInboxClient } from "./sources/chaoxing/inbox.js";
import { createChaoxingPoller } from "./sources/chaoxing/poller.js";
import { createChaoxingQuestionClient } from "./sources/chaoxing/question-client.js";
import { createChaoxingRequestGate } from "./sources/chaoxing/request.js";
export function createChaoxingRuntime(options) {
    // 凭据与当前实例放在闭包里：重建时两者必须一起换，不能出现
    // 「新实例 + 旧凭据」这种自相矛盾的状态。
    let auth = options.auth;
    let source = options.source;
    let current = build();
    function build() {
        options.statusTracker.setCredentialSource(source);
        if (auth === null) {
            options.statusTracker.recordLogin({ kind: 'unconfigured' });
            return null;
        }
        const credential = auth;
        const session = buildSession(credential, options.connection.loginBaseUrl);
        // 作业轮询和面板取题共用一把门闩：同一时刻只发一个学习通请求，
        // 避免并发请求/会话刷新互相踩 Cookie。
        const gate = createChaoxingRequestGate();
        // 收件箱入口同时用于电脑端抓题与正式提交，复用同一个客户端。
        const inbox = createChaoxingInboxClient({ session, gate });
        // 草稿保存与正式提交互斥：同一道作业不能一边走多页草稿、一边正式提交。
        const submissionLock = createSubmissionLock();
        const baseUrl = options.connection.baseUrl;
        const poller = createChaoxingPoller({
            client: createChaoxingClient({ baseUrl, session, gate }),
            store: options.store,
            timeZone: options.timeZone,
            baseUrl,
            intervalMs: options.connection.pollMs,
            onInfo: (message) => options.logger.info(message),
            onError: (message) => {
                options.logger.error(message);
                options.statusTracker.recordError('chaoxing', message);
            },
            onLoginError: (kind, message) => {
                options.statusTracker.recordLogin(loginStateFromError(kind, message));
            },
            onSynced: (summary) => {
                options.statusTracker.recordLogin({ kind: 'ok', at: new Date().toISOString() });
                options.onSynced?.(summary);
            },
        });
        const questionService = createAssignmentQuestionService({
            questionClient: createChaoxingQuestionClient({ baseUrl, session, gate }),
            // taskrefId 作业的题目接口不认；用收件箱里的电脑端入口一次取全部题目。
            desktopQuestionClient: createChaoxingDesktopQuestionClient({ session, gate, inbox }),
            baseUrl,
        });
        const draftSubmitter = createDraftSubmissionService({
            draftClient: createChaoxingDraftClient({ baseUrl, session, gate }),
            lock: submissionLock,
        });
        const assignmentSubmitter = createSubmitSubmissionService({
            submitClient: createChaoxingSubmitClient({ baseUrl, session, gate, inbox }),
            lock: submissionLock,
            // 学习通明确返回成功后立即标完成：既让面板状态跟上，也阻止同一次运行
            // 内刷新页面/换标签页后重复提交。平台后续状态仍由同步核对。
            onSubmitted: (assignmentId) => {
                options.store.updateAssignment(assignmentId, { status: 'done' });
            },
        });
        return { poller, questionService, draftSubmitter, assignmentSubmitter, session };
    }
    /** 换掉当前实例；旧轮询器先停，避免两个定时器同时打学习通。 */
    async function replace(next) {
        const previous = current;
        previous?.poller.stop();
        current = next;
        if (next === null)
            return;
        await next.poller.tick();
        next.poller.start();
    }
    return {
        configured: () => current !== null,
        credentialSource: () => source,
        async reconfigure(nextAuth, nextSource) {
            auth = nextAuth;
            source = nextSource;
            await replace(build());
        },
        async syncNow() {
            if (current === null)
                return null;
            return current.poller.tick();
        },
        async relogin() {
            if (current === null)
                return;
            // 重建会话即清掉登录失败冷却；这是「重新登录」按钮的语义。
            await replace(build());
        },
        startPolling() {
            current?.poller.start();
        },
        stopPolling() {
            current?.poller.stop();
        },
        questionService: () => current?.questionService ?? null,
        draftSubmitter: () => current?.draftSubmitter ?? null,
        assignmentSubmitter: () => current?.assignmentSubmitter ?? null,
    };
}
function buildSession(auth, loginBaseUrl) {
    if (auth.kind === 'cookie')
        return createCookieSession(auth.cookie);
    return createChaoxingPasswordSession({
        username: auth.username,
        password: auth.password,
        fid: auth.fid,
        loginBaseUrl,
    });
}
