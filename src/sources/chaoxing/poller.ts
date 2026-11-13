import type { Store } from '../../store/index.ts';
import type { ChaoxingClient } from './client.ts';
import { ChaoxingLoginError, type ChaoxingLoginErrorKind } from './auth.ts';
import { parseHomeworkHtml } from './parse.ts';
import { importChaoxingAssignments } from './sync.ts';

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
  onSynced?: (summary: ChaoxingTickResult) => void;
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
        reportFetchError(fetched.error);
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

      const summary: ChaoxingTickResult = {
        ok: true,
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
      if (error instanceof ChaoxingLoginError) {
        reportFetchError(error);
        return emptyResult(false);
      }
      options.onError?.(`学习通同步异常：${messageOf(error)}`);
      return emptyResult(false);
    }
  }

  /** 把同步/登录失败同时喂给日志与登录状态两条通道。 */
  function reportFetchError(error: { kind?: string; message: string }): void {
    options.onError?.(`学习通同步失败：${error.message}`);
    const kind = error.kind;
    if (
      kind === 'auth' ||
      kind === 'verification' ||
      kind === 'network' ||
      kind === 'http'
    ) {
      options.onLoginError?.(kind as ChaoxingLoginErrorKind, error.message);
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
