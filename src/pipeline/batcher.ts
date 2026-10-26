import type { IncomingMessage } from '../onebot/normalize.ts';

/**
 * 攒批器：按群分桶，条数或时长任一满足即产出一批。
 *
 * 稳定性优先于精确性：一批内消息按到达顺序排列；批次产出后该群缓冲清空，
 * 下次消息重新起算时间窗。时钟可注入，测试里不出现真实 sleep。
 */

export interface Batch {
  groupId: string;
  groupName: string;
  /** 按到达顺序排列的消息 */
  messages: IncomingMessage[];
  /** 该批首条消息到达的时间（ISO8601） */
  startedAt: string;
}

export type BatchEvent =
  /** 攒够条数触发 */
  | { reason: 'count'; batch: Batch }
  /** 到达时间上限触发 */
  | { reason: 'timeout'; batch: Batch };

export interface BatcherOptions {
  /** 同群攒够这么多条即产出 */
  maxCount: number;
  /** 首批到达后最多等这么久（毫秒） */
  maxWaitMs: number;
  /** 当前时间来源，测试可注入 */
  now?: () => Date;
  onBatch: (event: BatchEvent) => void;
}

export interface Batcher {
  /** 投入一条消息；可能同步触发 onBatch */
  add(message: IncomingMessage): void;
  /** 检查所有桶是否到达时间上限；由调用方按需驱动 */
  tick(): void;
  /** 每个群当前缓冲条数（用于面板展示） */
  bufferCounts(): Record<string, number>;
  /** 丢弃所有未成批消息（程序退出时调用，不落盘） */
  discard(): void;
}

interface Bucket {
  messages: IncomingMessage[];
  firstAt: number;
}

export function createBatcher(options: BatcherOptions): Batcher {
  const now = options.now ?? ((): Date => new Date());
  const buckets = new Map<string, Bucket>();

  function flush(groupId: string, bucket: Bucket, reason: BatchEvent['reason']): void {
    buckets.delete(groupId);
    const first = bucket.messages[0];
    if (first === undefined) return;
    options.onBatch({
      reason,
      batch: {
        groupId,
        groupName: first.groupName,
        messages: bucket.messages,
        startedAt: new Date(bucket.firstAt).toISOString(),
      },
    });
  }

  const batcher: Batcher = {
    add(message: IncomingMessage): void {
      const groupId = message.groupId;
      let bucket = buckets.get(groupId);
      if (bucket === undefined) {
        bucket = { messages: [], firstAt: now().getTime() };
        buckets.set(groupId, bucket);
      }
      bucket.messages.push(message);

      if (bucket.messages.length >= options.maxCount) {
        flush(groupId, bucket, 'count');
      }
    },

    tick(): void {
      const deadline = now().getTime();
      // 先收集再触发，避免回调里增删桶导致迭代器失效。
      const expired: Array<{ groupId: string; bucket: Bucket }> = [];
      for (const [groupId, bucket] of buckets) {
        if (deadline - bucket.firstAt >= options.maxWaitMs) expired.push({ groupId, bucket });
      }
      for (const { groupId, bucket } of expired) {
        flush(groupId, bucket, 'timeout');
      }
    },

    bufferCounts(): Record<string, number> {
      const counts: Record<string, number> = {};
      for (const [groupId, bucket] of buckets) counts[groupId] = bucket.messages.length;
      return counts;
    },

    discard(): void {
      buckets.clear();
    },
  };

  return batcher;
}
