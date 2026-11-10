import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  TODO_SOURCE_KINDS,
  type NewTodo,
  type Todo,
  type TodoPriority,
  type TodoSourceKind,
  type TodoStatus,
} from '../domain.ts';

/**
 * SQLite 存储层。
 *
 * 约定：
 * - 所有写操作在事务内，失败重试三次后抛错 —— 不静默丢数据。
 * - 时间字段一律存带偏移的 ISO8601 字符串，字符串比较与瞬时比较同序（同一时区下）。
 * - 只保存作业元信息与 200 字摘要，不落库完整平台页面。
 */

export interface Store {
  /** 建表与迁移，启动时调用一次 */
  migrate(): void;
  /** 待办写入。命中去重由调用方在写入前查询判断，本方法总是返回新建的行。 */
  insertTodo(todo: NewTodo): Todo;
  getTodo(id: number): Todo | null;
  listTodos(filter?: TodoFilter): Todo[];
  updateTodo(id: number, patch: TodoPatch): Todo | null;
  deleteTodo(id: number): boolean;
  /**
   * 按来源类型与外部 ID 查重。学习通作业用 workId/taskrefId 去重，
   * 重跑同步不会重复入库。
   */
  findBySourceExternalId(
    sourceKind: TodoSourceKind,
    sourceExternalId: string,
  ): Todo | null;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  close(): void;
}

export interface TodoFilter {
  status?: TodoStatus;
  courseId?: string;
  keyword?: string;
  limit?: number;
}

export interface TodoPatch {
  title?: string;
  detail?: string | null;
  dueAt?: string | null;
  status?: TodoStatus;
  priority?: TodoPriority | null;
  needsReview?: boolean;
  /** 来源元信息可由同步器在平台内容变化时更新；sourceKind / sourceExternalId 是身份，不可改。 */
  sourceCourseName?: string | null;
  sourceSnippet?: string | null;
  sourceUrl?: string | null;
}

const SCHEMA_VERSION = 4;
const WRITE_RETRY_LIMIT = 3;

const CREATE_TODOS_SQL = `
  CREATE TABLE todos (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    title               TEXT NOT NULL,
    detail              TEXT,
    due_at              TEXT,
    due_at_ms           INTEGER,
    status              TEXT NOT NULL,
    priority            TEXT,
    needs_review        INTEGER NOT NULL DEFAULT 0,
    source_kind         TEXT NOT NULL DEFAULT 'manual',
    source_external_id  TEXT,
    source_course_id    TEXT,
    source_course_name  TEXT,
    source_snippet      TEXT,
    source_url          TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
  )
`;

const CREATE_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_todos_status_due_ms
    ON todos(status, due_at_ms);
  CREATE INDEX IF NOT EXISTS idx_todos_course
    ON todos(source_course_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_todos_chaoxing_source
    ON todos(source_kind, source_external_id)
    WHERE source_kind = 'chaoxing' AND source_external_id IS NOT NULL;
`;

/**
 * 判断这个错误是否值得重试。
 * SQLite 的「库被锁/忙」是暂时性的，等一下就过去；其余的（约束冲突、SQL 写错、
 * 类型不符）重试多少次结果都一样，立刻抛出才能让调用方看到真正原因。
 */
function isRetryable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code === 'SQLITE_PROTOCOL') {
      return true;
    }
  }
  return /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(error.message);
}

/** 数据库行形状。node:sqlite 返回 unknown 值的对象，这里显式收窄。 */
interface TodoRow {
  id: number;
  title: string;
  detail: string | null;
  due_at: string | null;
  due_at_ms: number | null;
  status: string;
  priority: string | null;
  needs_review: number;
  source_kind: string;
  source_external_id: string | null;
  source_course_id: string | null;
  source_course_name: string | null;
  source_snippet: string | null;
  source_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface OpenStoreOptions {
  /** 目录（落 dataDir/qtaskdo.db）或 `:memory:` */
  dataDir: string;
  /** 当前时间来源，便于测试注入 */
  now?: () => Date;
  /** 写失败重试次数上限，测试可调小 */
  retryLimit?: number;
}

export function openStore(options: OpenStoreOptions): Store {
  const now = options.now ?? ((): Date => new Date());
  const retryLimit = options.retryLimit ?? WRITE_RETRY_LIMIT;

  let location: string;
  if (options.dataDir === ':memory:') {
    location = ':memory:';
  } else {
    mkdirSync(options.dataDir, { recursive: true });
    location = join(options.dataDir, 'qtaskdo.db');
  }

  const db = new DatabaseSync(location);

  // WAL 让读写并发更稳；内存库不支持 WAL，忽略失败即可。
  try {
    db.exec('PRAGMA journal_mode = WAL');
  } catch {
    // 内存库或受限文件系统：继续用默认 journal 模式。
  }
  db.exec('PRAGMA foreign_keys = ON');

  const timestamp = (): string => {
    // 所有入库时间统一为 UTC 的 ISO8601（`Z`、固定 24 字符、毫秒定长）。
    // 库里需要按时间做字符串比较（排序），定长同格式是这种比较成立的前提。
    return toStorageTime(now());
  };

  /**
   * 在事务里执行写操作，失败重试。
   *
   * 只重试「等一下可能就好了」的错误（库被锁、磁盘忙）：这类重试有意义。
   * 约束冲突、语法错误这类重试多少次都不会成功的，立刻抛出原始错误。
   */
  function write<T>(label: string, action: () => T): T {
    let lastError: unknown;
    for (let attempt = 1; attempt <= retryLimit; attempt += 1) {
      try {
        db.exec('BEGIN IMMEDIATE');
        const result = action();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // 事务可能已由 SQLite 回滚，忽略。
        }
        if (!isRetryable(error)) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`${label} 失败（不可重试）：${message}`);
        }
        lastError = error;
      }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`${label} 失败（已重试 ${retryLimit} 次）：${message}`);
  }

  const insertTodoStmt = (): ReturnType<DatabaseSync['prepare']> =>
    db.prepare(`
      INSERT INTO todos (
        title, detail, due_at, due_at_ms, status, priority, needs_review,
        source_kind, source_external_id, source_course_id, source_course_name,
        source_snippet, source_url, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

  /** 把带偏移的 ISO 时间换算成 epoch 毫秒。无法解析返回 null。 */
  function toEpochMs(iso: string | null): number | null {
    if (iso === null) return null;
    const parsed = Date.parse(iso);
    return Number.isNaN(parsed) ? null : parsed;
  }

  function tableColumns(name: string): Set<string> {
    const rows = db.prepare(`PRAGMA table_info(${name})`).all() as unknown as Array<{
      name: string;
    }>;
    return new Set(rows.map((column) => column.name));
  }

  /**
   * 把旧版 QQ 待办库重建为新 schema。
   *
   * 旧库的列名来自群消息模型；这里只保留待办本身（标题/详情/截止/状态），
   * 学习通来源映射到 course/external 字段，其余来源统一降级为手工待办。
   * 迁移不删除任何待办行。
   */
  function migrateLegacy(columns: Set<string>): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      // 先拿写锁再读，避免另一个进程在读取与重建之间插入新待办。
      const rows = db
        .prepare('SELECT * FROM todos')
        .all() as unknown as Array<Record<string, unknown>>;
      db.exec('DROP TABLE IF EXISTS todos_v3');
      db.exec('ALTER TABLE todos RENAME TO todos_v3');
      db.exec(CREATE_TODOS_SQL);

      const insert = db.prepare(`
        INSERT INTO todos (
          id, title, detail, due_at, due_at_ms, status, priority, needs_review,
          source_kind, source_external_id, source_course_id, source_course_name,
          source_snippet, source_url, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const row of rows) {
        const isChaoxing = columns.has('source_kind') && row.source_kind === 'chaoxing';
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
          isChaoxing ? 'chaoxing' : 'manual',
          isChaoxing ? textOrNull(row.source_message_id) : null,
          isChaoxing ? textOrNull(row.source_group_id) : null,
          isChaoxing ? textOrNull(row.source_sender_name) : null,
          textOrNull(row.source_snippet),
          columns.has('source_url') ? textOrNull(row.source_url) : null,
          textValue(row.created_at),
          textValue(row.updated_at),
        );
      }

      db.exec('DROP TABLE todos_v3');
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // SQLite 可能已经回滚。
      }
      throw error;
    }
  }

  function backfillDueMs(): void {
    const rows = db
      .prepare('SELECT id, due_at FROM todos WHERE due_at IS NOT NULL AND due_at_ms IS NULL')
      .all() as unknown as Array<{ id: number; due_at: string }>;
    if (rows.length === 0) return;
    const update = db.prepare('UPDATE todos SET due_at_ms = ? WHERE id = ?');
    for (const row of rows) {
      const parsed = Date.parse(row.due_at);
      if (!Number.isNaN(parsed)) update.run(parsed, row.id);
    }
  }

  /** 库里的 source_kind 是 TEXT；不认识的旧值/脏值按手工待办处理。 */
  function parseSourceKind(raw: string): TodoSourceKind {
    return (TODO_SOURCE_KINDS as readonly string[]).includes(raw)
      ? (raw as TodoSourceKind)
      : 'manual';
  }

  function rowToTodo(row: TodoRow): Todo {
    return {
      id: row.id,
      title: row.title,
      detail: row.detail,
      dueAt: row.due_at,
      status: row.status as TodoStatus,
      priority: row.priority as TodoPriority | null,
      needsReview: row.needs_review === 1,
      sourceKind: parseSourceKind(row.source_kind),
      sourceExternalId: row.source_external_id,
      sourceCourseId: row.source_course_id,
      sourceCourseName: row.source_course_name,
      sourceSnippet: row.source_snippet,
      sourceUrl: row.source_url,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function readMeta(key: string): string | null {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as unknown as
      | { value: string | null }
      | undefined;
    return row === undefined ? null : row.value;
  }

  const store: Store = {
    migrate(): void {
      const columns = tableColumns('todos');
      if (columns.has('source_group_id')) {
        migrateLegacy(columns);
      } else {
        db.exec(CREATE_TODOS_SQL.replace('CREATE TABLE todos', 'CREATE TABLE IF NOT EXISTS todos'));
      }

      // 旧库可能因为历史版本没有唯一索引而留下同一作业的重复行。
      // 唯一索引创建前先保留最新一行，否则迁移会在建索引时失败，且下次启动仍失败。
      db.exec(`
        DELETE FROM todos
        WHERE source_kind = 'chaoxing'
          AND source_external_id IS NOT NULL
          AND id NOT IN (
            SELECT MAX(id) FROM todos
            WHERE source_kind = 'chaoxing' AND source_external_id IS NOT NULL
            GROUP BY source_external_id
          )
      `);
      db.exec(CREATE_INDEXES_SQL);
      db.exec(`
        CREATE TABLE IF NOT EXISTS kv (
          key   TEXT PRIMARY KEY,
          value TEXT
        )
      `);
      // 旧版 QQ / NapCat 的表不再有任何读写方；删表不会碰到 todos。
      db.exec('DROP TABLE IF EXISTS groups');
      db.exec('DROP TABLE IF EXISTS bot_contacts');

      backfillDueMs();

      const current = readMeta('schema_version');
      if (current === null || Number(current) < SCHEMA_VERSION) {
        write('写入 schema 版本', () => {
          db.prepare(
            `INSERT INTO kv (key, value) VALUES ('schema_version', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          ).run(String(SCHEMA_VERSION));
        });
      }
    },

    insertTodo(todo: NewTodo): Todo {
      const at = timestamp();
      const created = write('写入待办', () => {
        const result = insertTodoStmt().run(
          todo.title,
          todo.detail,
          todo.dueAt,
          toEpochMs(todo.dueAt),
          'pending',
          todo.priority,
          todo.needsReview ? 1 : 0,
          todo.sourceKind,
          todo.sourceExternalId,
          todo.sourceCourseId,
          todo.sourceCourseName,
          todo.sourceSnippet,
          todo.sourceUrl,
          at,
          at,
        );
        const id = Number(result.lastInsertRowid);
        return store.getTodo(id);
      });
      // 刚插入却读不回来，说明存储层出了真问题。抛错而不是返回 null。
      if (created === null) {
        throw new Error(`待办写入后无法读回（title=${todo.title}）`);
      }
      return created;
    },

    getTodo(id: number): Todo | null {
      const row = db.prepare('SELECT * FROM todos WHERE id = ?').get(id) as unknown as
        | TodoRow
        | undefined;
      return row === undefined ? null : rowToTodo(row);
    },

    listTodos(filter: TodoFilter = {}): Todo[] {
      const clauses: string[] = [];
      const params: (string | number)[] = [];

      if (filter.status !== undefined) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      if (filter.courseId !== undefined) {
        clauses.push('source_course_id = ?');
        params.push(filter.courseId);
      }
      if (filter.keyword !== undefined && filter.keyword.trim() !== '') {
        clauses.push('(title LIKE ? OR detail LIKE ?)');
        const like = `%${filter.keyword.trim()}%`;
        params.push(like, like);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = filter.limit !== undefined ? `LIMIT ${Math.max(1, filter.limit)}` : '';
      // 按截止时间排序用整数毫秒列，不用字符串：带偏移的 ISO 串字符序 ≠ 瞬时序。
      const rows = db
        .prepare(
          `SELECT * FROM todos ${where} ORDER BY due_at_ms IS NULL, due_at_ms ASC, id ASC ${limit}`,
        )
        .all(...params) as unknown as TodoRow[];
      return rows.map(rowToTodo);
    },

    updateTodo(id: number, patch: TodoPatch): Todo | null {
      const assignments: string[] = [];
      const params: (string | number | null)[] = [];

      const set = (column: string, value: string | number | null): void => {
        assignments.push(`${column} = ?`);
        params.push(value);
      };

      if (patch.title !== undefined) set('title', patch.title);
      if (patch.detail !== undefined) set('detail', patch.detail);
      if (patch.dueAt !== undefined) {
        // due_at 与 due_at_ms 必须成对更新，否则排序会看到旧时间。
        set('due_at', patch.dueAt);
        set('due_at_ms', toEpochMs(patch.dueAt));
      }
      if (patch.status !== undefined) set('status', patch.status);
      if (patch.priority !== undefined) set('priority', patch.priority);
      if (patch.needsReview !== undefined) set('needs_review', patch.needsReview ? 1 : 0);
      if (patch.sourceCourseName !== undefined) set('source_course_name', patch.sourceCourseName);
      if (patch.sourceSnippet !== undefined) set('source_snippet', patch.sourceSnippet);
      if (patch.sourceUrl !== undefined) set('source_url', patch.sourceUrl);

      if (assignments.length === 0) return store.getTodo(id);

      set('updated_at', timestamp());
      params.push(id);

      return write('更新待办', () => {
        db.prepare(`UPDATE todos SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
        return store.getTodo(id);
      });
    },

    deleteTodo(id: number): boolean {
      return write('删除待办', () => {
        const result = db.prepare('DELETE FROM todos WHERE id = ?').run(id);
        return Number(result.changes) > 0;
      });
    },

    findBySourceExternalId(
      sourceKind: TodoSourceKind,
      sourceExternalId: string,
    ): Todo | null {
      if (sourceExternalId === '') return null;
      const row = db
        .prepare(
          `SELECT * FROM todos
           WHERE source_kind = ? AND source_external_id = ?
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(sourceKind, sourceExternalId) as unknown as TodoRow | undefined;
      return row === undefined ? null : rowToTodo(row);
    },

    getMeta(key: string): string | null {
      return readMeta(key);
    },

    setMeta(key: string, value: string): void {
      write('写入元数据', () => {
        db.prepare(
          `INSERT INTO kv (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(key, value);
      });
    },

    close(): void {
      db.close();
    },
  };

  return store;
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value : String(value ?? '');
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function numberValue(value: unknown): number {
  return typeof value === 'number' ? value : Number(value ?? 0);
}

/**
 * 库内时间的唯一格式：UTC、24 字符、毫秒定长（`2025-10-27T04:00:00.000Z`）。
 *
 * 库里按时间比较的查询都是**字符串比较**，所以入库与查询两侧必须用同一个格式，
 * 否则 `+08:00` 的串与 `Z` 的串相比会整体错位 8 小时。
 * 对外展示仍用带偏移的 ISO8601，转换只在这一层发生。
 */
export function toStorageTime(instant: Date): string {
  return instant.toISOString();
}
