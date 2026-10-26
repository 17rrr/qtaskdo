import type { Store } from '../store/index.ts';
import type { Todo } from '../domain.ts';
import { renderTodoMessage, type QqBotClient, type SendResult } from './qqbot.ts';
import { toIsoWithOffset } from '../time.ts';

/**
 * 推送调度。
 *
 * 两条推送路径（spec §7.5）：
 *   - 新待办：入库后尽快推送，成功后写 `notified_at`
 *   - 临近截止：扫描 `due_at - now <= 提醒提前量` 且未推过的 pending，成功后写 `due_notified_at`
 *
 * 「各只发生一次」靠 `notified_at` / `due_notified_at` 两个时间戳守卫，
 * 而不是靠内存状态 —— 进程重启后仍不会重复推送。
 */

export interface SchedulerOptions {
  store: Store;
  client: QqBotClient;
  timeZone: string;
  /** 到期提醒提前量（毫秒），默认 60 分钟 */
  dueLeadMs: number;
  now?: () => Date;
  onInfo?: (message: string) => void;
  onError?: (message: string) => void;
}

export interface TickResult {
  /** 本次新推送的新待办条数 */
  newPushed: number;
  /** 本次新推送的到期提醒条数 */
  duePushed: number;
  /** 失败的条数（未写时间戳，下次 tick 会重试） */
  failed: number;
  /** 本次新推送的新待办 id，供同一节拍的到期扫描排除 */
  pushedIds: number[];
}

export interface Scheduler {
  /** 推一次所有未推送的新待办。可在批次入库后立即调用。 */
  pushNewTodos(): Promise<TickResult>;
  /**
   * 扫一次到期项。由定时器每分钟驱动。
   * `excludeIds` 用于同一节拍内刚推过「新待办」的条目，避免一次 tick 里对同一条推两条消息。
   */
  scanDue(excludeIds?: ReadonlySet<number>): Promise<TickResult>;
  /** 一次完整节拍：先补发新待办，再扫到期 */
  tick(): Promise<TickResult>;
}

/** 推送失败不写时间戳，因此下次 tick 会自动重试；成功才落时间。 */
async function pushOne(
  store: Store,
  client: QqBotClient,
  todo: Todo,
  kind: 'new' | 'due',
  timeZone: string,
  stamp: () => string,
  onInfo?: (message: string) => void,
  onError?: (message: string) => void,
): Promise<boolean> {
  const content = renderTodoMessage(todo, timeZone, kind);
  const result: SendResult = await client.sendToOwner(content);

  if (!result.ok) {
    const reason = result.error === null ? '未知原因' : `[${result.error.kind}] ${result.error.message}`;
    onError?.(`推送失败（待办 #${String(todo.id)} ${kind === 'new' ? '新待办' : '到期'}）：${reason}`);
    return false;
  }

  // 只有确认送达才写时间戳：写早了等于永久丢掉这次提醒。
  if (kind === 'new') {
    store.updateTodo(todo.id, { notifiedAt: stamp() });
  } else {
    store.updateTodo(todo.id, { dueNotifiedAt: stamp() });
  }
  onInfo?.(`已推送${kind === 'new' ? '新待办' : '到期提醒'} #${String(todo.id)}：${todo.title}`);
  return true;
}

export function createScheduler(options: SchedulerOptions): Scheduler {
  const now = options.now ?? ((): Date => new Date());
  const stamp = (): string => toIsoWithOffset(now(), options.timeZone);

  const scheduler: Scheduler = {
    async pushNewTodos(): Promise<TickResult> {
      const pending = options.store.listPendingUnnotified();
      let newPushed = 0;
      let failed = 0;
      const pushedIds: number[] = [];

      for (const todo of pending) {
        const ok = await pushOne(
          options.store,
          options.client,
          todo,
          'new',
          options.timeZone,
          stamp,
          options.onInfo,
          options.onError,
        );
        if (ok) {
          newPushed += 1;
          pushedIds.push(todo.id);
        } else {
          failed += 1;
        }
      }

      return { newPushed, duePushed: 0, failed, pushedIds };
    },

    async scanDue(excludeIds?: ReadonlySet<number>): Promise<TickResult> {
      // 窗口：due_at <= now + 提前量。已过期的也应提醒（用户仍然需要知道）。
      const threshold = now().getTime() + options.dueLeadMs;
      const due = options.store
        .listDueForNotification(threshold)
        .filter((todo) => excludeIds === undefined || !excludeIds.has(todo.id));
      let duePushed = 0;
      let failed = 0;

      for (const todo of due) {
        const ok = await pushOne(
          options.store,
          options.client,
          todo,
          'due',
          options.timeZone,
          stamp,
          options.onInfo,
          options.onError,
        );
        if (ok) duePushed += 1;
        else failed += 1;
      }

      return { newPushed: 0, duePushed, failed, pushedIds: [] };
    },

    async tick(): Promise<TickResult> {
      const fresh = await scheduler.pushNewTodos();
      // 刚推过「新待办」的条目在同一节拍里不再推「到期」，避免同一条连发两条消息。
      const dueSoon = await scheduler.scanDue(new Set(fresh.pushedIds));
      return {
        newPushed: fresh.newPushed,
        duePushed: dueSoon.duePushed,
        failed: fresh.failed + dueSoon.failed,
        pushedIds: fresh.pushedIds,
      };
    },
  };

  return scheduler;
}
