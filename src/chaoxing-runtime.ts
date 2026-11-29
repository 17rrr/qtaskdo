import type { ChaoxingAuth, ChaoxingConfig } from './config.ts';
import type { DraftSubmissionService } from './assignments/draft-service.ts';
import { createDraftSubmissionService } from './assignments/draft-service.ts';
import type { AssignmentQuestionService } from './assignments/service.ts';
import { createAssignmentQuestionService } from './assignments/service.ts';
import type { SyncResult, SyncSuccess } from './sync-result.ts';
import { createSubmissionLock } from './assignments/submission-lock.ts';
import type { SubmitSubmissionService } from './assignments/submit-service.ts';
import { createSubmitSubmissionService } from './assignments/submit-service.ts';
import type { Store } from './store/index.ts';
import type { CredentialSource, StatusTracker } from './web/api.ts';
import { loginStateFromError } from './web/api.ts';
import type { ChaoxingSession } from './sources/chaoxing/auth.ts';
import { createChaoxingPasswordSession, createCookieSession } from './sources/chaoxing/auth.ts';
import { createChaoxingClient } from './sources/chaoxing/client.ts';
import { createChaoxingDesktopQuestionClient } from './sources/chaoxing/desktop-question-client.ts';
import { createChaoxingDraftClient } from './sources/chaoxing/homework-draft.ts';
import { createChaoxingSubmitClient } from './sources/chaoxing/homework-submit.ts';
import { createChaoxingInboxClient } from './sources/chaoxing/inbox.ts';
import type { ChaoxingPoller } from './sources/chaoxing/poller.ts';
import { createChaoxingPoller } from './sources/chaoxing/poller.ts';
import { createChaoxingQuestionClient } from './sources/chaoxing/question-client.ts';
import { createChaoxingRequestGate } from './sources/chaoxing/request.ts';

/**
 * 学习通运行时。
 *
 * 凭据可以在面板里改，改完要立刻生效，所以这里把「一套学习通服务」封装成
 * 可整体替换的持有者：`reconfigure()` 丢弃旧的会话与轮询器，用新凭据重建，
 * 再立刻跑一轮同步。服务消费者每次通过方法取值，不缓存实例。
 *
 * 没有凭据时所有服务返回 null，API 层据此返回 503 并提示先配置账号。
 */

export interface ChaoxingRuntimeLogger {
  info(message: string): void;
  error(message: string): void;
}

export interface ChaoxingRuntimeOptions {
  /** 连接参数（基址、轮询间隔）始终来自启动配置 */
  connection: Pick<ChaoxingConfig, 'pollMs' | 'baseUrl' | 'loginBaseUrl'>;
  /** 初始凭据；null 表示还没配置 */
  auth: ChaoxingAuth | null;
  /** 凭据来源，用于面板展示 */
  source: CredentialSource;
  store: Store;
  timeZone: string;
  statusTracker: StatusTracker;
  logger: ChaoxingRuntimeLogger;
  /** 一轮同步成功后通知（用于「交给 agent 作答」这类后续动作） */
  onSynced?: (summary: SyncSuccess) => void;
}

export interface ChaoxingRuntime {
  /** 当前是否有可用凭据 */
  configured(): boolean;
  credentialSource(): CredentialSource;
  /** 用新凭据重建全部服务并立刻同步一轮 */
  reconfigure(auth: ChaoxingAuth | null, source: CredentialSource): Promise<void>;
  /** 手动触发一轮同步；没有凭据时返回 null */
  syncNow(): Promise<SyncResult | null>;
  /** 清掉登录失败冷却并重建会话，相当于「重新登录」 */
  relogin(): Promise<void>;
  startPolling(): void;
  stopPolling(): void;
  questionService(): AssignmentQuestionService | null;
  draftSubmitter(): DraftSubmissionService | null;
  assignmentSubmitter(): SubmitSubmissionService | null;
}

export function createChaoxingRuntime(options: ChaoxingRuntimeOptions): ChaoxingRuntime {
  // 换会话不会取消上一代已经发出的写入；所有代的草稿与正式提交须共用同一把锁。
  const submissionLock = createSubmissionLock();
  let current = activate(options.auth, options.source);
  // 凭据切换、重新登录和手动同步必须串行：否则旧实例可能在新实例之后再次
  // start，形成两个轮询器同时运行、两个会话同时刷新 Cookie 的竞态。
  let lifecycleQueue: Promise<unknown> = Promise.resolve();

  function activate(auth: ChaoxingAuth | null, source: CredentialSource) {
    const services = auth === null ? null : buildServices(auth);
    options.statusTracker.setCredentialSource(source);
    if (auth === null) options.statusTracker.recordLogin({ kind: 'unconfigured' });
    return { auth, source, services };
  }

  function buildServices(credential: ChaoxingAuth): RuntimeServices {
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
  async function replace(auth: ChaoxingAuth | null, source: CredentialSource): Promise<void> {
    // 只在轮到这项操作时发布新实例及其凭据；尚未执行的重配不能改变先排队的重新登录。
    const next = activate(auth, source);
    current.services?.poller.stop();
    current = next;
    if (next.services === null) return;
    // start() 本身会触发一次立即 tick；先启动再 await 同一个 in-flight promise，
    // 这样替换队列不会在这次首轮同步仍未结束时进入下一套运行时。
    next.services.poller.start();
    await next.services.poller.tick();
  }

  function enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
    const operation = lifecycleQueue.then(task, task);
    // 失败要回传给当前调用方，但不能让后续操作永久卡在 rejected queue 上。
    lifecycleQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  return {
    configured: () => current.services !== null,
    credentialSource: () => current.source,

    async reconfigure(nextAuth, nextSource): Promise<void> {
      await enqueueLifecycle(() => replace(nextAuth, nextSource));
    },

    async syncNow(): Promise<SyncResult | null> {
      return enqueueLifecycle(async () => {
        if (current.services === null) return null;
        return current.services.poller.tick();
      });
    },

    async relogin(): Promise<void> {
      await enqueueLifecycle(async () => {
        if (current.auth === null) return;
        // 重建会话即清掉登录失败冷却；这是「重新登录」按钮的语义。
        await replace(current.auth, current.source);
      });
    },

    startPolling(): void {
      current.services?.poller.start();
    },

    stopPolling(): void {
      current.services?.poller.stop();
    },

    questionService: () => current.services?.questionService ?? null,
    draftSubmitter: () => current.services?.draftSubmitter ?? null,
    assignmentSubmitter: () => current.services?.assignmentSubmitter ?? null,
  };
}

interface RuntimeServices {
  poller: ChaoxingPoller;
  questionService: AssignmentQuestionService;
  draftSubmitter: DraftSubmissionService;
  assignmentSubmitter: SubmitSubmissionService;
}

function buildSession(auth: ChaoxingAuth, loginBaseUrl: string): ChaoxingSession {
  if (auth.kind === 'cookie') return createCookieSession(auth.cookie);
  return createChaoxingPasswordSession({
    username: auth.username,
    password: auth.password,
    fid: auth.fid,
    loginBaseUrl,
  });
}
