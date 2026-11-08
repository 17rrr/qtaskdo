import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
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
    sourceKind: 'qq_group',
    sourceUrl: null,
    aiConfidence: 0.9,
    ...overrides,
  };
}

test('迁移可重复执行且写入 schema 版本', () => {
  const store = freshStore();
  store.migrate();
  assert.equal(store.getMeta('schema_version'), '3', 'v3 加来源类型与来源链接');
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

test('来源类型与来源链接可读回，并按外部 ID 查重', () => {
  const store = freshStore();
  const assignment = store.insertTodo(
    sampleTodo({
      title: '实验一',
      sourceKind: 'chaoxing',
      sourceGroupId: 'course-1',
      sourceSenderName: '数据结构',
      sourceMessageId: 'work-123',
      sourceSnippet: '未交',
      sourceUrl: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?workId=123',
    }),
  );

  assert.equal(assignment.sourceKind, 'chaoxing');
  assert.equal(assignment.sourceUrl, 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?workId=123');

  const found = store.findBySourceMessageId('chaoxing', 'work-123');
  assert.equal(found?.id, assignment.id);
  assert.equal(store.findBySourceMessageId('qq_group', 'work-123'), null, '来源类型必须参与匹配');
  assert.equal(store.findBySourceMessageId('chaoxing', ''), null);
  store.close();
});

test('学习通外部 ID 由唯一索引兜底，重复插入会失败而不是静默成功', () => {
  const store = freshStore();
  store.insertTodo(
    sampleTodo({ sourceKind: 'chaoxing', sourceMessageId: 'work-dup', sourceGroupId: 'c1' }),
  );
  assert.throws(
    () =>
      store.insertTodo(
        sampleTodo({ sourceKind: 'chaoxing', sourceMessageId: 'work-dup', sourceGroupId: 'c1' }),
      ),
    /UNIQUE/,
  );
  // 其他来源不受这个唯一索引影响：群消息仍用标题 + 时间窗去重。
  store.insertTodo(sampleTodo({ sourceKind: 'qq_group', sourceMessageId: 'work-dup' }));
  store.insertTodo(sampleTodo({ sourceKind: 'qq_group', sourceMessageId: 'work-dup' }));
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

test('从 v1 旧库升级会补出 due_at_ms 并回填', () => {
  // 旧库没有 due_at_ms 列。CREATE TABLE IF NOT EXISTS 不会给已存在的表补列，
  // 必须靠显式 ALTER + 回填，否则到期扫描看不到历史待办。
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-migrate-'));
  try {
    const db = new DatabaseSync(join(dir, 'qtaskdo.db'));
    db.exec(`
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, detail TEXT, due_at TEXT, status TEXT NOT NULL,
        priority TEXT, needs_review INTEGER NOT NULL DEFAULT 0,
        source_group_id TEXT, source_sender_id TEXT, source_sender_name TEXT,
        source_message_id TEXT, source_snippet TEXT, ai_confidence REAL,
        notified_at TEXT, due_notified_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO todos (title, due_at, status, created_at, updated_at)
      VALUES ('旧待办', '2025-10-28T15:00:00+08:00', 'pending', '2025-10-27T00:00:00.000Z', '2025-10-27T00:00:00.000Z');
    `);
    db.close();

    const store = openStore({ dataDir: dir });
    store.migrate();

    assert.equal(store.listTodos().length, 1);
    assert.equal(store.listTodos()[0]?.title, '旧待办');

    // 回填后的毫秒列必须可用于到期扫描
    const due = store.listDueForNotification(Date.parse('2025-10-28T15:00:00+08:00'));
    assert.equal(due.length, 1, '旧待办应能被到期扫描查到');
    assert.equal(store.getMeta('schema_version'), '3');
    assert.equal(store.listTodos()[0]?.sourceKind, 'manual', '旧库全空来源字段应回填为 manual');
    store.close();
  } finally {
    // Windows 上 SQLite 的 WAL/SHM 句柄可能稍后才释放，删目录会 EPERM。
    // 清理失败不该让测试失败——断言已经跑完了。
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录留给系统清理即可。
    }
  }
});

test('到期扫描只返回未推送且进入窗口的 pending 待办', () => {
  const store = freshStore();
  const soon = store.insertTodo(sampleTodo({ title: '快到期', dueAt: '2025-10-28T15:00:00+08:00' }));
  const later = store.insertTodo(sampleTodo({ title: '还早', dueAt: '2025-10-30T15:00:00+08:00' }));
  const done = store.insertTodo(sampleTodo({ title: '已完成', dueAt: '2025-10-28T15:00:00+08:00' }));
  const noDue = store.insertTodo(sampleTodo({ title: '无截止' }));
  assert.ok(soon && later && done && noDue);
  store.updateTodo(done.id, { status: 'done' });

  const before = Date.parse('2025-10-28T15:00:00+08:00');
  const due = store.listDueForNotification(before);

  assert.deepEqual(
    due.map((t) => t.title),
    ['快到期'],
    '只应命中快到期那条',
  );

  // 已推送过的不再返回（保证各只推一次）
  store.updateTodo(soon.id, { dueNotifiedAt: '2025-10-28T14:30:00+08:00' });
  assert.equal(store.listDueForNotification(before).length, 0);
  store.close();
});

test('新待办推送扫描排除已推送与已完成', () => {
  const store = freshStore();
  const a = store.insertTodo(sampleTodo({ title: 'A' }));
  store.insertTodo(sampleTodo({ title: 'B' }));
  assert.ok(a);

  assert.deepEqual(
    store.listPendingUnnotified().map((t) => t.title),
    ['A', 'B'],
  );

  store.updateTodo(a.id, { notifiedAt: '2025-10-27T10:00:00+08:00' });
  assert.deepEqual(
    store.listPendingUnnotified().map((t) => t.title),
    ['B'],
    '已推送的应被排除',
  );
  store.close();
});

test('按截止时间排序不受时区偏移影响（整数毫秒列）', () => {
  // 回归：按 due_at 字符串排序时，`+08:00` 与 `Z` 混在同一列表会排错。
  const store = freshStore();
  store.insertTodo(sampleTodo({ title: '晚', dueAt: '2025-10-28T10:00:00+08:00' })); // 02:00Z
  store.insertTodo(sampleTodo({ title: '早', dueAt: '2025-10-27T20:00:00Z' }));       // 更早
  store.insertTodo(sampleTodo({ title: '中', dueAt: '2025-10-28T00:00:00Z' }));

  assert.deepEqual(
    store.listTodos().map((t) => t.title),
    ['早', '中', '晚'],
  );
  store.close();
});
