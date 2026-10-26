import { loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { createOneBotServer } from './onebot/server.ts';
import { normalizeGroupMessage } from './onebot/normalize.ts';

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

  const server = createOneBotServer({
    port: config.onebotPort,
    token: config.onebotToken,
    onEvent: (event) => {
      const raw = event as Record<string, unknown>;
      const result = normalizeGroupMessage(raw, config.watchedGroupIds);
      if (result.ok) {
        logger.message(result.message);
      } else {
        logger.filtered(result.reason);
      }
    },
    onStatus: (status) => logger.status(status),
    onError: (message) => logger.error(message),
  });

  const port = await server.start();
  logger.info(`OneBot WebSocket 已监听 127.0.0.1:${port}`);
  logger.info(`关注群：${[...config.watchedGroupIds].join(', ')}`);
  logger.info('请在 NapCat 中配置反向 WebSocket 指向上述地址。');

  const shutdown = (): void => {
    logger.info('收到退出信号，正在关闭…');
    void server.stop().then(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[FATAL] ${message}\n`);
  process.exit(1);
});
