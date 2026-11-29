import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openConnection } from './connection.ts';
import { migrateSchema, SCHEMA_VERSION } from './schema.ts';

test('版本戳写入失败，旧表、数据和索引不发生部分迁移；解除故障后能重试', (t) => {
  const { db, write } = openConnection({ dataDir: ':memory:' });
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE todos(id INTEGER PRIMARY KEY, title TEXT, status TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO todos VALUES(7, '旧记录', 'done', '', '');
    CREATE TABLE groups(id INTEGER);
    CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT);
    CREATE TRIGGER fail_stamp BEFORE INSERT ON kv WHEN NEW.key = 'schema_version'
      BEGIN SELECT RAISE(ABORT, 'fixture: stamp failed'); END;
  `);
  const schema = () => db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all();
  const before = schema();

  assert.throws(() => migrateSchema(db, write), /fixture: stamp failed/);
  assert.deepEqual(schema(), before);
  assert.equal(db.prepare('SELECT title FROM todos WHERE id=7').get()?.title, '旧记录');

  db.exec('DROP TRIGGER fail_stamp');
  migrateSchema(db, write);
  assert.equal(db.prepare('SELECT title FROM legacy_todos WHERE id=7').get()?.title, '旧记录');
  assert.equal(db.prepare("SELECT value FROM kv WHERE key='schema_version'").get()?.value, String(SCHEMA_VERSION));
});

test('高于当前或无法识别的 schema 版本不会触发旧版清理', (t) => {
  const { db, write } = openConnection({ dataDir: ':memory:' });
  t.after(() => db.close());
  db.exec('CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE groups(id INTEGER)');
  for (const version of [String(SCHEMA_VERSION + 1), 'not-a-version']) {
    db.prepare("INSERT OR REPLACE INTO kv VALUES ('schema_version', ?)").run(version);
    assert.throws(() => migrateSchema(db, write), /不支持的数据库版本/);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='groups'").get()?.n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='assignments'").get()?.n, 0);
    assert.equal(db.prepare("SELECT value FROM kv WHERE key='schema_version'").get()?.value, version);
  }
});

test('兼容已有 assignments 表但缺少排序列：先补列再建索引并回填时间', (t) => {
  const { db, write } = openConnection({ dataDir: ':memory:' });
  t.after(() => db.close());
  const due = '2026-11-26T00:00:00+08:00';
  db.exec(`
    CREATE TABLE assignments(id INTEGER PRIMARY KEY, title TEXT, due_at TEXT, status TEXT,
      course_id TEXT, external_id TEXT);
    INSERT INTO assignments VALUES (1, '排序恢复', '${due}', 'done', 'course', 'work');
  `);
  migrateSchema(db, write);
  migrateSchema(db, write);
  const row = db.prepare('SELECT due_at_ms, status FROM assignments WHERE id=1').get();
  assert.equal(row?.due_at_ms, Date.parse(due));
  assert.equal(row?.status, 'done');
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='idx_assignments_status_due_ms'").get()?.name, 'idx_assignments_status_due_ms');
});
