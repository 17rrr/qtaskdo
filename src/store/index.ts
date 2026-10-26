import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BotContact,
  NewTodo,
  Todo,
  TodoPriority,
  TodoStatus,
  WatchedGroup,
} from '../domain.ts';

/**
 * SQLite 存储层。
 *
 * 约定：
 * - 所有写操作在事务内，失败重试三次后抛错 —— 不静默丢数据。
 * - 时间字段一律存带偏移的 ISO8601 字符串，字符串比较与瞬时比较同序（同一时区下）。
 * - 原始群消息正文不落库，只存 200 字截断摘要。
 */

export interface Store {
  /** 建表与迁移，启动时调用一次 */
  migrate(): void;
  /** 关注群：按配置同步，返回同步后的列表 */
  syncWatchedGroups(groupIds: Iterable<string>): WatchedGroup[];
  listWatchedGroups(): WatchedGroup[];
  /** 待办写入。返回 null 表示命中去重被跳过。 */
  insertTodo(todo: NewTodo): Todo | null;
  getTodo(id: number): Todo | null;
  listTodos(filter?: TodoFilter): Todo[];
  updateTodo(id: number, patch: TodoPatch): Todo | null;
  deleteTodo(id: number): boolean;
  /** 去重查询：同群、标题归一化相同、且在窗口内创建过 */
  findRecentByNormalizedTitle(
    groupId: string | null,
    normalizedTitle: string,
    since: string,
  ): Todo | null;
  upsertBotContact(contact: BotContact): void;
  getBotContact(openid: string): BotContact | null;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  close(): void;
}

export interface TodoFilter {
  status?: TodoStatus;
  groupId?: string;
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
  notifiedAt?: string | null;
  dueNotifiedAt?: string | null;
}

const SCHEMA_VERSION = 1;
const WRITE_RETRY_LIMIT = 3;

/** 数据库行形状。node:sqlite 返回 unknown 值的对象，这里显式收窄。 */
interface TodoRow {
  id: number;
  title: string;
  detail: string | null;
  due_at: string | null;
  status: string;
  priority: string | null;
  needs_review: number;
  source_group_id: string | null;
  source_sender_id: string | null;
  source_sender_name: string | null;
  source_message_id: string | null;
  source_snippet: string | null;
  ai_confidence: number | null;
  notified_at: string | null;
  due_notified_at: string | null;
  created_at: string;
  updated_at: string;
}

interface GroupRow {
  group_id: string;
  name: string | null;
  watched: number;
  created_at: string;
}

interface ContactRow {
  openid: string;
  user_id: string | null;
  last_seen_at: string | null;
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
    // 统一存 UTC 的 ISO8601，保证字符串比较与瞬时比较同序。
    return now().toISOString();
  };

  /** 在事务里执行写操作，失败重试。 */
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
        lastError = error;
      }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`${label} 失败（已重试 ${retryLimit} 次）：${message}`);
  }

  const insertTodoStmt = (): ReturnType<DatabaseSync['prepare']> =>
    db.prepare(`
      INSERT INTO todos (
        title, detail, due_at, status, priority, needs_review,
        source_group_id, source_sender_id, source_sender_name, source_message_id,
        source_snippet, ai_confidence, notified_at, due_notified_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `);

  function rowToTodo(row: TodoRow): Todo {
    return {
      id: row.id,
      title: row.title,
      detail: row.detail,
      dueAt: row.due_at,
      status: row.status as TodoStatus,
      priority: row.priority as TodoPriority | null,
      needsReview: row.needs_review === 1,
      sourceGroupId: row.source_group_id,
      sourceSenderId: row.source_sender_id,
      sourceSenderName: row.source_sender_name,
      sourceMessageId: row.source_message_id,
      sourceSnippet: row.source_snippet,
      aiConfidence: row.ai_confidence,
      notifiedAt: row.notified_at,
      dueNotifiedAt: row.due_notified_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  const store: Store = {
    migrate(): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS groups (
          id          INTEGER PRIMARY KEY,
          group_id    TEXT NOT NULL UNIQUE,
          name        TEXT,
          watched     INTEGER NOT NULL DEFAULT 0,
          created_at  TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS todos (
          id                  INTEGER PRIMARY KEY AUTOINCREMENT,
          title               TEXT NOT NULL,
          detail              TEXT,
          due_at              TEXT,
          status              TEXT NOT NULL,
          priority            TEXT,
          needs_review        INTEGER NOT NULL DEFAULT 0,
          source_group_id     TEXT,
          source_sender_id    TEXT,
          source_sender_name  TEXT,
          source_message_id   TEXT,
          source_snippet      TEXT,
          ai_confidence       REAL,
          notified_at         TEXT,
          due_notified_at     TEXT,
          created_at          TEXT NOT NULL,
          updated_at          TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_todos_status_due ON todos(status, due_at);
        CREATE INDEX IF NOT EXISTS idx_todos_dedup ON todos(source_group_id, title, created_at);

        CREATE TABLE IF NOT EXISTS bot_contacts (
          openid        TEXT PRIMARY KEY,
          user_id       TEXT,
          last_seen_at  TEXT
        );

        CREATE TABLE IF NOT EXISTS kv (
          key   TEXT PRIMARY KEY,
          value TEXT
        );
      `);

      const current = store.getMeta('schema_version');
      if (current === null) {
        store.setMeta('schema_version', String(SCHEMA_VERSION));
      }
    },

    syncWatchedGroups(groupIds: Iterable<string>): WatchedGroup[] {
      const ids = [...groupIds];
      const at = timestamp();
      write('同步关注群', () => {
        const upsert = db.prepare(`
          INSERT INTO groups (group_id, name, watched, created_at)
          VALUES (?, NULL, 1, ?)
          ON CONFLICT(group_id) DO UPDATE SET watched = 1
        `);
        for (const id of ids) upsert.run(id, at);
      });
      return store.listWatchedGroups();
    },

    listWatchedGroups(): WatchedGroup[] {
      const rows = db
        .prepare('SELECT group_id, name, watched, created_at FROM groups WHERE watched = 1 ORDER BY group_id')
        .all() as unknown as GroupRow[];
      return rows.map((row) => ({
        groupId: row.group_id,
        name: row.name,
        watched: row.watched === 1,
        createdAt: row.created_at,
      }));
    },

    insertTodo(todo: NewTodo): Todo | null {
      const at = timestamp();
      const created = write('写入待办', () => {
        const result = insertTodoStmt().run(
          todo.title,
          todo.detail,
          todo.dueAt,
          'pending',
          todo.priority,
          todo.needsReview ? 1 : 0,
          todo.sourceGroupId,
          todo.sourceSenderId,
          todo.sourceSenderName,
          todo.sourceMessageId,
          todo.sourceSnippet,
          todo.aiConfidence,
          at,
          at,
        );
        const id = Number(result.lastInsertRowid);
        return store.getTodo(id);
      });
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
      if (filter.groupId !== undefined) {
        clauses.push('source_group_id = ?');
        params.push(filter.groupId);
      }
      if (filter.keyword !== undefined && filter.keyword.trim() !== '') {
        clauses.push('(title LIKE ? OR detail LIKE ?)');
        const like = `%${filter.keyword.trim()}%`;
        params.push(like, like);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = filter.limit !== undefined ? `LIMIT ${Math.max(1, filter.limit)}` : '';
      // 待办按截止时间排序：无截止的排最后（SQLite 中 NULL 最小，故用 IS NULL 显式下沉）。
      const rows = db
        .prepare(`SELECT * FROM todos ${where} ORDER BY due_at IS NULL, due_at ASC, id ASC ${limit}`)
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
      if (patch.dueAt !== undefined) set('due_at', patch.dueAt);
      if (patch.status !== undefined) set('status', patch.status);
      if (patch.priority !== undefined) set('priority', patch.priority);
      if (patch.needsReview !== undefined) set('needs_review', patch.needsReview ? 1 : 0);
      if (patch.notifiedAt !== undefined) set('notified_at', patch.notifiedAt);
      if (patch.dueNotifiedAt !== undefined) set('due_notified_at', patch.dueNotifiedAt);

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

    findRecentByNormalizedTitle(
      groupId: string | null,
      normalizedTitle: string,
      since: string,
    ): Todo | null {
      // 标题归一化在 SQL 里做：去空白与标点依赖 SQLite 的能力有限，
      // 因此取出候选行后在 JS 侧归一化比较。候选集由时间窗限制，量级可控。
      const rows = db
        .prepare(
          `SELECT * FROM todos
           WHERE source_group_id IS ?
             AND status != 'dismissed'
             AND created_at >= ?
           ORDER BY created_at DESC`,
        )
        .all(groupId, since) as unknown as TodoRow[];

      for (const row of rows) {
        if (normalizeTitle(row.title) === normalizedTitle) return rowToTodo(row);
      }
      return null;
    },

    upsertBotContact(contact: BotContact): void {
      write('写入机器人联系人', () => {
        db.prepare(
          `INSERT INTO bot_contacts (openid, user_id, last_seen_at)
           VALUES (?, ?, ?)
           ON CONFLICT(openid) DO UPDATE SET
             user_id = excluded.user_id,
             last_seen_at = excluded.last_seen_at`,
        ).run(contact.openid, contact.userId, contact.lastSeenAt);
      });
    },

    getBotContact(openid: string): BotContact | null {
      const row = db.prepare('SELECT * FROM bot_contacts WHERE openid = ?').get(openid) as unknown as
        | ContactRow
        | undefined;
      if (row === undefined) return null;
      return { openid: row.openid, userId: row.user_id, lastSeenAt: row.last_seen_at };
    },

    getMeta(key: string): string | null {
      const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as unknown as
        | { value: string | null }
        | undefined;
      return row === undefined ? null : row.value;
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

/**
 * 标题归一化：去空白、去标点、转小写。
 * 「交报告」「交报告。」「  交 报告 」都归一为「交报告」，用于去重比较。
 */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(
      /[.,;:!?'"`~@#$%^&*()\-_=+[\]{}|\\/<>，。、；：！？…—－·‘’“”《》【】（）]/g,
      '',
    );
}
