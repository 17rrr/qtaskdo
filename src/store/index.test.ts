import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  const since = '2025-10-26T10:00:00.000Z';
  const hit = store.findRecentByNormalizedTitle('111', normalizeTitle('交报告。'), since);
  assert.ok(hit, '标题只差标点应命中去重');

  const miss = store.findRecentByNormalizedTitle('222', normalizeTitle('交报告'), since);
  assert.equal(miss, null, '不同群不应命中去重');

  const oldSince = '2025-10-28T00:00:00.000Z';
  assert.equal(
    store.findRecentByNormalizedTitle('111', normalizeTitle('交报告'), oldSince),
    null,
    '窗口外的待办不应命中去重',
  );
  store.close();
});

test('来源摘要截断到 200 字且压成单行', () => {
  assert.equal(toSnippet('第一行\n第二行'), '第一行 第二行');
  assert.equal(toSnippet('a'.repeat(300)).length, 200);
});

test('落文件的库可重新打开并读回数据', () => {
  const dir = `data-test-${process.pid}-${Date.now()}`;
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

  // 清理：删掉临时目录
  import('node:fs').then(({ rmSync }) => rmSync(dir, { recursive: true, force: true }));
});
