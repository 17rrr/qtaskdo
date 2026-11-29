import type { SyncResult, SyncSuccess } from '../../sync-result.ts';
import type { Store } from '../../store/index.ts';
import type { ChaoxingClient } from './client.ts';
import { ChaoxingLoginError, type ChaoxingLoginErrorKind } from './auth.ts';
import { parseHomeworkHtml } from './parse.ts';
import { importChaoxingAssignments } from './sync.ts';
import type { ChaoxingError } from './types.ts';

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
  /**
   * 登录失败时单独上报，让面板区分「账号密码错 / 需要验证码 / 网络不通」。
   * 与 onError 并存：onError 负责日志与最近错误列表，这个负责登录状态。
   */
  onLoginError?: (kind: ChaoxingLoginErrorKind, message: string) => void;
  /** 一轮同步成功后通知，用于「有新作业」这类后续动作 */
  onSynced?: (summary: SyncSuccess) => void;
}

export interface ChaoxingPoller {
  tick(): Promise<SyncResult>;
  start(): void;
  /** 停定时器，并作废已发出或排队的旧轮；之后仍可手动 tick 或重新 start。 */
  stop(): void;
}

export function createChaoxingPoller(options: ChaoxingPollerOptions): ChaoxingPoller {
  const now = options.now ?? ((): Date => new Date());
  let timer: NodeJS.Timeout | null = null;
  let generation = 0;
  let running: { generation: number; result: Promise<SyncResult> } | null = null;

  async function doTick(owner: number): Promise<SyncResult> {
    if (owner !== generation) return { status: 'cancelled' };
    try {
      const fetched = await options.client.fetchHomeworkHtml();
      // 换账号或关闭时不等网络；旧响应不能再写库、更新登录状态或触发通知。
      if (owner !== generation) return { status: 'cancelled' };
      if (!fetched.ok) {
        return fetchFailure(fetched.error);
      }

      const parsed = parseHomeworkHtml(fetched.html, {
        now: now(),
        timeZone: options.timeZone,
        baseUrl: options.baseUrl,
      });
      if (!parsed.ok) {
        options.onError?.(`学习通解析失败：${parsed.error.message}`);
        return { status: 'failed', reason: 'parse' };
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

      const summary: SyncSuccess = {
        status: 'success',
        inserted: imported.inserted.length,
        updated: imported.updated.length,
        skipped: imported.skipped,
        ignored: imported.ignored,
      };
      // 回调放在 return 之前：调用方可能在 onSynced 里就要用这轮结果。
      // 回调本身抛错不能算同步失败，否则一个 UI 通知错误会让整轮同步白跑。
      try {
        options.onSynced?.(summary);
      } catch (error) {
        options.onError?.(`同步后回调失败：${messageOf(error)}`);
      }
      return summary;
    } catch (error) {
      if (owner !== generation) return { status: 'cancelled' };
      if (error instanceof ChaoxingLoginError) {
        return fetchFailure(error);
      }
      options.onError?.(`学习通同步异常：${messageOf(error)}`);
      return { status: 'failed', reason: 'internal' };
    }
  }

  /** 把同步/登录失败同时喂给日志与登录状态两条通道。 */
  function fetchFailure(error: ChaoxingError): SyncResult {
    options.onError?.(`学习通同步失败：${error.message}`);
    const kind = error.kind;
    if (
      kind === 'auth' ||
      kind === 'verification' ||
      kind === 'network' ||
      kind === 'http'
    ) {
      options.onLoginError?.(kind, error.message);
    }
    return { status: 'failed', reason: kind === 'http' || kind === 'unknown' ? 'upstream' : kind };
  }

  const poller: ChaoxingPoller = {
    tick(): Promise<SyncResult> {
      const owner = generation;
      if (running?.generation === owner) return running.result;

      // 同一个客户端先让旧请求退场，但不让它的结果冒充新一轮同步。
      const start = () => doTick(owner);
      const work = running === null ? start() : running.result.then(start, start);
      const result = work.finally(() => {
        if (running?.result === result) running = null;
      });
      running = { generation: owner, result };
      return result;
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
      generation += 1;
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
