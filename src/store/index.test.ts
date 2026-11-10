import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, type Store } from './index.ts';
import type { NewAssignment } from '../domain.ts';

function freshStore(overrides: Partial<{ now: () => Date }> = {}): Store {
  const store = openStore({ dataDir: ':memory:', ...overrides });
  store.migrate();
  return store;
}

function sampleAssignment(overrides: Partial<NewAssignment> = {}): NewAssignment {
  return {
    title: '交实验报告',
    detail: null,
    dueAt: null,
    priority: 'normal',
    needsReview: false,
    externalId: 'work-123',
    courseId: 'course-1',
    courseName: '数据结构',
    summary: '未交',
    url: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?workId=123',
    ...overrides,
  };
}

test('迁移可重复执行且写入 schema 版本', () => {
  const store = freshStore();
  store.migrate();
  assert.equal(store.getMeta('schema_version'), '5');
  store.close();
});

test('插入作业后可读回，字段与入参一致', () => {
  const store = freshStore();
  const created = store.insertAssignment(sampleAssignment());
  assert.equal(created.title, '交实验报告');
  assert.equal(created.status, 'pending');
  assert.equal(created.priority, 'normal');
  assert.equal(created.needsReview, false);
  assert.equal(created.externalId, 'work-123');
  assert.equal(created.courseId, 'course-1');
  assert.equal(created.courseName, '数据结构');
  assert.equal(created.summary, '未交');
  assert.match(created.url ?? '', /workId=123/);

  assert.deepEqual(store.getAssignment(created.id), created);
  store.close();
});

test('按学习通作业 ID 查重', () => {
  const store = freshStore();
  const created = store.insertAssignment(sampleAssignment());

  assert.equal(store.findByExternalId('work-123')?.id, created.id);
  assert.equal(store.findByExternalId('missing'), null);
  assert.equal(store.findByExternalId(''), null);
  store.close();
});

test('学习通外部 ID 由唯一索引兜底，重复插入会失败', () => {
  const store = freshStore();
  store.insertAssignment(sampleAssignment());
  assert.throws(() => store.insertAssignment(sampleAssignment()), /UNIQUE/);
  store.close();
});

test('作业按截止时间排序，无截止的排最后', () => {
  const store = freshStore();
  store.insertAssignment(sampleAssignment({ title: '无截止', externalId: 'a' }));
  store.insertAssignment(
    sampleAssignment({ title: '晚', externalId: 'b', dueAt: '2025-10-28T10:00:00+08:00' }),
  );
  store.insertAssignment(
    sampleAssignment({ title: '早', externalId: 'c', dueAt: '2025-10-27T09:00:00+08:00' }),
  );

  assert.deepEqual(
    store.listAssignments().map((a) => a.title),
    ['早', '晚', '无截止'],
  );
  store.close();
});

test('按状态、课程与关键字过滤', () => {
  const store = freshStore();
  const a = store.insertAssignment(sampleAssignment({ title: 'A', courseId: 'course-1' }));
  store.insertAssignment(
    sampleAssignment({ title: 'B', externalId: 'work-2', courseId: 'course-2' }),
  );
  store.updateAssignment(a.id, { status: 'done' });

  assert.deepEqual(
    store.listAssignments({ status: 'pending' }).map((a) => a.title),
    ['B'],
  );
  assert.deepEqual(
    store.listAssignments({ courseId: 'course-1' }).map((a) => a.title),
    ['A'],
  );
  assert.deepEqual(
    store.listAssignments({ keyword: 'B' }).map((a) => a.title),
    ['B'],
  );
  store.close();
});

test('局部更新只动点名的字段', () => {
  const store = freshStore();
  const created = store.insertAssignment(sampleAssignment());

  const updated = store.updateAssignment(created.id, { status: 'done' });
  assert.ok(updated);
  assert.equal(updated.status, 'done');
  assert.equal(updated.title, '交实验报告');

  const cleared = store.updateAssignment(created.id, { detail: null, priority: null });
  assert.ok(cleared);
  assert.equal(cleared.detail, null);
  assert.equal(cleared.priority, null);
  store.close();
});

test('删除作业', () => {
  const store = freshStore();
  const created = store.insertAssignment(sampleAssignment());
  assert.equal(store.deleteAssignment(created.id), true);
  assert.equal(store.getAssignment(created.id), null);
  assert.equal(store.deleteAssignment(created.id), false);
  store.close();
});

test('落文件的库可重新打开并读回数据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-store-'));
  try {
    const first = openStore({ dataDir: dir });
    first.migrate();
    first.insertAssignment(sampleAssignment({ title: '持久化' }));
    first.close();

    const second = openStore({ dataDir: dir });
    second.migrate();
    assert.deepEqual(
      second.listAssignments().map((a) => a.title),
      ['持久化'],
    );
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('从旧版 todos 迁移：只导入学习通作业，其他待办归档不删除', () => {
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
        source_message_id TEXT, source_snippet TEXT, source_kind TEXT NOT NULL DEFAULT 'manual',
        source_url TEXT, ai_confidence REAL, notified_at TEXT, due_notified_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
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

    const assignments = store.listAssignments();
    assert.equal(assignments.length, 1, '只有学习通作业进入作业列表');
    assert.equal(assignments[0]?.externalId, 'work-1');
    assert.equal(assignments[0]?.courseId, 'course-1');
    assert.equal(assignments[0]?.courseName, '数据结构');
    assert.equal(store.getMeta('schema_version'), '5');

    const db2 = new DatabaseSync(join(dir, 'qtaskdo.db'));
    const archived = db2
      .prepare('SELECT title, source_kind FROM legacy_todos ORDER BY id')
      .all() as unknown as Array<{ title: string; source_kind: string }>;
    assert.deepEqual(
      archived.map((row) => `${row.title}:${row.source_kind}`),
      ['群里的作业:qq_group', '手工待办:manual'],
      '非学习通待办应归档而不是删除',
    );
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

test('从 schema v4 迁移：source_external_id 等新列名也能正确导入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-migrate-v4-'));
  try {
    const db = new DatabaseSync(join(dir, 'qtaskdo.db'));
    db.exec(`
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, detail TEXT, due_at TEXT, due_at_ms INTEGER,
        status TEXT NOT NULL, priority TEXT,
        needs_review INTEGER NOT NULL DEFAULT 0,
        source_kind TEXT NOT NULL DEFAULT 'manual',
        source_external_id TEXT, source_course_id TEXT, source_course_name TEXT,
        source_snippet TEXT, source_url TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO todos (
        title, status, source_kind, source_external_id, source_course_id,
        source_course_name, source_snippet, source_url, created_at, updated_at
      ) VALUES
        ('v4 作业', 'pending', 'chaoxing', 'work-v4', 'course-v4', '操作系统',
         '未交', 'https://mooc1.chaoxing.com/work?workId=v4',
         '2026-11-09T00:00:00.000Z', '2026-11-09T00:00:00.000Z');
    `);
    db.close();

    const store = openStore({ dataDir: dir });
    store.migrate();

    const assignments = store.listAssignments();
    assert.equal(assignments.length, 1);
    assert.equal(assignments[0]?.externalId, 'work-v4');
    assert.equal(assignments[0]?.courseId, 'course-v4');
    assert.equal(assignments[0]?.courseName, '操作系统');
    assert.equal(assignments[0]?.url, 'https://mooc1.chaoxing.com/work?workId=v4');
    store.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录留给系统清理。
    }
  }
});

test('旧库里重复的学习通作业只保留最新一条', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-migrate-dup-'));
  try {
    const db = new DatabaseSync(join(dir, 'qtaskdo.db'));
    db.exec(`
      CREATE TABLE todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL, detail TEXT, due_at TEXT,
        status TEXT NOT NULL, priority TEXT,
        needs_review INTEGER NOT NULL DEFAULT 0,
        source_group_id TEXT, source_sender_id TEXT, source_sender_name TEXT,
        source_message_id TEXT, source_snippet TEXT, source_kind TEXT NOT NULL DEFAULT 'manual',
        source_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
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

    const assignments = store.listAssignments();
    assert.equal(assignments.length, 1);
    assert.equal(assignments[0]?.title, '新作业');
    store.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录留给系统清理。
    }
  }
});

test('更早的旧库没有来源列时全部归档，应用仍可启动', () => {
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
      INSERT INTO todos (title, status, created_at, updated_at)
      VALUES ('旧待办', 'pending', '2025-10-27T00:00:00.000Z', '2025-10-27T00:00:00.000Z');
    `);
    db.close();

    const store = openStore({ dataDir: dir });
    store.migrate();

    assert.equal(store.listAssignments().length, 0);
    assert.equal(store.getMeta('schema_version'), '5');
    store.close();
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录留给系统清理。
    }
  }
});
