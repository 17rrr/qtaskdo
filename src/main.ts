import { loadConfig, scrubSecretsFromEnv, type ChaoxingConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { createOneBotServer } from './onebot/server.ts';
import { normalizeGroupMessage } from './onebot/normalize.ts';
import { openStore } from './store/index.ts';
import { createBatcher } from './pipeline/batcher.ts';
import { createProcessor } from './pipeline/processor.ts';
import { createChatClient } from './ai/chat.ts';
import { createAiExtractor, type Extractor } from './ai/extractor.ts';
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
import { createQqBotClient } from './notify/qqbot.ts';
import { createScheduler } from './notify/scheduler.ts';
import { createStatusTracker } from './web/api.ts';
import { createWebServer } from './web/server.ts';
import { createNapCatApi } from './onebot/api.ts';
import { createNapCatSetup } from './endpoint/napcat/adapter.ts';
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
 * 里程碑 2：NapCat → 攒批 → 抽取（AI 或规则兜底）→ 去重 → SQLite。
 *
 * 与里程碑 1 的区别只在 main 的接线：四个既有模块（config / onebot/server /
 * onebot/normalize / logger）保持接口不变，新能力全部挂在这里。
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

  // 配置对象已经持有这些机密；从环境里删掉，避免 NapCat/QQ 子进程继承。
  scrubSecretsFromEnv(process.env);

  const store = openStore({ dataDir: config.dataDir });
  store.migrate();
  store.syncWatchedGroups(config.watchedGroupIds);

  // 运行状态收集器：面板读它来回答「管道是不是还活着」。
  // 由 main 在接线处往里写，各业务模块不反向依赖面板。
  const statusTracker = createStatusTracker();

  const extractor: Extractor | null =
    config.ai === null
      ? null
      : createAiExtractor({
          baseUrl: config.ai.baseUrl,
          apiKey: config.ai.apiKey,
          model: config.ai.model,
          timeoutMs: config.ai.timeoutMs,
          timeZone: config.timeZone,
          // 规格 §7.2 要求把号主标识随批次交给 AI，否则 is_for_owner 只能靠猜。
          ...(config.ownerHint === null ? {} : { ownerHint: config.ownerHint }),
          onUsage: (usage) => {
            const tokens =
              usage.promptTokens === null
                ? 'token 未知'
                : `token ${usage.promptTokens}+${usage.completionTokens ?? 0}`;
            logger.info(`AI 调用完成：${usage.durationMs}ms，${tokens}`);
          },
        });

  const processor = createProcessor({
    store,
    extractor,
    timeZone: config.timeZone,
    dedupWindowMs: config.dedupWindowMs,
    // AI 失败要同时进日志与面板（用户故事 64 明确要求「AI 错误」可见）：
    // 降级为规则抽取时待办会标「待确认」，但号主还需要知道「为什么」。
    onError: (message) => {
      logger.error(message);
      statusTracker.recordError('ai', message);
    },
    onInfo: (message) => logger.info(message),
  });

  // 推送链路：未配置 QQ 机器人时整条链路关闭，其余功能照常跑。
  // spec §4.2 的关键点：读（NapCat）与推（官方 Bot）相互解耦，
  // 大号掉线时推送仍能送达，这也是这里分两个 try 的原因。
  const scheduler =
    config.qqbot === null
      ? null
      : createScheduler({
          store,
          client: createQqBotClient({
            appId: config.qqbot.appId,
            clientSecret: config.qqbot.clientSecret,
            ownerOpenId: config.qqbot.ownerOpenId,
          }),
          timeZone: config.timeZone,
          dueLeadMs: config.dueLeadMs,
          onInfo: (message) => logger.info(message),
          onError: (message) => {
            logger.error(message);
            statusTracker.recordError('push', message);
          },
        });

  // 学习通作业是独立的只读来源：配了账号密码或 Cookie 才启用，失败只记录
  // 错误，不影响 QQ 群消息与推送主链路。作业同步与 AI 答题共享同一个会话，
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
      onImported: async (result) => {
        // 作业入库后立即推送；没有配 QQ 机器人时保持静默。
        if (scheduler !== null && result.inserted.length > 0) {
          await scheduler.pushNewTodos();
        }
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

  const batcher = createBatcher({
    maxCount: config.batchMaxCount,
    maxWaitMs: config.batchMaxWaitMs,
    onBatch: (event) => {
      logger.batch(
        `群 ${event.batch.groupId} 攒批 ${event.batch.messages.length} 条（${event.reason}）`,
      );
      void processor
        .process(event.batch)
        .then(async (result) => {
          for (const todo of result.inserted) logger.todo(todo);
          logger.batch(
            `群 ${event.batch.groupId} 产出 ${result.inserted.length} 条待办，去重跳过 ${result.skipped} 条，来源 ${result.source}` +
              (result.note === null ? '' : `（${result.note}）`),
          );

          // 入库后立即推送新待办（spec §7.5「入库后立即推送」）。
          // 推送失败不能让批次处理抛错 —— 待办已经安全落库，推送下次节拍会重试。
          if (scheduler !== null && result.inserted.length > 0) {
            await scheduler.pushNewTodos();
          }
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          // processor 内部已对 AI 失败做过重试与降级，走到这里说明是存储等更底层故障。
          // 不能只打一行日志就算完：把该批消息的文本原样留下，方便人工补救，
          // 也让「整批消息不会静默消失」这句话在代码里成立。
          logger.error(`处理批次失败（该批 ${event.batch.messages.length} 条消息未被保存）：${message}`);
          for (const lost of event.batch.messages) {
            logger.error(`  未保存的消息：${lost.messageId} | ${lost.senderName} | ${lost.text}`);
          }
        });
    },
  });

  // 到期扫描节拍（spec §7.5：每分钟一次）。
  // 除了扫到期，也顺带补发「入库时推送失败」的新待办。
  const schedulerTimer =
    scheduler === null
      ? null
      : setInterval(() => {
          void scheduler.tick().catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            logger.error(`推送节拍失败：${message}`);
          });
        }, config.schedulerIntervalMs);
  schedulerTimer?.unref();

  // 攒批的时间上限需要一个节拍器驱动；用单调递增的定时器而不是 sleep。
  const tickTimer = setInterval(() => {
    batcher.tick();
  }, Math.min(config.batchMaxWaitMs, 1000));
  // 定时器不应阻止进程退出。
  tickTimer.unref();

  const server = createOneBotServer({
    port: config.onebotPort,
    token: config.onebotToken,
    onEvent: (event) => {
      const raw = event as Record<string, unknown>;
      const result = normalizeGroupMessage(raw, config.watchedGroupIds);
      if (result.ok) {
        logger.message(result.message);
        batcher.add(result.message);
        statusTracker.recordMessage(result.message.sentAt);
        statusTracker.setBufferCounts(batcher.bufferCounts());
      } else {
        logger.filtered(result.reason);
      }
    },
    onStatus: (status) => {
      logger.status(status);
      statusTracker.setConnection(status);
    },
    onError: (message) => {
      logger.error(message);
      statusTracker.recordError('ws', message);
    },
  });

  // 先把 OneBot 服务起来：面板要显示「NapCat 应该连哪个地址」，
  // 而端口可能是 0（系统分配），必须拿到真实端口再告诉用户。
  const port = await server.start();
  const onebotUrl = `ws://127.0.0.1:${String(port)}`;

  // 面板：与 OneBot 同进程、独立端口（spec §5「单进程单端口」指面板自身同源）。
  const webServer = createWebServer({
    port: config.httpPort,
    host: config.httpHost,
    password: config.httpPassword,
    staticDir: resolve(import.meta.dirname, '..', 'public'),
    api: {
      store,
      timeZone: config.timeZone,
      // 未配置 NapCat HTTP API 时面板退化为手工输入群号（用户故事 9 的降级路径）
      napcat:
        config.napcatHttpUrl === null
          ? null
          : createNapCatApi({ baseUrl: config.napcatHttpUrl, token: config.onebotToken }),
      status: () =>
        statusTracker.snapshot({
          aiEnabled: config.ai !== null,
          pushEnabled: config.qqbot !== null,
          chaoxingEnabled: config.chaoxing !== null,
          timeZone: config.timeZone,
        }),
      assignments: assignmentAnswerer,
      assignmentsDraft: draftSubmitter,
      assignmentsSubmit: assignmentSubmitter,
      // NapCat 引导：只探测 + 写配置文件，不下载不打包。
      napcatSetup: createNapCatSetup({
        targetUrl: onebotUrl,
        token: config.onebotToken,
        userProvidedDir: config.napcatDir,
        isConnected: () => statusTracker.isConnected(),
      }),
    },
    onError: (message) => {
      logger.error(message);
      statusTracker.recordError('web', message);
    },
  });
  const webPort = await webServer.start();

  logger.info(`OneBot WebSocket 已监听 127.0.0.1:${port}`);
  logger.info(`面板已就绪：http://${config.httpHost}:${webPort}`);
  logger.info(`关注群：${[...config.watchedGroupIds].join(', ')}`);
  logger.info(
    config.ai === null
      ? '未配置 AI，所有待办走规则抽取并标记「待确认」。'
      : `AI 抽取已启用：${config.ai.model}`,
  );
  logger.info(
    `攒批阈值：${config.batchMaxCount} 条 或 ${Math.round(config.batchMaxWaitMs / 1000)} 秒；去重窗口 ${Math.round(config.dedupWindowMs / 3600_000)} 小时。`,
  );
  logger.info(
    scheduler === null
      ? '未配置 QQ 机器人，推送链路关闭（待办仍会正常入库）。'
      : `推送已启用：到期前 ${Math.round(config.dueLeadMs / 60000)} 分钟提醒，每 ${Math.round(config.schedulerIntervalMs / 1000)} 秒扫描一次。`,
  );
  logger.info(
    config.chaoxing === null
      ? '未配置学习通账号，作业同步关闭。'
      : `学习通作业同步已启用（${config.chaoxing.auth.kind === 'password' ? '账号密码登录' : 'Cookie'}）：每 ${Math.round(config.chaoxing.pollMs / 60000)} 分钟检查一次。`,
  );
  logger.info('请在 NapCat 中配置反向 WebSocket 指向上述地址。');

  // 首次同步立即跑一轮，不必等第一个轮询周期。
  chaoxingPoller?.start();

  let stopped = false;
  const shutdown = (): void => {
    if (stopped) return;
    stopped = true;
    logger.info('收到退出信号，正在关闭…');
    clearInterval(tickTimer);
    if (schedulerTimer !== null) clearInterval(schedulerTimer);
    chaoxingPoller?.stop();
    // 未成批的消息在退出时丢弃（不落盘），符合 spec 7.2。
    batcher.discard();
    // 两个服务都要停：只停一个会让进程挂在那里不退。
    void Promise.all([server.stop(), webServer.stop()]).then(() => {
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
