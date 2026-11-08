import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProcessor, type ProcessorOptions } from './processor.ts';
import type { Extractor } from '../ai/extractor.ts';
import type { Batch } from './batcher.ts';
import { openStore, type Store } from '../store/index.ts';
import { parseDueAt } from '../rules/fallback.ts';
import type { IncomingMessage } from '../onebot/normalize.ts';

const TZ = 'Asia/Shanghai';

function message(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    groupId: '111',
    groupName: '测试群',
    senderId: '555',
    senderName: '张三',
    messageId: '1001',
    text: '明天下午三点前把报告交到群里',
    sentAt: '2025-10-27T01:00:00.000Z',
    ...overrides,
  };
}

function batch(messages: IncomingMessage[] = [message()]): Batch {
  return {
    groupId: '111',
    groupName: '测试群',
    messages,
    startedAt: '2025-10-27T01:00:00.000Z',
  };
}

function freshStore(now?: () => Date): Store {
  const store = openStore({ dataDir: ':memory:', ...(now === undefined ? {} : { now }) });
  store.migrate();
  return store;
}

/** 按脚本依次返回结果的假抽取器，记录调用次数 */
function scriptedExtractor(results: Array<unknown | Error>): Extractor & { calls: number } {
  let index = 0;
  const extractor = {
    calls: 0,
    async extract(): Promise<unknown> {
      extractor.calls += 1;
      const result = results[Math.min(index, results.length - 1)];
      index += 1;
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return extractor;
}

function makeOptions(overrides: Partial<ProcessorOptions> = {}): ProcessorOptions {
  return {
    store: freshStore(),
    extractor: null,
    timeZone: TZ,
    dedupWindowMs: 24 * 3600_000,
    now: () => new Date('2025-10-27T02:00:00Z'),
    ...overrides,
  };
}

test('未配置 AI 时走规则抽取，产出一律待确认', async () => {
  const options = makeOptions();
  const processor = createProcessor(options);
  const result = await processor.process(batch());

  assert.equal(result.source, 'rules');
  assert.equal(result.inserted.length, 1);
  assert.equal(result.inserted[0]?.title, '报告交到群里');
  assert.equal(result.inserted[0]?.needsReview, true);
  assert.equal(result.inserted[0]?.dueAt, '2025-10-28T15:00:00+08:00');
  options.store.close();
});

test('AI 成功时入库且带置信度与来源', async () => {
  const options = makeOptions({
    extractor: scriptedExtractor([
      [
        {
          title: '交实验报告',
          due_at: '2025-10-28T15:00:00+08:00',
          priority: 'high',
          confidence: 0.92,
          source_message_index: 0,
        },
      ],
    ]),
  });
  const processor = createProcessor(options);
  const result = await processor.process(batch());

  assert.equal(result.source, 'ai');
  assert.equal(result.inserted.length, 1);
  const todo = result.inserted[0];
  assert.ok(todo);
  assert.equal(todo.title, '交实验报告');
  assert.equal(todo.priority, 'high');
  assert.equal(todo.aiConfidence, 0.92);
  assert.equal(todo.needsReview, false);
  assert.equal(todo.sourceGroupId, '111');
  assert.equal(todo.sourceSenderName, '张三');
  assert.equal(todo.sourceMessageId, '1001');
  assert.equal(todo.sourceSnippet, '明天下午三点前把报告交到群里');
  options.store.close();
});

test('AI 首次失败后重试成功，标记来源 ai-retry', async () => {
  const options = makeOptions({
    extractor: scriptedExtractor([new Error('网络抖动'), [{ title: '交报告' }]]),
  });
  const processor = createProcessor(options);
  const result = await processor.process(batch());

  assert.equal(result.source, 'ai-retry');
  assert.equal(result.inserted.length, 1);
  assert.match(result.note ?? '', /重试成功/);
  options.store.close();
});

test('AI 两次都失败时降级规则抽取，信息不丢', async () => {
  const options = makeOptions({
    extractor: scriptedExtractor([new Error('超时'), new Error('还是超时')]),
  });
  const processor = createProcessor(options);
  const result = await processor.process(batch());

  assert.equal(result.source, 'rules');
  assert.equal(result.inserted.length, 1, '降级后仍应有产出');
  assert.equal(result.inserted[0]?.needsReview, true);
  assert.match(result.note ?? '', /降级/);
  options.store.close();
});

test('AI 返回非法 JSON 时会被当作失败并重试', async () => {
  const extractor = scriptedExtractor(['不是 JSON', [{ title: '交报告' }]]);
  const options = makeOptions({ extractor });
  const processor = createProcessor(options);
  const result = await processor.process(batch());

  assert.equal(extractor.calls, 2, '应重试一次');
  assert.equal(result.source, 'ai-retry');
  options.store.close();
});

test('AI 返回结构非法（缺 title）时同样走重试', async () => {
  const extractor = scriptedExtractor([[{ not_title: 'x' }], [{ title: '交报告' }]]);
  const options = makeOptions({ extractor });
  const processor = createProcessor(options);
  await processor.process(batch());
  assert.equal(extractor.calls, 2);
  options.store.close();
});

test('同群同名待办在窗口内被去重跳过', async () => {
  const options = makeOptions({
    extractor: scriptedExtractor([[{ title: '交报告', source_message_index: 0 }]]),
  });
  const processor = createProcessor(options);

  const first = await processor.process(batch());
  assert.equal(first.inserted.length, 1);
  assert.equal(first.skipped, 0);

  const second = await processor.process(batch());
  assert.equal(second.inserted.length, 0, '重复待办不应入库');
  assert.equal(second.skipped, 1);

  assert.equal(options.store.listTodos().length, 1);
  options.store.close();
});

test('标题只差标点时也算重复', async () => {
  const options = makeOptions();
  options.store.insertTodo({
    title: '交报告',
    detail: null,
    dueAt: null,
    priority: null,
    needsReview: false,
    sourceGroupId: '111',
    sourceSenderId: null,
    sourceSenderName: null,
    sourceMessageId: null,
    sourceSnippet: null,
    sourceKind: 'qq_group',
    sourceUrl: null,
    aiConfidence: null,
  });

  const extractor = scriptedExtractor([[{ title: '交报告。', source_message_index: 0 }]]);
  const withAi = createProcessor({ ...options, extractor });
  const result = await withAi.process(batch());
  assert.equal(result.skipped, 1, '「交报告。」应被判定为重复');
  options.store.close();
});

test('不同群的同名待办不去重', async () => {
  const options = makeOptions({
    extractor: scriptedExtractor([[{ title: '交报告', source_message_index: 0 }]]),
  });
  const processor = createProcessor(options);

  await processor.process(batch());
  const other = await processor.process({
    ...batch(),
    groupId: '222',
  });
  assert.equal(other.inserted.length, 1);
  options.store.close();
});

test('超过去重窗口的同名待办可以再次入库', async () => {
  let current = new Date('2025-10-27T02:00:00Z');
  // 关键：store 写 created_at 与 processor 算去重窗口必须共用同一个时钟，
  // 否则窗口判断与行上的时间戳来自两个时间源，测试会给出假结果。
  const clock = (): Date => current;
  const options = makeOptions({
    store: freshStore(clock),
    extractor: scriptedExtractor([[{ title: '交报告', source_message_index: 0 }]]),
    now: clock,
  });
  const processor = createProcessor(options);

  await processor.process(batch());
  current = new Date('2025-10-29T02:00:00Z'); // 两天后，已出 24 小时窗口
  const result = await processor.process(batch());
  assert.equal(result.inserted.length, 1);
  options.store.close();
});

test('整批无待办时不做任何写入', async () => {
  const options = makeOptions({ extractor: scriptedExtractor([[]]) });
  const processor = createProcessor(options);
  const result = await processor.process(batch());
  assert.equal(result.inserted.length, 0);
  assert.equal(options.store.listTodos().length, 0);
  options.store.close();
});

test('抽取器返回空批次消息时不崩', async () => {
  const options = makeOptions();
  const processor = createProcessor(options);
  const result = await processor.process(batch([]));
  assert.equal(result.inserted.length, 0);
  options.store.close();
});

test('重试会把上一次的错误信息回传给模型', async () => {
  // 规格 §7.3：重试要「附上错误信息要求模型修正」。
  // 不带反馈的重试等于把同一个错误再犯一遍。
  const feedbacks: Array<string | undefined> = [];
  let calls = 0;
  const extractor: Extractor = {
    async extract(_messages, feedback): Promise<unknown> {
      calls += 1;
      feedbacks.push(feedback);
      if (calls === 1) throw new Error('模型返回的不是合法 JSON');
      return [{ title: '交报告', source_message_index: 0 }];
    },
  };

  const options = makeOptions({ extractor });
  const processor = createProcessor(options);
  const result = await processor.process(batch());

  assert.equal(calls, 2);
  assert.equal(feedbacks[0], undefined, '首次调用不应带反馈');
  assert.ok(feedbacks[1], '重试必须带反馈');
  assert.match(String(feedbacks[1]), /JSON/, '反馈里应含上一次的具体错误');
  assert.equal(result.source, 'ai-retry');
  options.store.close();
});

test('首次成功时不带反馈', async () => {
  const feedbacks: Array<string | undefined> = [];
  const extractor: Extractor = {
    async extract(_messages, feedback): Promise<unknown> {
      feedbacks.push(feedback);
      return [{ title: '交报告' }];
    },
  };
  const options = makeOptions({ extractor });
  await createProcessor(options).process(batch());
  assert.deepEqual(feedbacks, [undefined]);
  options.store.close();
});

test('单条消息时间戳损坏不会拖垮整批', async () => {
  // 曾经 parseIso 失败后退回 new Date(非法串) → Invalid Date →
  // wallClockAt 里 toISOString() 抛 RangeError → 整批连同合法消息一起丢失。
  const options = makeOptions();
  const processor = createProcessor(options);
  const result = await processor.process(
    batch([
      message({ messageId: '1', text: '明天交报告', sentAt: 'not-a-date' }),
      message({ messageId: '2', text: '后天交材料', sentAt: '2025-10-27T01:00:00.000Z' }),
    ]),
  );

  assert.equal(result.inserted.length, 2, '损坏的那条与合法的那条都应产出');
  options.store.close();
});

test('大后天比后天多一天', () => {
  // 回归：/(后天)/ 曾排在 /(大后天)/ 之前，导致「大后天」被抢先命中而少算一天。
  const sentAt = new Date('2025-10-27T01:00:00Z');
  const twoDays = parseDueAt('后天交报告', sentAt, TZ);
  const threeDays = parseDueAt('大后天交报告', sentAt, TZ);
  assert.notEqual(twoDays, threeDays, '「大后天」不应与「后天」同一天');
  assert.equal(threeDays, '2025-10-30T23:59:00+08:00');
});
