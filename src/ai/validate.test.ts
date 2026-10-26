import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractJsonArray, renderBatchMessages, validateExtractedTodos } from './validate.ts';
import type { IncomingMessage } from '../onebot/normalize.ts';

const opts = { timeZone: 'Asia/Shanghai', messageCount: 3 };

test('合法数组通过校验并规整字段', () => {
  const result = validateExtractedTodos(
    [
      {
        title: '交实验报告',
        detail: '明天下午三点前交到群里',
        due_at: '2025-10-28T15:00:00+08:00',
        priority: 'high',
        confidence: 0.87,
        source_message_index: 1,
        is_for_owner: true,
      },
    ],
    opts,
  );
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.todos.length, 1);
  const todo = result.todos[0];
  assert.ok(todo);
  assert.equal(todo.title, '交实验报告');
  assert.equal(todo.dueAt, '2025-10-28T15:00:00+08:00');
  assert.equal(todo.priority, 'high');
  assert.equal(todo.confidence, 0.87);
  assert.equal(todo.sourceMessageIndex, 1);
  assert.equal(todo.needsReview, false);
});

test('空数组是合法结果（这批没有待办）', () => {
  const result = validateExtractedTodos([], opts);
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.deepEqual(result.todos, []);
});

test('不是数组时失败', () => {
  for (const bad of [null, undefined, {}, 'text', 42]) {
    const result = validateExtractedTodos(bad, opts);
    assert.equal(result.ok, false, `${JSON.stringify(bad)} 应失败`);
  }
});

test('数组元素不是对象时失败', () => {
  const result = validateExtractedTodos(['字符串'], opts);
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.match(result.reason, /第 1 项/);
});

test('缺 title / title 为空 / title 超长都让整批失败', () => {
  for (const bad of [{}, { title: '' }, { title: '   ' }, { title: 'a'.repeat(101) }]) {
    const result = validateExtractedTodos([bad], opts);
    assert.equal(result.ok, false, `${JSON.stringify(bad)} 应失败`);
  }
});

test('is_for_owner 为 false 的条目被丢弃而不是算错误', () => {
  const result = validateExtractedTodos(
    [
      { title: '与我无关', is_for_owner: false },
      { title: '与我有关', is_for_owner: true },
    ],
    opts,
  );
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.deepEqual(
    result.todos.map((t) => t.title),
    ['与我有关'],
  );
});

test('时间不可解析时置空并标记待确认，而不是整条丢弃', () => {
  const result = validateExtractedTodos([{ title: '交报告', due_at: '下周三' }], opts);
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  const todo = result.todos[0];
  assert.ok(todo);
  assert.equal(todo.dueAt, null);
  assert.equal(todo.needsReview, true, '时间解析失败必须标记复核');
});

test('无偏移的裸时间按给定时区换算成带偏移字符串', () => {
  const result = validateExtractedTodos([{ title: '交报告', due_at: '2025-10-28T15:00:00' }], opts);
  assert.ok(result.ok);
  assert.equal(result.todos[0]?.dueAt, '2025-10-28T15:00:00+08:00');
});

test('due_at 缺失或为 null 时留空且不标记复核', () => {
  for (const due of [undefined, null, '']) {
    const result = validateExtractedTodos([{ title: '交报告', due_at: due }], opts);
    assert.ok(result.ok);
    assert.equal(result.todos[0]?.dueAt, null);
    assert.equal(result.todos[0]?.needsReview, false, '没给时间不算错误');
  }
});

test('source_message_index 越界或非整数时置空并标记复核', () => {
  for (const idx of [3, -1, 1.5, 'x']) {
    const result = validateExtractedTodos([{ title: '交报告', source_message_index: idx }], opts);
    assert.ok(result.ok);
    assert.equal(result.todos[0]?.sourceMessageIndex, null, `${String(idx)} 应被拒`);
    assert.equal(result.todos[0]?.needsReview, true);
  }
});

test('优先级只接受三个合法值，其余置空', () => {
  for (const p of ['low', 'normal', 'high']) {
    const result = validateExtractedTodos([{ title: 't', priority: p }], opts);
    assert.ok(result.ok);
    assert.equal(result.todos[0]?.priority, p);
  }
  for (const p of ['urgent', '', 5, null]) {
    const result = validateExtractedTodos([{ title: 't', priority: p }], opts);
    assert.ok(result.ok);
    assert.equal(result.todos[0]?.priority, null);
  }
});

test('confidence 被夹到 0..1，非法值置空', () => {
  const cases: Array<[unknown, number | null]> = [
    [1.5, 1],
    [-0.2, null],
    ['0.5', null],
    [null, null],
    [0.42, 0.42],
  ];
  for (const [input, expected] of cases) {
    const result = validateExtractedTodos([{ title: 't', confidence: input }], opts);
    assert.ok(result.ok);
    assert.equal(result.todos[0]?.confidence, expected, `confidence=${String(input)}`);
  }
});

test('从围栏代码块里剥出 JSON', () => {
  const text = '```json\n[{"title":"a"}]\n```';
  assert.deepEqual(extractJsonArray(text), [{ title: 'a' }]);
});

test('从带解释文字的返回里剥出 JSON 数组', () => {
  const text = '好的，结果如下：\n[{"title":"a"}]\n以上。';
  assert.deepEqual(extractJsonArray(text), [{ title: 'a' }]);
});

test('完全不是 JSON 时抛错（交给调用方重试）', () => {
  assert.throws(() => extractJsonArray('抱歉，我无法处理'), /不是合法 JSON/);
  assert.throws(() => extractJsonArray('   '), /为空/);
});

test('批次渲染带下标、时间与发送者，供模型定位来源', () => {
  const messages: IncomingMessage[] = [
    {
      groupId: '111',
      groupName: '测试群',
      senderId: '555',
      senderName: '张三',
      messageId: '1',
      text: '明天交报告',
      sentAt: '2025-10-27T01:00:00.000Z',
    },
  ];
  const rendered = renderBatchMessages(messages, 'Asia/Shanghai');
  assert.match(rendered, /^\[0\] 2025-10-27T09:00:00\+08:00 张三: 明天交报告$/);
});
