// E2E 测试共用的「真进程」夹具。
//
// 抽出来是为了让每个 e2e 文件只保留自己的场景；启动参数、日志等待、
// 查库这些细节集中在这里，避免复制出多份会逐渐漂移的启动逻辑。

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store/index.ts';

/** stdin 为 'ignore'，所以它是 null —— ChildProcessWithoutNullStreams 在这里不成立。 */
type PipedChildProcess = ChildProcessByStdio<null, Readable, Readable>;

export interface RunningServer {
  process: PipedChildProcess;
  port: number;
  output: () => string;
  stop: () => Promise<void>;
  /** 该进程使用的数据目录，用于直接查库验证 */
  dataDir: string;
}

/** 启动真实进程，等它把面板端口打到 stdout 后返回。 */
export async function startServer(extraEnv: Record<string, string> = {}): Promise<RunningServer> {
  // 每个用例一个独立数据目录，避免互相污染，也不写仓库里的 data/。
  const dataDir = mkdtempSync(join(tmpdir(), 'qtaskdo-e2e-'));
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/main.ts'], {
    env: {
      ...process.env,
      // 面板端口必须动态分配：多个测试文件并发跑时不能抢默认的 8787。
      HTTP_PORT: '0',
      HTTP_HOST: '127.0.0.1',
      HTTP_PASSWORD: '',
      DATA_DIR: dataDir,
      TZ: 'Asia/Shanghai',
      // 屏蔽开发者 .env 里的可选层：e2e 必须 hermetic，不能因为本机配了
      // 学习通 Cookie / AI 就真的发外网请求。需要启用的用例通过 extraEnv 覆盖。
      AI_BASE_URL: '',
      AI_API_KEY: '',
      AI_MODEL: '',
      CHAOXING_COOKIE: '',
      CHAOXING_USERNAME: '',
      CHAOXING_PASSWORD: '',
      CHAOXING_FID: '',
      CHAOXING_POLL_MS: '',
      CHAOXING_BASE_URL: '',
      CHAOXING_LOGIN_BASE_URL: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let buffer = '';
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`服务未在 10 秒内报告面板端口。已捕获输出：\n${buffer}`));
      }, 10_000);

      const inspect = (chunk: Buffer): void => {
        buffer += chunk.toString();
        const match = /面板已就绪：http:\/\/[^\s:]+:(\d+)/.exec(buffer);
        if (match !== null && match[1] !== undefined) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      };

      child.stdout.on('data', inspect);
      child.stderr.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
      });

      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`服务提前退出，退出码 ${String(code)}。输出：\n${buffer}`));
      });
    });
  } catch (error) {
    // 拿不到端口时 startServer 会抛错，调用方的 finally 还没建立，
    // 子进程会继续监听端口并让 node --test 静默挂住。这里先杀掉它。
    child.kill('SIGTERM');
    throw error;
  }

  return {
    process: child,
    port,
    dataDir,
    output: () => buffer,
    stop: () =>
      new Promise<void>((resolve) => {
        const cleanup = (): void => {
          try {
            rmSync(dataDir, { recursive: true, force: true });
          } catch {
            // 目录可能已被其它用例清理，忽略。
          }
          resolve();
        };
        if (child.exitCode !== null) {
          cleanup();
          return;
        }
        child.on('exit', cleanup);
        child.kill('SIGTERM');
      }),
  };
}

/** 轮询等待输出中出现某个字符串。不用固定 sleep，避免慢机器上抖动。 */
export async function waitForOutput(
  server: RunningServer,
  predicate: (output: string) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(server.output())) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待输出超时。当前输出：\n${server.output()}`);
}

/** 直接打开该进程写过的库，读回待办 —— 断言外部可观察结果而非日志。 */
export function readTodos(dataDir: string): Array<{
  id: number;
  title: string;
  detail: string | null;
  dueAt: string | null;
  needsReview: boolean;
  sourceKind: string;
  sourceExternalId: string | null;
  sourceCourseId: string | null;
  sourceCourseName: string | null;
  sourceUrl: string | null;
}> {
  const store = openStore({ dataDir });
  store.migrate();
  const todos = store.listTodos().map((t) => ({
    id: t.id,
    title: t.title,
    detail: t.detail,
    dueAt: t.dueAt,
    needsReview: t.needsReview,
    sourceKind: t.sourceKind,
    sourceExternalId: t.sourceExternalId,
    sourceCourseId: t.sourceCourseId,
    sourceCourseName: t.sourceCourseName,
    sourceUrl: t.sourceUrl,
  }));
  store.close();
  return todos;
}
