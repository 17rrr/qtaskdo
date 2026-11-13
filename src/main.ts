import { loadConfig, type ChaoxingAuth } from './config.ts';
import { createLogger } from './logger.ts';
import { openStore } from './store/index.ts';
import { createSettingsStore, maskUsername, type SettingsStore } from './settings.ts';
import { createChaoxingRuntime, type ChaoxingRuntime } from './chaoxing-runtime.ts';
import { createStatusTracker, type CredentialSource } from './web/api.ts';
import { createWebServer } from './web/server.ts';
import { resolve } from 'node:path';

/**
 * 组合根：同步学习通作业 → SQLite → Web 面板 → 取题/草稿/正式提交。
 *
 * qtaskdo 是 AI agent 与学习通之间的通信层（对标 gh CLI 之于 GitHub）：
 * 它只负责连学习通、存本地作业、把答案写回草稿或正式提交，不内置任何模型。
 *
 * 凭据优先级：`.env` > `data/settings.json`（面板保存）。
 * 没配置凭据不是启动错误：进程照常起 HTTP 面板，用户在面板里填账号。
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

  const settings = createSettingsStore(config.dataDir);
  const credentials = resolveCredentials(config.chaoxing.auth, settings);

  // 运行状态收集器：面板读它来回答「服务是不是还活着」「登录了没有」。
  const statusTracker = createStatusTracker();

  const runtime = createChaoxingRuntime({
    connection: {
      pollMs: config.chaoxing.pollMs,
      baseUrl: config.chaoxing.baseUrl,
      loginBaseUrl: config.chaoxing.loginBaseUrl,
    },
    auth: credentials.auth,
    source: credentials.source,
    store,
    timeZone: config.timeZone,
    statusTracker,
    logger,
  });

  const webServer = createWebServer({
    port: config.httpPort,
    host: config.httpHost,
    password: config.httpPassword,
    staticDir: resolve(import.meta.dirname, '..', 'public'),
    api: {
      store,
      timeZone: config.timeZone,
      status: () => statusTracker.snapshot({ timeZone: config.timeZone }),
      // 服务在凭据变更后会被整体替换，所以这里每次取值，不缓存实例。
      get assignments() {
        return runtime.questionService();
      },
      get assignmentsDraft() {
        return runtime.draftSubmitter();
      },
      get assignmentsSubmit() {
        return runtime.assignmentSubmitter();
      },
      sync: () => runtime.syncNow(),
      settings: createSettingsApi({
        envAuth: config.chaoxing.auth,
        settings,
        runtime,
        logger,
      }),
    },
    onError: (message) => {
      logger.error(message);
      statusTracker.recordError('web', message);
    },
  });
  const webPort = await webServer.start();

  logger.info(`面板已就绪：http://${config.httpHost}:${String(webPort)}`);
  if (credentials.auth === null) {
    logger.info('尚未配置学习通账号：请在面板里填写账号密码，或设置 CHAOXING_USERNAME/PASSWORD。');
  } else {
    logger.info(
      `学习通作业同步已启用（${describeAuth(credentials.auth)}，来源：${credentials.source === 'env' ? '.env' : '面板设置'}）：每 ${String(Math.round(config.chaoxing.pollMs / 60000))} 分钟检查一次。`,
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

function describeAuth(auth: ChaoxingAuth): string {
  return auth.kind === 'password' ? '账号密码登录' : 'Cookie';
}

/**
 * 凭据优先级：`.env` 高于面板设置。
 *
 * `.env` 里有账号时，面板对应字段只读——两个来源同时可写必然导致
 * 「我改了怎么没生效」这类问题。
 */
function resolveCredentials(
  envAuth: ChaoxingAuth | null,
  settings: SettingsStore,
): { auth: ChaoxingAuth | null; source: CredentialSource } {
  if (envAuth !== null) return { auth: envAuth, source: 'env' };

  const saved = settings.read().chaoxing;
  if (saved === null) return { auth: null, source: 'none' };
  return {
    auth: {
      kind: 'password',
      username: saved.username,
      password: saved.password,
      fid: saved.fid,
    },
    source: 'settings',
  };
}

interface SettingsApi {
  read(): {
    source: CredentialSource;
    /** `.env` 里是否已经给了账号（此时面板字段只读） */
    locked: boolean;
    configured: boolean;
    username: string | null;
    /** 脱敏账号，只露首尾 */
    usernameMasked: string | null;
    fid: string | null;
    /** 凭据文件路径，供排障展示 */
    path: string;
  };
  save(input: { username: string; password: string; fid: string | null }): Promise<
    { ok: true } | { ok: false; message: string }
  >;
}

function createSettingsApi(deps: {
  envAuth: ChaoxingAuth | null;
  settings: SettingsStore;
  runtime: ChaoxingRuntime;
  logger: { info(message: string): void };
}): SettingsApi {
  return {
    read() {
      const locked = deps.envAuth !== null;
      const saved = deps.settings.read().chaoxing;
      const username = locked
        ? deps.envAuth?.kind === 'password'
          ? deps.envAuth.username
          : null
        : (saved?.username ?? null);
      return {
        source: locked ? 'env' : saved === null ? 'none' : 'settings',
        locked,
        configured: locked || saved !== null,
        username,
        usernameMasked: username === null ? null : maskUsername(username),
        fid: locked ? null : (saved?.fid ?? null),
        path: deps.settings.path,
      };
    },

    async save(input) {
      if (deps.envAuth !== null) {
        return {
          ok: false,
          message: '.env 里已经配置了学习通账号，面板不能覆盖；请先清空 CHAOXING_USERNAME/PASSWORD',
        };
      }
      const username = input.username.trim();
      if (username === '') return { ok: false, message: '账号不能为空' };
      if (input.password.trim() === '') return { ok: false, message: '密码不能为空' };

      deps.settings.write({
        chaoxing: { username, password: input.password, fid: input.fid },
      });
      await deps.runtime.reconfigure(
        { kind: 'password', username, password: input.password, fid: input.fid },
        'settings',
      );
      deps.logger.info('学习通账号已更新，正在使用新凭据同步。');
      return { ok: true };
    },
  };
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[FATAL] ${message}\n`);
  process.exit(1);
});
