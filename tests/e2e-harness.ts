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
  // 没有注入假端点的用例（例如只检查 .env 锁定）也可能启动首轮轮询。
  // 此时绝不回落到真实学习通；端口 1 在 fetch 的禁用端口列表中。
  const offline = 'http://127.0.0.1:1';
  const baseUrl = extraEnv.CHAOXING_BASE_URL || offline;
  const loginBaseUrl = extraEnv.CHAOXING_LOGIN_BASE_URL || offline;
  for (const endpoint of [baseUrl, loginBaseUrl]) {
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(endpoint).hostname)) {
      throw new Error('E2E 学习通端点必须指向本机夹具');
    }
  }

  // 每个用例一个独立数据目录，避免互相污染，也不写仓库里的 data/。
  const dataDir = mkdtempSync(join(tmpdir(), 'qtaskdo-e2e-'));
  const child = spawn(process.execPath, ['src/main.ts'], {
    env: {
      ...process.env,
      // 面板端口必须动态分配：多个测试文件并发跑时不能抢默认的 8787。
      HTTP_PORT: '0',
      HTTP_HOST: '127.0.0.1',
      HTTP_PASSWORD: '',
      DATA_DIR: dataDir,
      TZ: 'Asia/Shanghai',
      // 屏蔽开发者 .env：e2e 必须 hermetic，不能因为本机配了学习通 / AI
      // 就真的发外网请求。学习通凭据由用例通过 extraEnv 显式提供。
      AI_BASE_URL: '',
      AI_API_KEY: '',
      AI_MODEL: '',
      CHAOXING_COOKIE: '',
      CHAOXING_USERNAME: '',
      CHAOXING_PASSWORD: '',
      CHAOXING_FID: '',
      CHAOXING_POLL_MS: '',
      ...extraEnv,
      CHAOXING_BASE_URL: baseUrl,
      CHAOXING_LOGIN_BASE_URL: loginBaseUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let cleanup: Promise<void> | null = null;
  const stop = (): Promise<void> => {
    cleanup ??= (async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    })();
    return cleanup;
  };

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

      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`服务提前退出，退出码 ${String(code)}。输出：\n${buffer}`));
      });
    });
  } catch (error) {
    // 拿不到端口时 startServer 会抛错，调用方的 finally 还没建立，
    // 子进程会继续监听端口并让 node --test 静默挂住。这里先杀掉它。
    await stop();
    throw error;
  }

  return {
    process: child,
    port,
    dataDir,
    output: () => buffer,
    stop,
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

/** 直接打开该进程写过的库，读回作业 —— 断言外部可观察结果而非日志。 */
export function readAssignments(dataDir: string): Array<{
  id: number;
  title: string;
  detail: string | null;
  dueAt: string | null;
  needsReview: boolean;
  externalId: string;
  courseId: string | null;
  courseName: string | null;
  url: string | null;
}> {
  const store = openStore({ dataDir });
  store.migrate();
  const assignments = store.listAssignments().map((a) => ({
    id: a.id,
    title: a.title,
    detail: a.detail,
    dueAt: a.dueAt,
    needsReview: a.needsReview,
    externalId: a.externalId,
    courseId: a.courseId,
    courseName: a.courseName,
    url: a.url,
  }));
  store.close();
  return assignments;
}
