import type { DatabaseSync } from 'node:sqlite';
import type { Write } from './types.ts';
import { legacyText, numberValue, textOrNull, textValue, toEpochMs } from './rows.ts';
import { readMeta } from './meta.ts';

/**
 * 建表、索引与历史数据迁移。
 *
 * 迁移只在 `Store.migrate()` 里调用；`openStore()` 不自动迁移，
 * 这样测试和调用方仍然可以先打开库、再决定何时升级。
 *
 * 这里统一用 `prepare(...).run()` 执行单条语句，而不是 `exec` 多语句脚本：
 * 每条 DDL 都能单独看到，失败时也容易定位是哪一条。
 */

export const SCHEMA_VERSION = 5;

const ASSIGNMENTS_COLUMNS_SQL = `
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    title               TEXT NOT NULL,
    detail              TEXT,
    due_at              TEXT,
    due_at_ms           INTEGER,
    status              TEXT NOT NULL,
    priority            TEXT,
    needs_review        INTEGER NOT NULL DEFAULT 0,
    external_id         TEXT NOT NULL,
    course_id           TEXT,
    course_name         TEXT,
    summary             TEXT,
    url                 TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
`;

export const CREATE_ASSIGNMENTS_SQL = `CREATE TABLE assignments (${ASSIGNMENTS_COLUMNS_SQL})`;
export const CREATE_ASSIGNMENTS_IF_NOT_EXISTS_SQL =
  `CREATE TABLE IF NOT EXISTS assignments (${ASSIGNMENTS_COLUMNS_SQL})`;

export const CREATE_INDEXES_SQL = [
  `CREATE INDEX IF NOT EXISTS idx_assignments_status_due_ms
    ON assignments(status, due_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_assignments_course
    ON assignments(course_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_assignments_external_id
    ON assignments(external_id)`,
];

export const CREATE_LEGACY_TODOS_SQL = `
  CREATE TABLE IF NOT EXISTS legacy_todos (
    id            INTEGER PRIMARY KEY,
    title         TEXT NOT NULL,
    detail        TEXT,
    due_at        TEXT,
    status        TEXT NOT NULL,
    priority      TEXT,
    needs_review  INTEGER NOT NULL DEFAULT 0,
    source_kind   TEXT,
    external_id   TEXT,
    course_id     TEXT,
    course_name   TEXT,
    summary       TEXT,
    url           TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  )
`;

const CREATE_KV_SQL = `
  CREATE TABLE IF NOT EXISTS kv (
    key   TEXT PRIMARY KEY,
    value TEXT
  )
`;

/** 单条语句入口；调用方只传本文件里的常量或写死的 PRAGMA/事务语句。 */
function runStatement(db: DatabaseSync, sql: string): void {
  db.prepare(sql).run();
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as unknown as { present: number } | undefined;
  return row !== undefined;
}

function tableColumns(db: DatabaseSync, name: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${name})`).all() as unknown as Array<{
    name: string;
  }>;
  return new Set(rows.map((column) => column.name));
}

/**
 * 把旧版 todos 表迁移为只含学习通作业的 assignments 表。
 *
 * - 有 external_id 的学习通行进入 assignments；重复 external_id 保留最新一条。
 * - 其余行（旧 QQ 群待办、手工待办、缺少作业 ID 的脏数据）归档到 legacy_todos，
 *   不删除数据，但不再出现在作业列表里。
 */
function migrateTodosTable(
  db: DatabaseSync,
  columns: Set<string>,
  importAssignments: boolean,
): void {
  const rows = db
    .prepare('SELECT * FROM todos')
    .all() as unknown as Array<Record<string, unknown>>;

  runStatement(db, CREATE_LEGACY_TODOS_SQL);
  if (importAssignments) runStatement(db, CREATE_ASSIGNMENTS_SQL);

  const archive = db.prepare(`
    INSERT OR IGNORE INTO legacy_todos (
      id, title, detail, due_at, status, priority, needs_review,
      source_kind, external_id, course_id, course_name, summary, url,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insert = db.prepare(`
    INSERT INTO assignments (
      id, title, detail, due_at, due_at_ms, status, priority, needs_review,
      external_id, course_id, course_name, summary, url, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // 同一作业的历史重复行只保留最新一条。Map 的 value 以 id 较大者为准。
  const assignments = new Map<string, Record<string, unknown>>();
  const archived: Array<Record<string, unknown>> = [];

  for (const row of rows) {
    const externalId = legacyText(columns, row, 'source_external_id', 'source_message_id');
    const isChaoxing = columns.has('source_kind') && row.source_kind === 'chaoxing';
    if (!importAssignments || !isChaoxing || externalId === null || externalId === '') {
      archived.push(row);
      continue;
    }
    const current = assignments.get(externalId);
    if (current === undefined || numberValue(row.id) > numberValue(current.id)) {
      assignments.set(externalId, row);
    }
  }

  for (const row of archived) {
    archive.run(
      numberValue(row.id),
      textValue(row.title),
      textOrNull(row.detail),
      textOrNull(row.due_at),
      textValue(row.status),
      textOrNull(row.priority),
      numberValue(row.needs_review),
      columns.has('source_kind') ? textOrNull(row.source_kind) : null,
      legacyText(columns, row, 'source_external_id', 'source_message_id'),
      legacyText(columns, row, 'source_course_id', 'source_group_id'),
      legacyText(columns, row, 'source_course_name', 'source_sender_name'),
      textOrNull(row.source_snippet),
      columns.has('source_url') ? textOrNull(row.source_url) : null,
      textValue(row.created_at),
      textValue(row.updated_at),
    );
  }

  for (const [externalId, row] of assignments) {
    const dueAt = textOrNull(row.due_at);
    insert.run(
      numberValue(row.id),
      textValue(row.title),
      textOrNull(row.detail),
      dueAt,
      toEpochMs(dueAt),
      textValue(row.status),
      textOrNull(row.priority),
      numberValue(row.needs_review),
      externalId,
      legacyText(columns, row, 'source_course_id', 'source_group_id'),
      legacyText(columns, row, 'source_course_name', 'source_sender_name'),
      textOrNull(row.source_snippet),
      columns.has('source_url') ? textOrNull(row.source_url) : null,
      textValue(row.created_at),
      textValue(row.updated_at),
    );
  }

  runStatement(db, 'DROP TABLE todos');
}

/** 旧库没有 due_at_ms：启动时按 due_at 补一次，排序才不会错。 */
function backfillDueMs(db: DatabaseSync): void {
  const rows = db
    .prepare('SELECT id, due_at FROM assignments WHERE due_at IS NOT NULL AND due_at_ms IS NULL')
    .all() as unknown as Array<{ id: number; due_at: string }>;
  if (rows.length === 0) return;
  const update = db.prepare('UPDATE assignments SET due_at_ms = ? WHERE id = ?');
  for (const row of rows) {
    const parsed = Date.parse(row.due_at);
    if (!Number.isNaN(parsed)) update.run(parsed, row.id);
  }
}

/** 旧客户端打开新版本的库时应拒绝写入，而不是按旧规则清理表。 */
function readSchemaVersion(db: DatabaseSync): number | null {
  const raw = tableExists(db, 'kv') ? readMeta(db, 'schema_version') : null;
  if (raw === null) return null;
  const version = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(version) || version > SCHEMA_VERSION) {
    throw new Error(`不支持的数据库版本：${raw}（当前支持至 ${SCHEMA_VERSION}）；请使用相应版本的 qtaskdo`);
  }
  return version;
}

/** 旧表、索引与版本戳属于同一次升级；任何一步失败都要能原样重试。 */
export function migrateSchema(db: DatabaseSync, write: Write): void {
  write('升级数据库', () => {
    const version = readSchemaVersion(db);
    const hasAssignments = tableExists(db, 'assignments');
    if (tableExists(db, 'todos')) {
      // 回滚后重新升级且新旧表共存时，只归档旧表，避免主键冲突。
      migrateTodosTable(db, tableColumns(db, 'todos'), !hasAssignments);
    } else if (!hasAssignments) {
      runStatement(db, CREATE_ASSIGNMENTS_IF_NOT_EXISTS_SQL);
    }
    if (hasAssignments && !tableColumns(db, 'assignments').has('due_at_ms')) {
      runStatement(db, 'ALTER TABLE assignments ADD COLUMN due_at_ms INTEGER');
    }
    for (const sql of CREATE_INDEXES_SQL) runStatement(db, sql);
    runStatement(db, CREATE_KV_SQL);
    runStatement(db, 'DROP TABLE IF EXISTS groups');
    runStatement(db, 'DROP TABLE IF EXISTS bot_contacts');
    backfillDueMs(db);

    if (version !== SCHEMA_VERSION) {
      db.prepare(
        `INSERT INTO kv (key, value) VALUES ('schema_version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(SCHEMA_VERSION));
    }
  });
}
