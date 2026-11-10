import { loadConfig, type ChaoxingConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { openStore } from './store/index.ts';
import { createChatClient } from './ai/chat.ts';
import {
  createDraftSubmissionService,
  type DraftSubmissionService,
} from './assignments/draft-service.ts';
import {
  createSubmitSubmissionService,
  type SubmitSubmissionService,
} from './assignments/submit-service.ts';
import { createSubmissionLock } from './assignments/submission-lock.ts';
import { createAssignmentAnswerService, type AssignmentAnswerService } from './assignments/service.ts';
import { createAiAnswerSolver } from './assignments/solver.ts';
import { createStatusTracker } from './web/api.ts';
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
import { createChaoxingPoller, type ChaoxingPoller } from './sources/chaoxing/poller.ts';
import { createChaoxingQuestionClient } from './sources/chaoxing/question-client.ts';
import { createChaoxingRequestGate } from './sources/chaoxing/request.ts';
import { resolve } from 'node:path';

/**
 * 组合根：同步学习通作业 → SQLite → Web 面板 → 取题/草稿/正式提交。
 *
 * 所有外部 I/O（学习通、AI）都在各自模块里；这里只负责接线与生命周期。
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

  // 运行状态收集器：面板读它来回答「服务是不是还活着」。
  // 由 main 在接线处往里写，各业务模块不反向依赖面板。
  const statusTracker = createStatusTracker();

  // 学习通作业是唯一自动来源：配了账号密码或 Cookie 才启用，失败只记录
  // 错误，不影响面板与手工待办。作业同步与 AI 答题共享同一个会话，
  // 避免各自登录一次。
  let chaoxingPoller: ChaoxingPoller | null = null;
  let assignmentAnswerer: AssignmentAnswerService | null = null;
  let draftSubmitter: DraftSubmissionService | null = null;
  let assignmentSubmitter: SubmitSubmissionService | null = null;
  if (config.chaoxing !== null) {
    const session = buildChaoxingSession(config.chaoxing);
    // 作业轮询和面板 AI 抓题共用一把门闩：同一时刻只发一个学习通请求，
    // 避免并发请求/会话刷新互相踩 Cookie。
    const gate = createChaoxingRequestGate();
    // 收件箱入口同时用于电脑端抓题与正式提交，复用同一个客户端。
    const inbox = createChaoxingInboxClient({ session, gate });
    // 草稿保存与正式提交互斥：同一道作业不能一边走多页草稿、一边正式提交。
    const submissionLock = createSubmissionLock();
    chaoxingPoller = createChaoxingPoller({
      client: createChaoxingClient({
        baseUrl: config.chaoxing.baseUrl,
        session,
        gate,
      }),
      store,
      timeZone: config.timeZone,
      baseUrl: config.chaoxing.baseUrl,
      intervalMs: config.chaoxing.pollMs,
      onInfo: (message) => logger.info(message),
      onError: (message) => {
        logger.error(message);
        statusTracker.recordError('chaoxing', message);
      },
    });

    assignmentAnswerer = createAssignmentAnswerService({
      questionClient: createChaoxingQuestionClient({
        baseUrl: config.chaoxing.baseUrl,
        session,
        gate,
      }),
      // taskrefId 作业的题目接口不认；用收件箱里的电脑端入口一次取全部题目。
      desktopQuestionClient: createChaoxingDesktopQuestionClient({
        session,
        gate,
        inbox,
      }),
      solver:
        config.ai === null
          ? null
          : createAiAnswerSolver({
              chat: createChatClient({
                baseUrl: config.ai.baseUrl,
                apiKey: config.ai.apiKey,
                model: config.ai.model,
                timeoutMs: config.ai.timeoutMs,
              }),
              model: config.ai.model,
            }),
      baseUrl: config.chaoxing.baseUrl,
      onAiError: (message) => {
        logger.error(message);
        statusTracker.recordError('ai', message);
      },
    });

    draftSubmitter = createDraftSubmissionService({
      draftClient: createChaoxingDraftClient({
        baseUrl: config.chaoxing.baseUrl,
        session,
        gate,
      }),
      lock: submissionLock,
    });

    assignmentSubmitter = createSubmitSubmissionService({
      submitClient: createChaoxingSubmitClient({
        baseUrl: config.chaoxing.baseUrl,
        session,
        gate,
        inbox,
      }),
      lock: submissionLock,
      // 学习通明确返回成功后立即标完成：既让面板状态跟上，也阻止同一次运行
      // 内刷新页面/换标签页后重复提交。平台后续状态仍由同步核对。
      onSubmitted: (todoId) => {
        store.updateTodo(todoId, { status: 'done' });
      },
    });
  }

  const webServer = createWebServer({
    port: config.httpPort,
    host: config.httpHost,
    password: config.httpPassword,
    staticDir: resolve(import.meta.dirname, '..', 'public'),
    api: {
      store,
      timeZone: config.timeZone,
      status: () =>
        statusTracker.snapshot({
          aiEnabled: config.ai !== null,
          chaoxingEnabled: config.chaoxing !== null,
          timeZone: config.timeZone,
        }),
      assignments: assignmentAnswerer,
      assignmentsDraft: draftSubmitter,
      assignmentsSubmit: assignmentSubmitter,
    },
    onError: (message) => {
      logger.error(message);
      statusTracker.recordError('web', message);
    },
  });
  const webPort = await webServer.start();

  logger.info(`面板已就绪：http://${config.httpHost}:${String(webPort)}`);
  logger.info(
    config.ai === null
      ? '未配置 AI：仍可获取题目，答案需要人工填写或由外部 agent 提交。'
      : `AI 答题已启用：${config.ai.model}`,
  );
  logger.info(
    config.chaoxing === null
      ? '未配置学习通账号，作业同步关闭。'
      : `学习通作业同步已启用（${config.chaoxing.auth.kind === 'password' ? '账号密码登录' : 'Cookie'}）：每 ${String(Math.round(config.chaoxing.pollMs / 60000))} 分钟检查一次。`,
  );

  // 首次同步立即跑一轮，不必等第一个轮询周期。
  chaoxingPoller?.start();

  let stopped = false;
  const shutdown = (): void => {
    if (stopped) return;
    stopped = true;
    logger.info('收到退出信号，正在关闭…');
    chaoxingPoller?.stop();
    void webServer.stop().then(() => {
      store.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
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
