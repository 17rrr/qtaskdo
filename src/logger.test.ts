import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from './logger.ts';

test('消息行包含群号、发送者与文本', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.message({
    groupId: '111',
    groupName: '',
    senderId: '555',
    senderName: '张三',
    messageId: '1001',
    text: '交报告',
    sentAt: '2026-10-26T07:00:00.000Z',
  });

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('111'));
  assert.ok(lines[0]?.includes('张三'));
  assert.ok(lines[0]?.includes('交报告'));
});

test('被过滤的消息在 debug 级别输出原因', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.filtered('group_not_watched');

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('group_not_watched'));
});

test('错误行带 ERROR 前缀', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.error('WS 服务启动失败');

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('ERROR'));
  assert.ok(lines[0]?.includes('WS 服务启动失败'));
});

test('状态变化行带 STATUS 前缀', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.status('connected');

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('STATUS'));
  assert.ok(lines[0]?.includes('connected'));
});

test('文本中的换行被压成空格，保证一行一条', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.message({
    groupId: '111',
    groupName: '',
    senderId: '555',
    senderName: '张三',
    messageId: '1001',
    text: '第一行\n第二行',
    sentAt: '2026-10-26T07:00:00.000Z',
  });

  assert.equal(lines.length, 1);
  assert.ok(!lines[0]?.includes('\n'));
});

test('群名中的换行也被压成单行', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.message({
    groupId: '111',
    groupName: '第一行\n第二行',
    senderId: '555',
    senderName: '张三',
    messageId: '1001',
    text: '交报告',
    sentAt: '2026-10-26T07:00:00.000Z',
  });

  assert.equal(lines.length, 1);
  assert.ok(!lines[0]?.includes('\n'));
  assert.ok(lines[0]?.includes('111'));
  assert.ok(lines[0]?.includes('交报告'));
});
