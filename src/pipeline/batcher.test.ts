import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBatcher, type BatchEvent } from './batcher.ts';
import type { IncomingMessage } from '../onebot/normalize.ts';

function msg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    groupId: '111',
    groupName: '测试群',
    senderId: '555',
    senderName: '张三',
    messageId: '1',
    text: '明天下午三点前交报告',
    sentAt: '2025-10-27T09:00:00+08:00',
    ...overrides,
  };
}

/** 收集事件并暴露可控时钟 */
function harness(maxCount: number, maxWaitMs: number): {
  batcher: ReturnType<typeof createBatcher>;
  events: BatchEvent[];
  advance: (ms: number) => void;
} {
  let current = new Date('2025-10-27T09:00:00+08:00');
  const events: BatchEvent[] = [];
  const batcher = createBatcher({
    maxCount,
    maxWaitMs,
    now: () => current,
    onBatch: (event) => events.push(event),
  });
  return {
    batcher,
    events,
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
  };
}

test('未到条数阈值时不产出', () => {
  const { batcher, events } = harness(3, 60_000);
  batcher.add(msg());
  batcher.add(msg());
  assert.equal(events.length, 0);
  assert.deepEqual(batcher.bufferCounts(), { '111': 2 });
});

test('攒够条数立即产出，原因为 count', () => {
  const { batcher, events } = harness(3, 60_000);
  batcher.add(msg({ text: '一' }));
  batcher.add(msg({ text: '二' }));
  batcher.add(msg({ text: '三' }));

  assert.equal(events.length, 1);
  assert.equal(events[0]?.reason, 'count');
  assert.deepEqual(
    events[0]?.batch.messages.map((m) => m.text),
    ['一', '二', '三'],
  );
  assert.deepEqual(batcher.bufferCounts(), {}, '产出后缓冲应清空');
});

test('到达时间上限时由 tick 产出，原因为 timeout', () => {
  const { batcher, events, advance } = harness(10, 1000);
  batcher.add(msg());

  batcher.tick();
  assert.equal(events.length, 0, '未到时间上限不应产出');

  advance(1000);
  batcher.tick();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.reason, 'timeout');
});

test('时间上限按首批到达时间算，不按最后一条', () => {
  const { batcher, events, advance } = harness(10, 1000);
  batcher.add(msg());

  advance(800);
  batcher.add(msg()); // 这条不该重置计时

  advance(200); // 距首批 1000ms
  batcher.tick();
  assert.equal(events.length, 1, '应按首批时间判定到期');
});

test('不同群各自独立攒批', () => {
  const { batcher, events } = harness(2, 60_000);
  batcher.add(msg({ groupId: '111', text: 'A1' }));
  batcher.add(msg({ groupId: '222', text: 'B1' }));
  assert.equal(events.length, 0);
  assert.deepEqual(batcher.bufferCounts(), { '111': 1, '222': 1 });

  batcher.add(msg({ groupId: '222', text: 'B2' }));
  assert.equal(events.length, 1);
  assert.equal(events[0]?.batch.groupId, '222');
  assert.deepEqual(batcher.bufferCounts(), { '111': 1 }, '活跃群不应挤占安静群');
});

test('批次携带群号、群名与首批时间', () => {
  const { batcher, events } = harness(1, 60_000);
  batcher.add(msg({ groupName: '实验室群' }));
  const batch = events[0]?.batch;
  assert.ok(batch);
  assert.equal(batch.groupId, '111');
  assert.equal(batch.groupName, '实验室群');
  assert.equal(batch.startedAt, '2025-10-27T01:00:00.000Z');
});

test('discard 丢弃未成批消息且不触发回调', () => {
  const { batcher, events } = harness(10, 1000);
  batcher.add(msg());
  batcher.discard();
  assert.deepEqual(batcher.bufferCounts(), {});
  assert.equal(events.length, 0);
});

test('连续两批互不串消息', () => {
  const { batcher, events } = harness(2, 60_000);
  batcher.add(msg({ text: '一' }));
  batcher.add(msg({ text: '二' }));
  batcher.add(msg({ text: '三' }));
  batcher.add(msg({ text: '四' }));

  assert.equal(events.length, 2);
  assert.deepEqual(
    events[0]?.batch.messages.map((m) => m.text),
    ['一', '二'],
  );
  assert.deepEqual(
    events[1]?.batch.messages.map((m) => m.text),
    ['三', '四'],
  );
});

test('群名取批次内首个非空值', () => {
  // 群首条消息的群名可能为空（NapCat 未提供），后续消息里的正确群名不应被丢掉。
  const { batcher, events } = harness(2, 60_000);
  batcher.add(msg({ groupName: '', text: '一' }));
  batcher.add(msg({ groupName: '实验室群', text: '二' }));

  assert.equal(events.length, 1);
  assert.equal(events[0]?.batch.groupName, '实验室群');
});
