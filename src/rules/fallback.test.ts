import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveTitle, extractByRules, parseChineseNumber, parseDueAt } from './fallback.ts';
import type { IncomingMessage } from '../onebot/normalize.ts';

const TZ = 'Asia/Shanghai';
/** 基准：2025-10-27（周一）09:00 上海 */
const MONDAY_9AM = new Date('2025-10-27T01:00:00Z');

test('中文数字解析覆盖到 99', () => {
  assert.equal(parseChineseNumber('三'), 3);
  assert.equal(parseChineseNumber('十'), 10);
  assert.equal(parseChineseNumber('十二'), 12);
  assert.equal(parseChineseNumber('二十'), 20);
  assert.equal(parseChineseNumber('三十一'), 31);
  assert.equal(parseChineseNumber('7'), 7);
  assert.equal(parseChineseNumber('东西'), null);
});

test('「明天下午三点前」解析为次日 15:00（以消息时间为基准）', () => {
  const due = parseDueAt('明天下午三点前把报告交到群里', MONDAY_9AM, TZ);
  assert.equal(due, '2025-10-28T15:00:00+08:00');
});

test('「今天」「后天」按相对日推算', () => {
  assert.equal(parseDueAt('今天晚上八点开会', MONDAY_9AM, TZ), '2025-10-27T20:00:00+08:00');
  assert.equal(parseDueAt('后天中午十二点交', MONDAY_9AM, TZ), '2025-10-29T12:00:00+08:00');
});

test('「下周三」指下一个自然周', () => {
  // 基准是周一，下周三 = 本周三 + 7 天
  assert.equal(parseDueAt('下周三前提交材料', MONDAY_9AM, TZ), '2025-10-29T23:59:00+08:00');
});

test('「周五前」落在本周五', () => {
  assert.equal(parseDueAt('周五前交实验报告', MONDAY_9AM, TZ), '2025-10-31T23:59:00+08:00');
});

test('「月底之前」落在当月最后一天', () => {
  assert.equal(parseDueAt('月底之前把总结发我', MONDAY_9AM, TZ), '2025-10-31T23:59:00+08:00');
});

test('「15 号」已过则指下个月', () => {
  // 基准 10-27，已过 10-15 → 11-15
  assert.equal(parseDueAt('15 号交材料', MONDAY_9AM, TZ), '2025-11-15T23:59:00+08:00');
  // 「3 号」同理
  assert.equal(parseDueAt('3号之前交', MONDAY_9AM, TZ), '2025-11-03T23:59:00+08:00');
});

test('只有时刻没有日期：已过的时刻顺延到次日', () => {
  // 基准 09:00，说「八点」→ 已过 → 明天 08:00
  assert.equal(parseDueAt('八点前交', MONDAY_9AM, TZ), '2025-10-28T08:00:00+08:00');
  // 「下午五点」→ 今天 17:00
  assert.equal(parseDueAt('下午五点前交', MONDAY_9AM, TZ), '2025-10-27T17:00:00+08:00');
});

test('完全没有时间表达时返回 null', () => {
  assert.equal(parseDueAt('这个东西挺有意思的', MONDAY_9AM, TZ), null);
});

test('以消息发送时间为基准而不是当前时间', () => {
  // 同日不同基准时间，应得到同一绝对时间
  const morning = new Date('2025-10-27T01:00:00Z');
  const night = new Date('2025-10-27T13:00:00Z');
  assert.equal(parseDueAt('明天下午三点前交', morning, TZ), parseDueAt('明天下午三点前交', night, TZ));
});

test('标题去掉时间状语且截断', () => {
  assert.equal(deriveTitle('明天下午三点前把报告交到群里'), '报告交到群里');
  assert.equal(deriveTitle('      很大   多空白      '), '很大 多空白');
  const long = deriveTitle('把'.repeat(2) + '很长的内容'.repeat(20));
  assert.ok(long.length <= 41, `标题应截断，实际长度 ${long.length}`);
});

test('规则抽取只保留含动作词或时间表达的消息', () => {
  const messages: IncomingMessage[] = [
    msg('明天下午三点前把报告交到群里', '1'),
    msg('这个梗太好笑了', '2'),
    msg('周五前提交材料', '3'),
  ];
  const todos = extractByRules(messages, { timeZone: TZ, batchStartedAt: MONDAY_9AM.toISOString() });
  assert.deepEqual(
    todos.map((t) => t.sourceMessageIndex),
    [0, 2],
    '闲聊消息不应变成待办',
  );
});

test('规则抽取的产出一律标记待确认', () => {
  const todos = extractByRules([msg('明天交报告', '1')], { timeZone: TZ, batchStartedAt: MONDAY_9AM.toISOString() });
  assert.equal(todos.length, 1);
  assert.equal(todos[0]?.needsReview, true);
  assert.equal(todos[0]?.confidence, null, '规则产出没有置信度，不能编一个');
});

test('急迫词给出高优先级，可等词给出低优先级', () => {
  assert.equal(
    extractByRules([msg('尽快把这个处理了', '1')], { timeZone: TZ, batchStartedAt: MONDAY_9AM.toISOString() })[0]?.priority,
    'high',
  );
  assert.equal(
    extractByRules([msg('有空时回复我一下', '1')], { timeZone: TZ, batchStartedAt: MONDAY_9AM.toISOString() })[0]?.priority,
    'low',
  );
  assert.equal(extractByRules([msg('交一下材料', '1')], { timeZone: TZ, batchStartedAt: MONDAY_9AM.toISOString() })[0]?.priority, null);
});

function msg(text: string, messageId: string): IncomingMessage {
  return {
    groupId: '111',
    groupName: '测试群',
    senderId: '555',
    senderName: '张三',
    messageId,
    text,
    sentAt: MONDAY_9AM.toISOString(),
  };
}
