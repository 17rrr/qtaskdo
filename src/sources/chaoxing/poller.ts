import type { Store } from '../../store/index.ts';
import type { ChaoxingClient } from './client.ts';
import { parseHomeworkHtml } from './parse.ts';
import { importChaoxingAssignments, type ImportChaoxingResult } from './sync.ts';

/**
 * 学习通作业轮询器。
 *
 * 一个进程内只允许一轮同步在飞：定时器触发时如果上一轮还没结束，直接复用同一个
 * promise。学习通有风控，重叠请求既浪费又容易触发验证码；去重也依赖「同一时刻
 * 只有一个写者」这个前提（数据库唯一索引是最后一道兜底）。
 */

export interface ChaoxingPollerOptions {
  client: ChaoxingClient;
  store: Store;
  timeZone: string;
  /** 与 client 使用的基址一致；解析相对作业链接时用 */
  baseUrl: string;
  intervalMs: number;
  now?: () => Date;
  includeOverdue?: boolean;
  onInfo?: (message: string) => void;
  onError?: (message: string) => void;
  /** 有新待办入库后调用；main 用它触发推送。失败不影响同步结果。 */
  onImported?: (result: ImportChaoxingResult) => Promise<void> | void;
}

export interface ChaoxingTickResult {
  ok: boolean;
  inserted: number;
  updated: number;
  skipped: number;
  ignored: number;
}

export interface ChaoxingPoller {
  tick(): Promise<ChaoxingTickResult>;
  start(): void;
  stop(): void;
}

function emptyResult(ok: boolean): ChaoxingTickResult {
  return { ok, inserted: 0, updated: 0, skipped: 0, ignored: 0 };
}

export function createChaoxingPoller(options: ChaoxingPollerOptions): ChaoxingPoller {
  const now = options.now ?? ((): Date => new Date());
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<ChaoxingTickResult> | null = null;

  async function doTick(): Promise<ChaoxingTickResult> {
    try {
      const fetched = await options.client.fetchHomeworkHtml();
      if (!fetched.ok) {
        options.onError?.(`学习通同步失败：${fetched.error.message}`);
        return emptyResult(false);
      }

      const parsed = parseHomeworkHtml(fetched.html, {
        now: now(),
        timeZone: options.timeZone,
        baseUrl: options.baseUrl,
      });
      if (!parsed.ok) {
        options.onError?.(`学习通解析失败：${parsed.error.message}`);
        return emptyResult(false);
      }

      for (const warning of parsed.warnings) options.onInfo?.(`学习通：${warning}`);

      const imported = importChaoxingAssignments(parsed.assignments, {
        store: options.store,
        now,
        ...(options.includeOverdue === undefined ? {} : { includeOverdue: options.includeOverdue }),
      });

      options.onInfo?.(
        `学习通：发现 ${String(parsed.assignments.length)} 条作业，新增 ${String(imported.inserted.length)}，更新 ${String(imported.updated.length)}，跳过 ${String(imported.skipped)}，忽略 ${String(imported.ignored)}`,
      );

      if (imported.inserted.length > 0 && options.onImported !== undefined) {
        try {
          await options.onImported(imported);
        } catch (error) {
          // 入库已经成功；推送失败只上报，不把同步标记为失败。
          options.onError?.(`学习通作业已入库，但推送失败：${messageOf(error)}`);
        }
      }

      return {
        ok: true,
        inserted: imported.inserted.length,
        updated: imported.updated.length,
        skipped: imported.skipped,
        ignored: imported.ignored,
      };
    } catch (error) {
      options.onError?.(`学习通同步异常：${messageOf(error)}`);
      return emptyResult(false);
    }
  }

  const poller: ChaoxingPoller = {
    tick(): Promise<ChaoxingTickResult> {
      if (running !== null) return running;

      const attempt = doTick().finally(() => {
        if (running === attempt) running = null;
      });
      running = attempt;
      return attempt;
    },

    start(): void {
      if (timer !== null) return;
      void poller.tick();
      timer = setInterval(() => {
        void poller.tick();
      }, options.intervalMs);
      // 定时器不应阻止进程退出。
      timer.unref();
    },

    stop(): void {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };

  return poller;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
