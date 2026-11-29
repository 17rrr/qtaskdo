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
    // 换会话不会取消上一代已经发出的写入；所有代的草稿与正式提交须共用同一把锁。
    const submissionLock = createSubmissionLock();
    let current = activate(options.auth, options.source);
    // 凭据切换、重新登录和手动同步必须串行：否则旧实例可能在新实例之后再次
    // start，形成两个轮询器同时运行、两个会话同时刷新 Cookie 的竞态。
    let lifecycleQueue = Promise.resolve();
    function activate(auth, source) {
        const services = auth === null ? null : buildServices(auth);
        options.statusTracker.setCredentialSource(source);
        if (auth === null)
            options.statusTracker.recordLogin({ kind: 'unconfigured' });
        return { auth, source, services };
    }
    function buildServices(credential) {
        const session = buildSession(credential, options.connection.loginBaseUrl);
        // 作业轮询和面板取题共用一把门闩：同一时刻只发一个学习通请求，
        // 避免并发请求/会话刷新互相踩 Cookie。
        const gate = createChaoxingRequestGate();
        // 收件箱入口同时用于电脑端抓题与正式提交，复用同一个客户端。
        const inbox = createChaoxingInboxClient({ session, gate });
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
            // 学习通明确返回成功才更新面板；done 不会阻止用户再次手动确认提交。
            onSubmitted: (assignmentId) => {
                options.store.updateAssignment(assignmentId, { status: 'done' });
            },
        });
        return { poller, questionService, draftSubmitter, assignmentSubmitter };
    }
    /** 换掉当前实例；旧轮询器先停，避免两个定时器同时打学习通。 */
    async function replace(auth, source) {
        // 只在轮到这项操作时发布新实例及其凭据；尚未执行的重配不能改变先排队的重新登录。
        const next = activate(auth, source);
        current.services?.poller.stop();
        current = next;
        if (next.services === null)
            return;
        // start() 本身会触发一次立即 tick；先启动再 await 同一个 in-flight promise，
        // 这样替换队列不会在这次首轮同步仍未结束时进入下一套运行时。
        next.services.poller.start();
        await next.services.poller.tick();
    }
    function enqueueLifecycle(task) {
        const operation = lifecycleQueue.then(task, task);
        // 失败要回传给当前调用方，但不能让后续操作永久卡在 rejected queue 上。
        lifecycleQueue = operation.then(() => undefined, () => undefined);
        return operation;
    }
    return {
        configured: () => current.services !== null,
        credentialSource: () => current.source,
        async reconfigure(nextAuth, nextSource) {
            await enqueueLifecycle(() => replace(nextAuth, nextSource));
        },
        async syncNow() {
            return enqueueLifecycle(async () => {
                if (current.services === null)
                    return null;
                return current.services.poller.tick();
            });
        },
        async relogin() {
            await enqueueLifecycle(async () => {
                if (current.auth === null)
                    return;
                // 重建会话即清掉登录失败冷却；这是「重新登录」按钮的语义。
                await replace(current.auth, current.source);
            });
        },
        startPolling() {
            current.services?.poller.start();
        },
        stopPolling() {
            current.services?.poller.stop();
        },
        questionService: () => current.services?.questionService ?? null,
        draftSubmitter: () => current.services?.draftSubmitter ?? null,
        assignmentSubmitter: () => current.services?.assignmentSubmitter ?? null,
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
