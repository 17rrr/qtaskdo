import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  TODO_SOURCE_KINDS,
  type BotContact,
  type NewTodo,
  type Todo,
  type TodoPriority,
  type TodoSourceKind,
  type TodoStatus,
  type WatchedGroup,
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
  /**
   * 设置/取消某个群的关注状态（用户故事 10）。
   * `name` 用于回填群名（从 NapCat 群列表勾选时拿到，用户故事 9）。
   */
  setGroupWatched(groupId: string, watched: boolean, name?: string | null): WatchedGroup | null;
  listWatchedGroups(): WatchedGroup[];
  /** 待办写入。命中去重由调用方在写入前查询判断，本方法总是返回新建的行。 */
  insertTodo(todo: NewTodo): Todo;
  getTodo(id: number): Todo | null;
  listTodos(filter?: TodoFilter): Todo[];
  /**
   * 到期扫描：pending、有截止时间、未推过到期提醒、且 `due_at_ms <= beforeMs`。
   * 传毫秒而不是字符串，调用方不必关心时区格式。
   */
  listDueForNotification(beforeMs: number, limit?: number): Todo[];
  /** 新待办推送：pending 且从未推送过。 */
  listPendingUnnotified(limit?: number): Todo[];
  updateTodo(id: number, patch: TodoPatch): Todo | null;
  deleteTodo(id: number): boolean;
  /**
   * 去重查询：同群、标题归一化相同、且在 `since` 之后创建过。
   *
   * 参数收 `Date` 而不是 ISO 字符串：库里的 `created_at` 一律以 UTC `Z` 写入，
   * 而调用方若自己拼一个 `+08:00` 的字符串，SQL 的**字符串比较**会整体错位
   * （`+08:00` 的串比同瞬时的 `Z` 串大 8 小时字符序，窗口被凭空缩短）。
   * 收瞬时值、在库内统一格式化，这类错误就无法再被写出。
   */
  findRecentByNormalizedTitle(
    groupId: string | null,
    normalizedTitle: string,
    since: Date,
  ): Todo | null;
  /**
   * 按外部来源 ID 查重。学习通作业用 workId 去重，重跑同步不会重复入库。
   * 同一来源 ID 理论上只会有一条；真出现多条时取最新一条。
   */
  findBySourceMessageId(sourceKind: TodoSourceKind, sourceMessageId: string): Todo | null;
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
  /** 来源元信息可由同步器在平台内容变化时更新；sourceKind / sourceMessageId 是身份，不可改。 */
  sourceSenderName?: string | null;
  sourceSnippet?: string | null;
  sourceUrl?: string | null;
}

const SCHEMA_VERSION = 3;
const WRITE_RETRY_LIMIT = 3;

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
  // 错误码不可用时的兜底：按消息里的关键字判断。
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
  source_group_id: string | null;
  source_sender_id: string | null;
  source_sender_name: string | null;
  source_message_id: string | null;
  source_snippet: string | null;
  source_kind: string;
  source_url: string | null;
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
    // 所有入库时间统一为 UTC 的 ISO8601（`Z`、固定 24 字符、毫秒定长）。
    // 库里需要按时间做字符串比较（去重窗口、排序），定长同格式是这种比较成立的前提；
    // 一旦混入 `+08:00` 这类带偏移的串，字符序与瞬时序就会错位。
    return toStorageTime(now());
  };

  /**
   * 在事务里执行写操作，失败重试。
   *
   * 只重试「等一下可能就好了」的错误（库被锁、磁盘忙）：这类重试有意义。
   * 约束冲突、语法错误这类重试多少次都不会成功的，立刻抛出原始错误，
   * 否则失败被放大三倍、还会把真正的原因埋在「重试耗尽」后面。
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
        source_group_id, source_sender_id, source_sender_name, source_message_id,
        source_snippet, source_kind, source_url, ai_confidence, notified_at,
        due_notified_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `);

  /**
   * 把带偏移的 ISO 时间换算成 epoch 毫秒。
   * 无法解析返回 null —— 到期扫描宁可漏扫一条，也不按假时间推送。
   */
  function toEpochMs(iso: string | null): number | null {
    if (iso === null) return null;
    const parsed = Date.parse(iso);
    return Number.isNaN(parsed) ? null : parsed;
  }

  /** 库里的 source_kind 是 TEXT；不认识的旧值/脏值按 QQ 群来源处理，不让类型断言说谎。 */
function parseSourceKind(raw: string): TodoSourceKind {
  return (TODO_SOURCE_KINDS as readonly string[]).includes(raw)
    ? (raw as TodoSourceKind)
    : 'qq_group';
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
      sourceGroupId: row.source_group_id,
      sourceSenderId: row.source_sender_id,
      sourceSenderName: row.source_sender_name,
      sourceMessageId: row.source_message_id,
      sourceSnippet: row.source_snippet,
      sourceKind: parseSourceKind(row.source_kind),
      sourceUrl: row.source_url,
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
          due_at_ms           INTEGER,
          status              TEXT NOT NULL,
          priority            TEXT,
          needs_review        INTEGER NOT NULL DEFAULT 0,
          source_group_id     TEXT,
          source_sender_id    TEXT,
          source_sender_name  TEXT,
          source_message_id   TEXT,
          source_snippet      TEXT,
          source_kind         TEXT NOT NULL DEFAULT 'qq_group',
          source_url          TEXT,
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

      // v1 建库时没有 due_at_ms。旧库要补列并回填，否则到期扫描查不到历史数据。
      // 注意：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，必须显式 ALTER。
      // 补列必须发生在建 due_at_ms 索引之前 —— 否则旧库上建索引会因列不存在而直接抛错，
      // 整个迁移失败、进程起不来。
      // 列信息只读一次，后面几个 ALTER 共用；避免每次迁移三趟 PRAGMA。
      const columns = new Set(
        (
          db.prepare('PRAGMA table_info(todos)').all() as unknown as Array<{ name: string }>
        ).map((column) => column.name),
      );

      // v1 建库时没有 due_at_ms。旧库要补列并回填，否则到期扫描查不到历史数据。
      // 注意：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，必须显式 ALTER。
      // 补列必须发生在建 due_at_ms 索引之前 —— 否则旧库上建索引会因列不存在而直接抛错，
      // 整个迁移失败、进程起不来。
      if (!columns.has('due_at_ms')) {
        db.exec('ALTER TABLE todos ADD COLUMN due_at_ms INTEGER');
        columns.add('due_at_ms');
      }

      // v2 建库时没有 source_kind / source_url。旧行先统一按 qq_group 补上，
      // 再把「所有来源字段都为空」的旧行改判为 manual —— 手工新增的待办就是这种形状。
      //
      // 回填只在「刚补出 source_kind 列」的那一次执行。放在这里无条件跑的话，
      // 每次启动都会把未来某个来源字段全空的 qq_group 行误改成 manual。
      const addedSourceKind = !columns.has('source_kind');
      if (addedSourceKind) {
        db.exec("ALTER TABLE todos ADD COLUMN source_kind TEXT NOT NULL DEFAULT 'qq_group'");
        columns.add('source_kind');
      }
      if (!columns.has('source_url')) {
        db.exec('ALTER TABLE todos ADD COLUMN source_url TEXT');
        columns.add('source_url');
      }
      if (addedSourceKind) {
        db.exec(`
          UPDATE todos SET source_kind = 'manual'
          WHERE source_kind = 'qq_group'
            AND source_group_id IS NULL
            AND source_sender_id IS NULL
            AND source_sender_name IS NULL
            AND source_message_id IS NULL
            AND source_snippet IS NULL
        `);
      }

      // 到期扫描与按截止时间排序都走这一列：整数比较不受时区偏移影响。
      db.exec('CREATE INDEX IF NOT EXISTS idx_todos_status_due_ms ON todos(status, due_at_ms)');
      // 外部来源按 ID 去重。唯一索引是契约的一部分：并发同步（或两个进程共享同一个
      // 数据库）时，仅靠「先查后插」仍可能插出重复行。只对 chaoxing 生效，
      // 避免历史 qq_group 数据里碰巧重复的 message_id 让迁移失败。
      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_todos_chaoxing_source
         ON todos(source_kind, source_message_id)
         WHERE source_kind = 'chaoxing' AND source_message_id IS NOT NULL`,
      );

      // 回填：把已有的 due_at 字符串换算成毫秒。解析失败的行留 NULL（不猜）。
      const needsBackfill = db
        .prepare('SELECT id, due_at FROM todos WHERE due_at IS NOT NULL AND due_at_ms IS NULL')
        .all() as unknown as Array<{ id: number; due_at: string }>;
      if (needsBackfill.length > 0) {
        const update = db.prepare('UPDATE todos SET due_at_ms = ? WHERE id = ?');
        for (const row of needsBackfill) {
          const parsed = Date.parse(row.due_at);
          if (!Number.isNaN(parsed)) update.run(parsed, row.id);
        }
      }

      const current = store.getMeta('schema_version');
      if (current === null || Number(current) < SCHEMA_VERSION) {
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

    setGroupWatched(groupId: string, watched: boolean, name: string | null = null): WatchedGroup | null {
      const at = timestamp();
      return write('更新关注群', () => {
        // 取消关注时，只有本来就存在的群才算成功。
        // 否则「取消一个从没关注过的群」会被 INSERT 出一行 watched=0 的空记录，
        // 调用方拿到 200 却什么也没取消掉。
        if (!watched) {
          const existing = db
            .prepare('SELECT group_id FROM groups WHERE group_id = ?')
            .get(groupId) as unknown as { group_id: string } | undefined;
          if (existing === undefined) return null;
        }

        // 取消关注用 watched = 0 而不是删行：待办里还留着 source_group_id，
        // 删行会让历史待办失去群信息。
        db.prepare(
          `INSERT INTO groups (group_id, name, watched, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(group_id) DO UPDATE SET
             watched = excluded.watched,
             name = COALESCE(excluded.name, groups.name)`,
        ).run(groupId, name, watched ? 1 : 0, at);

        const row = db
          .prepare('SELECT group_id, name, watched, created_at FROM groups WHERE group_id = ?')
          .get(groupId) as unknown as GroupRow | undefined;
        if (row === undefined) return null;
        return {
          groupId: row.group_id,
          name: row.name,
          watched: row.watched === 1,
          createdAt: row.created_at,
        };
      });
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
          todo.sourceGroupId,
          todo.sourceSenderId,
          todo.sourceSenderName,
          todo.sourceMessageId,
          todo.sourceSnippet,
          todo.sourceKind,
          todo.sourceUrl,
          todo.aiConfidence,
          at,
          at,
        );
        const id = Number(result.lastInsertRowid);
        return store.getTodo(id);
      });
      // 刚插入却读不回来，说明存储层出了真问题。抛错而不是返回 null：
      // 返回 null 会被调用方误读成「命中去重」，把故障伪装成正常跳过。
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
      // 按截止时间排序用整数毫秒列，不用字符串：带偏移的 ISO 串字符序 ≠ 瞬时序
      // （`+08:00` 与 `Z` 混在同一列表里会排错）。无截止的排最后。
      const rows = db
        .prepare(
          `SELECT * FROM todos ${where} ORDER BY due_at_ms IS NULL, due_at_ms ASC, id ASC ${limit}`,
        )
        .all(...params) as unknown as TodoRow[];
      return rows.map(rowToTodo);
    },

    listDueForNotification(beforeMs: number, limit = 100): Todo[] {
      // 到期扫描：只要 pending、有截止时间、还没推过到期提醒、且已进入提醒窗口。
      // 用整数比较，避免时区偏移带来的字符串错位。
      const rows = db
        .prepare(
          `SELECT * FROM todos
           WHERE status = 'pending'
             AND due_at_ms IS NOT NULL
             AND due_at_ms <= ?
             AND due_notified_at IS NULL
           ORDER BY due_at_ms ASC
           LIMIT ?`,
        )
        .all(beforeMs, limit) as unknown as TodoRow[];
      return rows.map(rowToTodo);
    },

    listPendingUnnotified(limit = 100): Todo[] {
      // 新待办推送：入库后从未推送过的 pending 待办。按创建时间正序，先来先推。
      const rows = db
        .prepare(
          `SELECT * FROM todos
           WHERE status = 'pending'
             AND notified_at IS NULL
           ORDER BY created_at ASC, id ASC
           LIMIT ?`,
        )
        .all(limit) as unknown as TodoRow[];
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
        // due_at 与 due_at_ms 必须成对更新，否则扫描会看到旧时间。
        set('due_at', patch.dueAt);
        set('due_at_ms', toEpochMs(patch.dueAt));
      }
      if (patch.status !== undefined) set('status', patch.status);
      if (patch.priority !== undefined) set('priority', patch.priority);
      if (patch.needsReview !== undefined) set('needs_review', patch.needsReview ? 1 : 0);
      if (patch.notifiedAt !== undefined) set('notified_at', patch.notifiedAt);
      if (patch.dueNotifiedAt !== undefined) set('due_notified_at', patch.dueNotifiedAt);
      if (patch.sourceSenderName !== undefined) set('source_sender_name', patch.sourceSenderName);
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

    findRecentByNormalizedTitle(
      groupId: string | null,
      normalizedTitle: string,
      since: Date,
    ): Todo | null {
      // 标题归一化依赖去空白与去标点，SQLite 侧做不干净，
      // 因此取出候选行后在 JS 侧归一化比较。候选集由时间窗限制，量级可控。
      const rows = db
        .prepare(
          `SELECT * FROM todos
           WHERE source_group_id IS ?
             AND status != 'dismissed'
             AND created_at >= ?
           ORDER BY created_at DESC`,
        )
        .all(groupId, toStorageTime(since)) as unknown as TodoRow[];

      for (const row of rows) {
        if (normalizeTitle(row.title) === normalizedTitle) return rowToTodo(row);
      }
      return null;
    },

    findBySourceMessageId(sourceKind: TodoSourceKind, sourceMessageId: string): Todo | null {
      if (sourceMessageId === '') return null;
      const row = db
        .prepare(
          `SELECT * FROM todos
           WHERE source_kind = ? AND source_message_id = ?
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(sourceKind, sourceMessageId) as unknown as TodoRow | undefined;
      return row === undefined ? null : rowToTodo(row);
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
 * 库内时间的唯一格式：UTC、24 字符、毫秒定长（`2025-10-27T04:00:00.000Z`）。
 *
 * 库里所有按时间比较的查询（去重窗口、截止时间排序）都是**字符串比较**，
 * 所以入库与查询两侧必须用同一个格式，否则 `+08:00` 的串与 `Z` 的串相比
 * 会整体错位 8 小时 —— 去重窗口凭空缩短，重复待办会漏判。
 * 对外展示仍用带偏移的 ISO8601，转换只在这一层发生。
 */
export function toStorageTime(instant: Date): string {
  return instant.toISOString();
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
