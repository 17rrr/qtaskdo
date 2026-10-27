import { detectNapCat, describeStage, ensureOurClient, listAccounts } from './setup.ts';
import type { ConfigureResult, NapCatSetup, NapCatStatusView } from '../web/api.ts';

/**
 * 把 setup.ts 的纯函数组装成 API 层要的 `NapCatSetup`。
 *
 * 分开的原因：setup.ts 只做文件系统读写、可脱离 HTTP 单测；
 * 这里负责把「配置状态」与「当前连接状态」「用户手工指定的路径」串起来。
 */
export interface CreateNapCatSetupOptions {
  /** 本程序等待 NapCat 连接的地址，如 ws://127.0.0.1:16700 */
  targetUrl: string;
  /** 与 NapCat 侧共享的 token */
  token: string;
  /** 用户手工指定的安装路径（配置项），null 表示自动探测 */
  userProvidedDir: string | null;
  /** 当前 OneBot 服务端是否已有连接；由 main 从状态收集器读 */
  isConnected: () => boolean;
}

export function createNapCatSetup(options: CreateNapCatSetupOptions): NapCatSetup {
  function currentPaths(): ReturnType<typeof detectNapCat> {
    return detectNapCat({ userProvided: options.userProvidedDir });
  }

  return {
    status(): NapCatStatusView {
      const paths = currentPaths();
      const accounts = listAccounts(paths.configDir);
      const described = describeStage({
        paths,
        accounts,
        connected: options.isConnected(),
        targetUrl: options.targetUrl,
      });

      return {
        stage: described.stage,
        installDir: described.installDir,
        configDir: described.configDir,
        accounts: described.accounts,
        hint: described.hint,
        targetUrl: options.targetUrl,
      };
    },

    configure(qq: string | null): ConfigureResult[] {
      const paths = currentPaths();
      const accounts = listAccounts(paths.configDir);

      const targets = qq === null ? accounts : accounts.filter((a) => a.qq === qq);
      const results: ConfigureResult[] = [];

      for (const account of targets) {
        try {
          const written = ensureOurClient(account.configPath, {
            targetUrl: options.targetUrl,
            token: options.token,
          });
          results.push({
            qq: account.qq,
            configPath: account.configPath,
            changed: written.changed,
            backupPath: written.backupPath,
            error: null,
          });
        } catch (error) {
          // 单个账号写失败不影响其它账号，逐个回报原因
          results.push({
            qq: account.qq,
            configPath: account.configPath,
            changed: false,
            backupPath: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return results;
    },
  };
}
