import type { ChaoxingAuth, ChaoxingConfig } from './config.ts';
import type { DraftSubmissionService } from './assignments/draft-service.ts';
import { createDraftSubmissionService } from './assignments/draft-service.ts';
import type { AssignmentQuestionService } from './assignments/service.ts';
import { createAssignmentQuestionService } from './assignments/service.ts';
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

export interface ChaoxingTickSummary {
  ok: boolean;
  inserted: number;
  updated: number;
  skipped: number;
  ignored: number;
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
  onSynced?: (summary: ChaoxingTickSummary) => void;
}

export interface ChaoxingRuntime {
  /** 当前是否有可用凭据 */
  configured(): boolean;
  credentialSource(): CredentialSource;
  /** 用新凭据重建全部服务并立刻同步一轮 */
  reconfigure(auth: ChaoxingAuth | null, source: CredentialSource): Promise<void>;
  /** 手动触发一轮同步；没有凭据时返回 null */
  syncNow(): Promise<ChaoxingTickSummary | null>;
  /** 清掉登录失败冷却并重建会话，相当于「重新登录」 */
  relogin(): Promise<void>;
  startPolling(): void;
  stopPolling(): void;
  questionService(): AssignmentQuestionService | null;
  draftSubmitter(): DraftSubmissionService | null;
  assignmentSubmitter(): SubmitSubmissionService | null;
}

export function createChaoxingRuntime(options: ChaoxingRuntimeOptions): ChaoxingRuntime {
  // 凭据与当前实例放在闭包里：重建时两者必须一起换，不能出现
  // 「新实例 + 旧凭据」这种自相矛盾的状态。
  let auth: ChaoxingAuth | null = options.auth;
  let source: CredentialSource = options.source;
  let current = build();

  function build(): CurrentRuntime | null {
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
  async function replace(next: CurrentRuntime | null): Promise<void> {
    const previous = current;
    previous?.poller.stop();
    current = next;
    if (next === null) return;
    await next.poller.tick();
    next.poller.start();
  }

  return {
    configured: () => current !== null,
    credentialSource: () => source,

    async reconfigure(nextAuth, nextSource): Promise<void> {
      auth = nextAuth;
      source = nextSource;
      await replace(build());
    },

    async syncNow(): Promise<ChaoxingTickSummary | null> {
      if (current === null) return null;
      return current.poller.tick();
    },

    async relogin(): Promise<void> {
      if (current === null) return;
      // 重建会话即清掉登录失败冷却；这是「重新登录」按钮的语义。
      await replace(build());
    },

    startPolling(): void {
      current?.poller.start();
    },

    stopPolling(): void {
      current?.poller.stop();
    },

    questionService: () => current?.questionService ?? null,
    draftSubmitter: () => current?.draftSubmitter ?? null,
    assignmentSubmitter: () => current?.assignmentSubmitter ?? null,
  };
}

interface CurrentRuntime {
  poller: ChaoxingPoller;
  questionService: AssignmentQuestionService;
  draftSubmitter: DraftSubmissionService;
  assignmentSubmitter: SubmitSubmissionService;
  session: ChaoxingSession;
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
