import { loadConfig, type ChaoxingConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { openStore } from './store/index.ts';
import {
  createDraftSubmissionService,
  type DraftSubmissionService,
} from './assignments/draft-service.ts';
import {
  createSubmitSubmissionService,
  type SubmitSubmissionService,
} from './assignments/submit-service.ts';
import { createSubmissionLock } from './assignments/submission-lock.ts';
import {
  createAssignmentQuestionService,
  type AssignmentQuestionService,
} from './assignments/service.ts';
import { createStatusTracker, loginStateFromError } from './web/api.ts';
import { createWebServer } from './web/server.ts';
import {
  createChaoxingPasswordSession,
  createCookieSession,
  type ChaoxingSession,
} from './sources/chaoxing/auth.ts';
import { createChaoxingClient } from './sources/chaoxing/client.ts';
import { createChaoxingDesktopQuestionClient } from './sources/chaoxing/desktop-question-client.ts';
import { createChaoxingDraftClient } from './sources/chaoxing/homework-draft.ts';
import { createChaoxingSubmitClient } from './sources/chaoxing/homework-submit.ts';
import { createChaoxingInboxClient } from './sources/chaoxing/inbox.ts';
import { createChaoxingPoller } from './sources/chaoxing/poller.ts';
import { createChaoxingQuestionClient } from './sources/chaoxing/question-client.ts';
import { createChaoxingRequestGate } from './sources/chaoxing/request.ts';
import { resolve } from 'node:path';

/**
 * 组合根：同步学习通作业 → SQLite → Web 面板 → 取题/草稿/正式提交。
 *
 * qtaskdo 是 AI agent 与学习通之间的通信层（对标 gh CLI 之于 GitHub）：
 * 它只负责连学习通、存本地作业、把答案写回草稿或正式提交，不内置任何模型。
 *
 * 没配置学习通账号不是启动错误：进程照常起 HTTP 面板，用户在面板里填账号。
 */

async function main(): Promise<void> {
  const logger = createLogger((line) => {
    process.stdout.write(`${line}\n`);
  });

  const { config, errors } = loadConfig(process.env);
  if (config === null) {
    logger.error('配置校验失败，无法启动：');
    for (const error of errors) {
      logger.error(`  - ${error}`);
    }
    logger.info('参考仓库中的 .env.example，或设置环境变量后重试。');
    process.exitCode = 1;
    return;
  }

  const store = openStore({ dataDir: config.dataDir });
  store.migrate();

  // 运行状态收集器：面板读它来回答「服务是不是还活着」「登录了没有」。
  const statusTracker = createStatusTracker();
  statusTracker.setCredentialSource(config.chaoxing === null ? 'none' : 'env');

  // 学习通运行时。凭据可以在面板里改，所以这里用可重建的持有者包一层，
  // 而不是把 session/poller 直接闭包进各个服务。
  const runtime = createChaoxingRuntime({ config, store, statusTracker, logger });

  const webServer = createWebServer({
    port: config.httpPort,
    host: config.httpHost,
    password: config.httpPassword,
    staticDir: resolve(import.meta.dirname, '..', 'public'),
    api: {
      store,
      timeZone: config.timeZone,
      status: () => statusTracker.snapshot({ timeZone: config.timeZone }),
      get assignments() {
        return runtime.questionService();
      },
      get assignmentsDraft() {
        return runtime.draftSubmitter();
      },
      get assignmentsSubmit() {
        return runtime.assignmentSubmitter();
      },
    },
    onError: (message) => {
      logger.error(message);
      statusTracker.recordError('web', message);
    },
  });
  const webPort = await webServer.start();

  logger.info(`面板已就绪：http://${config.httpHost}:${String(webPort)}`);
  if (config.chaoxing === null) {
    logger.info('尚未配置学习通账号：请在面板里填写账号密码，或设置 CHAOXING_USERNAME/PASSWORD。');
  } else {
    logger.info(
      `学习通作业同步已启用（${config.chaoxing.auth.kind === 'password' ? '账号密码登录' : 'Cookie'}）：每 ${String(Math.round(config.chaoxing.pollMs / 60000))} 分钟检查一次。`,
    );
    // 首次同步立即跑一轮，不必等第一个轮询周期。
    runtime.startPolling();
  }

  let stopped = false;
  const shutdown = (): void => {
    if (stopped) return;
    stopped = true;
    logger.info('收到退出信号，正在关闭…');
    runtime.stopPolling();
    void webServer.stop().then(() => {
      store.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

interface Logger {
  info(message: string): void;
  error(message: string): void;
}

interface ChaoxingRuntime {
  startPolling(): void;
  stopPolling(): void;
  questionService(): AssignmentQuestionService | null;
  draftSubmitter(): DraftSubmissionService | null;
  assignmentSubmitter(): SubmitSubmissionService | null;
}

/**
 * 学习通相关服务的持有者。
 *
 * 所有服务都从同一个 `chaoxing` 配置构建；配置为 null 时全部返回 null，
 * API 层据此返回 503 并提示先配置账号。
 */
function createChaoxingRuntime(options: {
  config: { chaoxing: ChaoxingConfig | null; timeZone: string };
  store: ReturnType<typeof openStore>;
  statusTracker: ReturnType<typeof createStatusTracker>;
  logger: Logger;
}): ChaoxingRuntime {
  const chaoxing = options.config.chaoxing;
  if (chaoxing === null) {
    return {
      startPolling: () => {},
      stopPolling: () => {},
      questionService: () => null,
      draftSubmitter: () => null,
      assignmentSubmitter: () => null,
    };
  }

  const session = buildChaoxingSession(chaoxing);
  // 作业轮询和面板取题共用一把门闩：同一时刻只发一个学习通请求，
  // 避免并发请求/会话刷新互相踩 Cookie。
  const gate = createChaoxingRequestGate();
  // 收件箱入口同时用于电脑端抓题与正式提交，复用同一个客户端。
  const inbox = createChaoxingInboxClient({ session, gate });
  // 草稿保存与正式提交互斥：同一道作业不能一边走多页草稿、一边正式提交。
  const submissionLock = createSubmissionLock();

  const poller = createChaoxingPoller({
    client: createChaoxingClient({ baseUrl: chaoxing.baseUrl, session, gate }),
    store: options.store,
    timeZone: options.config.timeZone,
    baseUrl: chaoxing.baseUrl,
    intervalMs: chaoxing.pollMs,
    onInfo: (message) => {
      options.logger.info(message);
      options.statusTracker.recordLogin({ kind: 'ok', at: new Date().toISOString() });
    },
    onError: (message) => {
      options.logger.error(message);
      options.statusTracker.recordError('chaoxing', message);
    },
    onLoginError: (kind, message) => {
      options.statusTracker.recordLogin(loginStateFromError(kind, message));
    },
  });

  const questionService = createAssignmentQuestionService({
    questionClient: createChaoxingQuestionClient({
      baseUrl: chaoxing.baseUrl,
      session,
      gate,
    }),
    // taskrefId 作业的题目接口不认；用收件箱里的电脑端入口一次取全部题目。
    desktopQuestionClient: createChaoxingDesktopQuestionClient({ session, gate, inbox }),
    baseUrl: chaoxing.baseUrl,
  });

  const draftSubmitter = createDraftSubmissionService({
    draftClient: createChaoxingDraftClient({ baseUrl: chaoxing.baseUrl, session, gate }),
    lock: submissionLock,
  });

  const assignmentSubmitter = createSubmitSubmissionService({
    submitClient: createChaoxingSubmitClient({
      baseUrl: chaoxing.baseUrl,
      session,
      gate,
      inbox,
    }),
    lock: submissionLock,
    // 学习通明确返回成功后立即标完成：既让面板状态跟上，也阻止同一次运行
    // 内刷新页面/换标签页后重复提交。平台后续状态仍由同步核对。
    onSubmitted: (assignmentId) => {
      options.store.updateAssignment(assignmentId, { status: 'done' });
    },
  });

  return {
    startPolling: () => poller.start(),
    stopPolling: () => poller.stop(),
    questionService: () => questionService,
    draftSubmitter: () => draftSubmitter,
    assignmentSubmitter: () => assignmentSubmitter,
  };
}

function buildChaoxingSession(config: ChaoxingConfig): ChaoxingSession {
  if (config.auth.kind === 'cookie') {
    return createCookieSession(config.auth.cookie);
  }
  return createChaoxingPasswordSession({
    username: config.auth.username,
    password: config.auth.password,
    fid: config.auth.fid,
    loginBaseUrl: config.loginBaseUrl,
  });
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[FATAL] ${message}\n`);
  process.exit(1);
});
