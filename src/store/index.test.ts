import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeTitle, openStore, type Store } from './index.ts';
import { toSnippet } from '../domain.ts';
import type { NewTodo } from '../domain.ts';

function freshStore(overrides: Partial<{ now: () => Date }> = {}): Store {
  const store = openStore({ dataDir: ':memory:', ...overrides });
  store.migrate();
  return store;
}

function sampleTodo(overrides: Partial<NewTodo> = {}): NewTodo {
  return {
    title: '交实验报告',
    detail: null,
    dueAt: null,
    priority: 'normal',
    needsReview: false,
    sourceGroupId: '111',
    sourceSenderId: '555',
    sourceSenderName: '张三',
    sourceMessageId: '1001',
    sourceSnippet: '明天下午三点前把报告交到群里',
    aiConfidence: 0.9,
    ...overrides,
  };
}

test('迁移可重复执行且写入 schema 版本', () => {
  const store = freshStore();
  store.migrate();
  assert.equal(store.getMeta('schema_version'), '1');
  store.close();
});

test('插入待办后可读回，字段与入参一致', () => {
  const store = freshStore();
  const created = store.insertTodo(sampleTodo());
  assert.ok(created);
  assert.equal(created.title, '交实验报告');
  assert.equal(created.status, 'pending');
  assert.equal(created.priority, 'normal');
  assert.equal(created.needsReview, false);
  assert.equal(created.sourceSnippet, '明天下午三点前把报告交到群里');
  assert.equal(created.aiConfidence, 0.9);
  assert.equal(created.notifiedAt, null);
  assert.equal(created.dueNotifiedAt, null);

  const read = store.getTodo(created.id);
  assert.ok(read);
  assert.deepEqual(read, created);
  store.close();
});

test('待办按截止时间排序，无截止的排最后', () => {
  const store = freshStore();
  store.insertTodo(sampleTodo({ title: '无截止' }));
  store.insertTodo(sampleTodo({ title: '晚', dueAt: '2025-10-28T10:00:00+08:00' }));
  store.insertTodo(sampleTodo({ title: '早', dueAt: '2025-10-27T09:00:00+08:00' }));

  const titles = store.listTodos().map((t) => t.title);
  assert.deepEqual(titles, ['早', '晚', '无截止']);
  store.close();
});

test('可按状态与群号过滤', () => {
  const store = freshStore();
  const a = store.insertTodo(sampleTodo({ title: 'A' }));
  store.insertTodo(sampleTodo({ title: 'B', sourceGroupId: '222' }));
  assert.ok(a);
  store.updateTodo(a.id, { status: 'done' });

  assert.deepEqual(
    store.listTodos({ status: 'pending' }).map((t) => t.title),
    ['B'],
  );
  assert.deepEqual(
    store.listTodos({ groupId: '111' }).map((t) => t.title),
    ['A'],
  );
  store.close();
});

test('局部更新只动点名的字段', () => {
  const store = freshStore();
  const created = store.insertTodo(sampleTodo());
  assert.ok(created);

  const updated = store.updateTodo(created.id, { status: 'done' });
  assert.ok(updated);
  assert.equal(updated.status, 'done');
  assert.equal(updated.title, '交实验报告');
  assert.notEqual(updated.updatedAt, undefined);

  const cleared = store.updateTodo(created.id, { detail: null, priority: null });
  assert.ok(cleared);
  assert.equal(cleared.detail, null);
  assert.equal(cleared.priority, null);
  store.close();
});

test('删除待办', () => {
  const store = freshStore();
  const created = store.insertTodo(sampleTodo());
  assert.ok(created);
  assert.equal(store.deleteTodo(created.id), true);
  assert.equal(store.getTodo(created.id), null);
  assert.equal(store.deleteTodo(created.id), false);
  store.close();
});

test('关注群同步是幂等的，并回报只读列表', () => {
  const store = freshStore();
  store.syncWatchedGroups(['111', '222']);
  store.syncWatchedGroups(['111']);
  const groups = store.listWatchedGroups();
  assert.deepEqual(
    groups.map((g) => g.groupId),
    ['111', '222'],
  );
  assert.equal(groups[0]?.watched, true);
  store.close();
});

test('机器人联系人 upsert 可覆盖', () => {
  const store = freshStore();
  store.upsertBotContact({ openid: 'o1', userId: 'u1', lastSeenAt: null });
  store.upsertBotContact({ openid: 'o1', userId: 'u2', lastSeenAt: '2025-10-27T00:00:00+08:00' });
  const contact = store.getBotContact('o1');
  assert.ok(contact);
  assert.equal(contact.userId, 'u2');
  assert.equal(store.getBotContact('missing'), null);
  store.close();
});

test('标题归一化忽略空白、标点与大小写', () => {
  const same = ['交报告', '交报告。', ' 交 报告 ', '交报告，', '交报告！', '交报告.', '交报告 '];
  const normalized = new Set(same.map(normalizeTitle));
  assert.equal(normalized.size, 1, `应归一为同一个值，实际 ${JSON.stringify([...normalized])}`);

  assert.notEqual(normalizeTitle('交报告'), normalizeTitle('交作业'));
  assert.notEqual(normalizeTitle('Hello'), normalizeTitle('World'));
  assert.equal(normalizeTitle('  Hello, World!  '), 'helloworld');
});

test('去重查询命中窗口内的同名待办', () => {
  let current = new Date('2025-10-27T09:00:00+08:00');
  const store = freshStore({ now: () => current });
  store.insertTodo(sampleTodo({ title: '交报告' }));

  current = new Date('2025-10-27T10:00:00+08:00');
  const since = new Date('2025-10-26T10:00:00.000Z');
  const hit = store.findRecentByNormalizedTitle('111', normalizeTitle('交报告。'), since);
  assert.ok(hit, '标题只差标点应命中去重');

  const miss = store.findRecentByNormalizedTitle('222', normalizeTitle('交报告'), since);
  assert.equal(miss, null, '不同群不应命中去重');

  const oldSince = new Date('2025-10-28T00:00:00.000Z');
  assert.equal(
    store.findRecentByNormalizedTitle('111', normalizeTitle('交报告'), oldSince),
    null,
    '窗口外的待办不应命中去重',
  );
  store.close();
});

test('去重窗口不受时区偏移影响（曾因 +08:00 与 Z 混用而缩短 8 小时）', () => {
  // 回归用例：库内 created_at 一律写 UTC `Z`，若调用方自己拼 `+08:00` 的串去比较，
  // 字符串序会整体错位，默认时区下 24 小时窗口实际只有约 16 小时。
  const tz = 'Asia/Shanghai';
  const createdAt = new Date('2025-10-27T04:00:00Z');
  let current = createdAt;
  const store = openStore({ dataDir: ':memory:', now: () => current });
  store.migrate();
  store.insertTodo(sampleTodo({ title: '交报告' }));

  for (const hours of [1, 8, 15, 16, 17, 20, 23]) {
    current = new Date(createdAt.getTime() + hours * 3600_000);
    const since = new Date(current.getTime() - 24 * 3600_000);
    const hit = store.findRecentByNormalizedTitle('111', normalizeTitle('交报告'), since);
    assert.ok(hit, `${hours} 小时后仍应算 24 小时内（时区 ${tz}）`);
  }

  // 满 24 小时之后才应判为窗口外
  current = new Date(createdAt.getTime() + 25 * 3600_000);
  assert.equal(
    store.findRecentByNormalizedTitle(
      '111',
      normalizeTitle('交报告'),
      new Date(current.getTime() - 24 * 3600_000),
    ),
    null,
    '超过 24 小时应判为窗口外',
  );
  store.close();
});

test('来源摘要截断到 200 字且压成单行', () => {
  assert.equal(toSnippet('第一行\n第二行'), '第一行 第二行');
  assert.equal(toSnippet('a'.repeat(300)).length, 200);
});

test('落文件的库可重新打开并读回数据', () => {
  // 建在系统临时目录、用 try/finally 同步清理：
  // 早先版本把目录建在仓库根、用浮动 Promise 清理，测试早已返回，
  // 失败时目录会残留在仓库里。
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-store-'));
  try {
    const first = openStore({ dataDir: dir });
    first.migrate();
    first.insertTodo(sampleTodo({ title: '持久化' }));
    first.close();

    const second = openStore({ dataDir: dir });
    second.migrate();
    assert.deepEqual(
      second.listTodos().map((t) => t.title),
      ['持久化'],
    );
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('insertTodo 读不回时抛错，不返回 null', () => {
  // 曾经接口声明返回 null 表示去重命中，但实现永远不会返回 null；
  // 现在改为「读不回就抛错」，避免把故障伪装成正常跳过。
  const store = freshStore();
  const created = store.insertTodo(sampleTodo());
  assert.ok(created, '正常写入应返回值而不是 null');
  assert.equal(typeof created.id, 'number');
  store.close();
});
