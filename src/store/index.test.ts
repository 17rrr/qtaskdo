import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, type Store } from './index.ts';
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
    sourceKind: 'manual',
    sourceExternalId: null,
    sourceCourseId: null,
    sourceCourseName: null,
    sourceSnippet: null,
    sourceUrl: null,
    ...overrides,
  };
}

function chaoxingTodo(overrides: Partial<NewTodo> = {}): NewTodo {
  return sampleTodo({
    sourceKind: 'chaoxing',
    sourceExternalId: 'work-123',
    sourceCourseId: 'course-1',
    sourceCourseName: '数据结构',
    sourceSnippet: '未交',
    sourceUrl: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?workId=123',
    ...overrides,
  });
}

test('迁移可重复执行且写入 schema 版本', () => {
  const store = freshStore();
  store.migrate();
  assert.equal(store.getMeta('schema_version'), '4');
  store.close();
});

test('插入待办后可读回，字段与入参一致', () => {
  const store = freshStore();
  const created = store.insertTodo(chaoxingTodo());
  assert.ok(created);
  assert.equal(created.title, '交实验报告');
  assert.equal(created.status, 'pending');
  assert.equal(created.priority, 'normal');
  assert.equal(created.needsReview, false);
  assert.equal(created.sourceKind, 'chaoxing');
  assert.equal(created.sourceExternalId, 'work-123');
  assert.equal(created.sourceCourseId, 'course-1');
  assert.equal(created.sourceCourseName, '数据结构');
  assert.equal(created.sourceSnippet, '未交');
  assert.match(created.sourceUrl ?? '', /workId=123/);

  const read = store.getTodo(created.id);
  assert.ok(read);
  assert.deepEqual(read, created);
  store.close();
});

test('按来源类型与外部 ID 查重', () => {
  const store = freshStore();
  const assignment = store.insertTodo(chaoxingTodo());

  const found = store.findBySourceExternalId('chaoxing', 'work-123');
  assert.equal(found?.id, assignment.id);
  assert.equal(store.findBySourceExternalId('manual', 'work-123'), null);
  assert.equal(store.findBySourceExternalId('chaoxing', ''), null);
  store.close();
});

test('学习通外部 ID 由唯一索引兜底，重复插入会失败', () => {
  const store = freshStore();
  store.insertTodo(chaoxingTodo());
  assert.throws(() => store.insertTodo(chaoxingTodo()), /UNIQUE/);

  // 手工待办没有外部 ID，不受这个唯一索引影响。
  store.insertTodo(sampleTodo({ title: 'A' }));
  store.insertTodo(sampleTodo({ title: 'B' }));
  store.close();
});

test('待办按截止时间排序，无截止的排最后', () => {
  const store = freshStore();
  store.insertTodo(sampleTodo({ title: '无截止' }));
  store.insertTodo(sampleTodo({ title: '晚', dueAt: '2025-10-28T10:00:00+08:00' }));
  store.insertTodo(sampleTodo({ title: '早', dueAt: '2025-10-27T09:00:00+08:00' }));

  assert.deepEqual(
    store.listTodos().map((t) => t.title),
    ['早', '晚', '无截止'],
  );
  store.close();
});

test('按状态、课程与关键字过滤', () => {
  const store = freshStore();
  const a = store.insertTodo(chaoxingTodo({ title: 'A', sourceCourseId: 'course-1' }));
  store.insertTodo(chaoxingTodo({ title: 'B', sourceExternalId: 'work-2', sourceCourseId: 'course-2' }));
  assert.ok(a);
  store.updateTodo(a.id, { status: 'done' });

  assert.deepEqual(
    store.listTodos({ status: 'pending' }).map((t) => t.title),
    ['B'],
  );
  assert.deepEqual(
    store.listTodos({ courseId: 'course-1' }).map((t) => t.title),
    ['A'],
  );
  assert.deepEqual(
    store.listTodos({ keyword: 'B' }).map((t) => t.title),
    ['B'],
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

test('落文件的库可重新打开并读回数据', () => {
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

test('从旧版 QQ 待办库迁移：保留待办并映射学习通来源', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-migrate-'));
  try {
    const db = new DatabaseSync(join(dir, 'qtaskdo.db'));
    db.exec(`
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, detail TEXT, due_at TEXT, due_at_ms INTEGER,
        status TEXT NOT NULL, priority TEXT,
        needs_review INTEGER NOT NULL DEFAULT 0,
        source_group_id TEXT, source_sender_id TEXT, source_sender_name TEXT,
        source_message_id TEXT, source_snippet TEXT, source_kind TEXT NOT NULL DEFAULT 'qq_group',
        source_url TEXT, ai_confidence REAL, notified_at TEXT, due_notified_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE groups (
        id INTEGER PRIMARY KEY, group_id TEXT NOT NULL UNIQUE,
        name TEXT, watched INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
      );
      CREATE TABLE bot_contacts (
        openid TEXT PRIMARY KEY, user_id TEXT, last_seen_at TEXT
      );
      INSERT INTO todos (
        title, due_at, status, source_kind, source_group_id, source_sender_name,
        source_message_id, source_snippet, source_url, created_at, updated_at
      ) VALUES
        ('学习通作业', '2026-11-09T09:00:00+08:00', 'pending', 'chaoxing',
         'course-1', '数据结构', 'work-1', '未交', 'https://mooc1.chaoxing.com/work?workId=1',
         '2026-11-08T00:00:00.000Z', '2026-11-08T00:00:00.000Z'),
        ('群里的作业', NULL, 'pending', 'qq_group',
         '111', '张三', '1001', '明天交', NULL,
         '2026-11-08T00:00:00.000Z', '2026-11-08T00:00:00.000Z'),
        ('手工待办', NULL, 'done', 'manual',
         NULL, NULL, NULL, NULL, NULL,
         '2026-11-08T00:00:00.000Z', '2026-11-08T00:00:00.000Z');
    `);
    db.close();

    const store = openStore({ dataDir: dir });
    store.migrate();

    const todos = store.listTodos();
    assert.equal(todos.length, 3, '迁移不能丢待办');
    const assignment = todos.find((t) => t.title === '学习通作业');
    assert.ok(assignment);
    assert.equal(assignment.sourceKind, 'chaoxing');
    assert.equal(assignment.sourceExternalId, 'work-1');
    assert.equal(assignment.sourceCourseId, 'course-1');
    assert.equal(assignment.sourceCourseName, '数据结构');
    assert.match(assignment.sourceSnippet ?? '', /未交/);

    const legacy = todos.find((t) => t.title === '群里的作业');
    assert.ok(legacy);
    assert.equal(legacy.sourceKind, 'manual', '旧群消息待办降级为手工待办');
    assert.equal(legacy.sourceExternalId, null);
    assert.equal(legacy.sourceCourseId, null);

    assert.equal(store.getMeta('schema_version'), '4');
    const db2 = new DatabaseSync(join(dir, 'qtaskdo.db'));
    const tables = db2
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as unknown as Array<{ name: string }>;
    const names = tables.map((t) => t.name);
    assert.ok(!names.includes('groups'));
    assert.ok(!names.includes('bot_contacts'));
    db2.close();
    store.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上 SQLite 句柄可能稍后才释放。
    }
  }
});

test('旧库里的重复学习通作业在迁移时保留最新一条，唯一索引不会让启动失败', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-migrate-dup-'));
  try {
    const db = new DatabaseSync(join(dir, 'qtaskdo.db'));
    db.exec(`
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, detail TEXT, due_at TEXT, due_at_ms INTEGER,
        status TEXT NOT NULL, priority TEXT,
        needs_review INTEGER NOT NULL DEFAULT 0,
        source_group_id TEXT, source_sender_id TEXT, source_sender_name TEXT,
        source_message_id TEXT, source_snippet TEXT, source_kind TEXT NOT NULL DEFAULT 'manual',
        source_url TEXT, ai_confidence REAL, notified_at TEXT, due_notified_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO todos (title, status, source_kind, source_group_id, source_message_id,
                         created_at, updated_at)
      VALUES
        ('旧作业', 'pending', 'chaoxing', 'course-1', 'work-1',
         '2026-11-08T00:00:00.000Z', '2026-11-08T00:00:00.000Z'),
        ('新作业', 'pending', 'chaoxing', 'course-1', 'work-1',
         '2026-11-09T00:00:00.000Z', '2026-11-09T00:00:00.000Z');
    `);
    db.close();

    const store = openStore({ dataDir: dir });
    store.migrate();

    const todos = store.listTodos();
    assert.equal(todos.length, 1);
    assert.equal(todos[0]?.title, '新作业', '应保留最新一条');
    assert.equal(store.getMeta('schema_version'), '4');
    store.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录留给系统清理。
    }
  }
});

test('从更早的旧库迁移时也能补出缺失列', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-migrate-v1-'));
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
      VALUES ('旧待办', '2025-10-28T15:00:00+08:00', 'pending',
              '2025-10-27T00:00:00.000Z', '2025-10-27T00:00:00.000Z');
    `);
    db.close();

    const store = openStore({ dataDir: dir });
    store.migrate();

    const todo = store.listTodos()[0];
    assert.equal(todo?.title, '旧待办');
    assert.equal(todo?.sourceKind, 'manual');
    assert.equal(todo?.dueAt, '2025-10-28T15:00:00+08:00');
    assert.equal(store.getMeta('schema_version'), '4');
    store.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录留给系统清理。
    }
  }
});
