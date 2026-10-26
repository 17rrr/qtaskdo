import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGroupMessage } from './normalize.ts';

const WATCHED = new Set(['111', '222']);

function groupEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 999,
    group_id: 111,
    message_id: 1001,
    time: 1761500000,
    message: [{ type: 'text', data: { text: '明天下午三点前把报告交到群里' } }],
    sender: { user_id: 555, nickname: '张三', card: '' },
    ...overrides,
  };
}

test('关注群的文本消息被接受', () => {
  const result = normalizeGroupMessage(groupEvent(), WATCHED);
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.message.groupId, '111');
  assert.equal(result.message.senderId, '555');
  assert.equal(result.message.senderName, '张三');
  assert.equal(result.message.text, '明天下午三点前把报告交到群里');
  assert.equal(result.message.messageId, '1001');
});

test('非关注群被过滤', () => {
  const result = normalizeGroupMessage(groupEvent({ group_id: 777 }), WATCHED);
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'group_not_watched');
});

test('非 message 事件（如心跳）被过滤', () => {
  const result = normalizeGroupMessage(groupEvent({ post_type: 'meta_event' }), WATCHED);
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'not_message');
});

test('私聊消息被过滤', () => {
  const result = normalizeGroupMessage(groupEvent({ message_type: 'private' }), WATCHED);
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'not_group');
});

test('纯图片消息被过滤', () => {
  const result = normalizeGroupMessage(
    groupEvent({ message: [{ type: 'image', data: { file: 'a.jpg' } }] }),
    WATCHED,
  );
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'no_text');
});

test('空白文本被过滤', () => {
  const result = normalizeGroupMessage(
    groupEvent({ message: [{ type: 'text', data: { text: '   ' } }] }),
    WATCHED,
  );
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'no_text');
});

test('自己发的消息被过滤', () => {
  const result = normalizeGroupMessage(
    groupEvent({ sender: { user_id: 999, nickname: '我' } }),
    WATCHED,
  );
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'self_message');
});

test('文本与图片混合时只取文本', () => {
  const result = normalizeGroupMessage(
    groupEvent({
      message: [
        { type: 'text', data: { text: '看这个 ' } },
        { type: 'image', data: { file: 'a.jpg' } },
        { type: 'text', data: { text: '记得回复' } },
      ],
    }),
    WATCHED,
  );
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.message.text, '看这个 记得回复');
});

test('有群名片时优先用群名片', () => {
  const result = normalizeGroupMessage(
    groupEvent({ sender: { user_id: 555, nickname: '张三', card: '实验室-张三' } }),
    WATCHED,
  );
  assert.ok(result.ok);
  assert.equal(result.message.senderName, '实验室-张三');
});

test('没有群名片时退回昵称', () => {
  const result = normalizeGroupMessage(
    groupEvent({ sender: { user_id: 555, nickname: '张三', card: '' } }),
    WATCHED,
  );
  assert.ok(result.ok);
  assert.equal(result.message.senderName, '张三');
});

test('两者都没有时退回 QQ 号', () => {
  const result = normalizeGroupMessage(groupEvent({ sender: { user_id: 555 } }), WATCHED);
  assert.ok(result.ok);
  assert.equal(result.message.senderName, '555');
});

test('发送时间换算为 ISO8601', () => {
  const result = normalizeGroupMessage(groupEvent({ time: 1761500000 }), WATCHED);
  assert.ok(result.ok);
  assert.equal(result.message.sentAt, new Date(1761500000 * 1000).toISOString());
});

test('字符串形式的 message 字段也能取到文本', () => {
  const result = normalizeGroupMessage(
    groupEvent({ message: '纯字符串消息', sender: { user_id: 555, nickname: '张三' } }),
    WATCHED,
  );
  assert.ok(result.ok);
  assert.equal(result.message.text, '纯字符串消息');
});

test('缺少 sender 时被过滤', () => {
  const result = normalizeGroupMessage(
    groupEvent({ sender: undefined, user_id: undefined }),
    WATCHED,
  );
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'no_sender');
});
