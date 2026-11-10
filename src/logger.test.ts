import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from './logger.ts';

test('错误行带 ERROR 前缀，换行被压成单行', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.error('学习通同步失败\nCookie 已失效');

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('ERROR'));
  assert.ok(lines[0]?.includes('Cookie 已失效'));
  assert.ok(!lines[0]?.includes('\n'));
});

test('信息行带 INFO 前缀', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.info('面板已就绪');

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('INFO'));
  assert.ok(lines[0]?.includes('面板已就绪'));
});
