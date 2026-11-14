import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
const SCHEMA_VERSION = 5;
const WRITE_RETRY_LIMIT = 3;
const CREATE_ASSIGNMENTS_SQL = `
  CREATE TABLE assignments (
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
  )
`;
const CREATE_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_assignments_status_due_ms
    ON assignments(status, due_at_ms);
  CREATE INDEX IF NOT EXISTS idx_assignments_course
    ON assignments(course_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_assignments_external_id
    ON assignments(external_id);
`;
const CREATE_LEGACY_TODOS_SQL = `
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
/**
 * 判断这个错误是否值得重试。
 * SQLite 的「库被锁/忙」是暂时性的，等一下就过去；其余的（约束冲突、SQL 写错、
 * 类型不符）重试多少次结果都一样，立刻抛出才能让调用方看到真正原因。
 */
function isRetryable(error) {
    if (!(error instanceof Error))
        return false;
    const code = error.code;
    if (typeof code === 'string') {
        if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code === 'SQLITE_PROTOCOL') {
            return true;
        }
    }
    return /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(error.message);
}
export function openStore(options) {
    const now = options.now ?? (() => new Date());
    const retryLimit = options.retryLimit ?? WRITE_RETRY_LIMIT;
    let location;
    if (options.dataDir === ':memory:') {
        location = ':memory:';
    }
    else {
        mkdirSync(options.dataDir, { recursive: true });
        location = join(options.dataDir, 'qtaskdo.db');
    }
    const db = new DatabaseSync(location);
    // WAL 让读写并发更稳；内存库不支持 WAL，忽略失败即可。
    try {
        db.exec('PRAGMA journal_mode = WAL');
    }
    catch {
        // 内存库或受限文件系统：继续用默认 journal 模式。
    }
    db.exec('PRAGMA foreign_keys = ON');
    const timestamp = () => {
        // 所有入库时间统一为 UTC 的 ISO8601（`Z`、固定 24 字符、毫秒定长）。
        return toStorageTime(now());
    };
    /**
     * 在事务里执行写操作，失败重试。
     * 只重试「等一下可能就好了」的错误（库被锁、磁盘忙）。
     */
    function write(label, action) {
        let lastError;
        for (let attempt = 1; attempt <= retryLimit; attempt += 1) {
            try {
                db.exec('BEGIN IMMEDIATE');
                const result = action();
                db.exec('COMMIT');
                return result;
            }
            catch (error) {
                try {
                    db.exec('ROLLBACK');
                }
                catch {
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
    const insertAssignmentStmt = () => db.prepare(`
      INSERT INTO assignments (
        title, detail, due_at, due_at_ms, status, priority, needs_review,
        external_id, course_id, course_name, summary, url, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    /** 把带偏移的 ISO 时间换算成 epoch 毫秒。无法解析返回 null。 */
    function toEpochMs(iso) {
        if (iso === null)
            return null;
        const parsed = Date.parse(iso);
        return Number.isNaN(parsed) ? null : parsed;
    }
    function tableExists(name) {
        const row = db
            .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(name);
        return row !== undefined;
    }
    function tableColumns(name) {
        const rows = db.prepare(`PRAGMA table_info(${name})`).all();
        return new Set(rows.map((column) => column.name));
    }
    /**
     * 把旧版 todos 表迁移为只含学习通作业的 assignments 表。
     *
     * - 有 external_id 的学习通行进入 assignments；重复 external_id 保留最新一条。
     * - 其余行（旧 QQ 群待办、手工待办、缺少作业 ID 的脏数据）归档到 legacy_todos，
     *   不删除数据，但不再出现在作业列表里。
     */
    function migrateTodosTable(columns, importAssignments) {
        db.exec('BEGIN IMMEDIATE');
        try {
            const rows = db
                .prepare('SELECT * FROM todos')
                .all();
            db.exec(CREATE_LEGACY_TODOS_SQL);
            if (importAssignments)
                db.exec(CREATE_ASSIGNMENTS_SQL);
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
            const assignments = new Map();
            const archived = [];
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
                archive.run(numberValue(row.id), textValue(row.title), textOrNull(row.detail), textOrNull(row.due_at), textValue(row.status), textOrNull(row.priority), numberValue(row.needs_review), columns.has('source_kind') ? textOrNull(row.source_kind) : null, legacyText(columns, row, 'source_external_id', 'source_message_id'), legacyText(columns, row, 'source_course_id', 'source_group_id'), legacyText(columns, row, 'source_course_name', 'source_sender_name'), textOrNull(row.source_snippet), columns.has('source_url') ? textOrNull(row.source_url) : null, textValue(row.created_at), textValue(row.updated_at));
            }
            for (const [externalId, row] of assignments) {
                const dueAt = textOrNull(row.due_at);
                insert.run(numberValue(row.id), textValue(row.title), textOrNull(row.detail), dueAt, toEpochMs(dueAt), textValue(row.status), textOrNull(row.priority), numberValue(row.needs_review), externalId, legacyText(columns, row, 'source_course_id', 'source_group_id'), legacyText(columns, row, 'source_course_name', 'source_sender_name'), textOrNull(row.source_snippet), columns.has('source_url') ? textOrNull(row.source_url) : null, textValue(row.created_at), textValue(row.updated_at));
            }
            db.exec('DROP TABLE todos');
            db.exec('COMMIT');
        }
        catch (error) {
            try {
                db.exec('ROLLBACK');
            }
            catch {
                // SQLite 可能已经回滚。
            }
            throw error;
        }
    }
    function backfillDueMs() {
        const rows = db
            .prepare('SELECT id, due_at FROM assignments WHERE due_at IS NOT NULL AND due_at_ms IS NULL')
            .all();
        if (rows.length === 0)
            return;
        const update = db.prepare('UPDATE assignments SET due_at_ms = ? WHERE id = ?');
        for (const row of rows) {
            const parsed = Date.parse(row.due_at);
            if (!Number.isNaN(parsed))
                update.run(parsed, row.id);
        }
    }
    function rowToAssignment(row) {
        return {
            id: row.id,
            title: row.title,
            detail: row.detail,
            dueAt: row.due_at,
            status: row.status,
            priority: row.priority,
            needsReview: row.needs_review === 1,
            externalId: row.external_id,
            courseId: row.course_id,
            courseName: row.course_name,
            summary: row.summary,
            url: row.url,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
        };
    }
    function readMeta(key) {
        const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
        return row === undefined ? null : row.value;
    }
    const store = {
        migrate() {
            const hasAssignments = tableExists('assignments');
            if (tableExists('todos')) {
                // 正常升级时导入学习通作业；若 v5 表已存在（例如回滚后又升级），
                // 只归档旧表，避免主键/外部 ID 冲突。
                migrateTodosTable(tableColumns('todos'), !hasAssignments);
            }
            else if (!hasAssignments) {
                db.exec(CREATE_ASSIGNMENTS_SQL.replace('CREATE TABLE assignments', 'CREATE TABLE IF NOT EXISTS assignments'));
            }
            db.exec(CREATE_INDEXES_SQL);
            db.exec(`
        CREATE TABLE IF NOT EXISTS kv (
          key   TEXT PRIMARY KEY,
          value TEXT
        )
      `);
            // 旧版 QQ / NapCat 的表不再有任何读写方。
            db.exec('DROP TABLE IF EXISTS groups');
            db.exec('DROP TABLE IF EXISTS bot_contacts');
            backfillDueMs();
            const current = readMeta('schema_version');
            if (current === null || Number(current) < SCHEMA_VERSION) {
                write('写入 schema 版本', () => {
                    db.prepare(`INSERT INTO kv (key, value) VALUES ('schema_version', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(SCHEMA_VERSION));
                });
            }
        },
        insertAssignment(assignment) {
            const at = timestamp();
            const created = write('写入作业', () => {
                const result = insertAssignmentStmt().run(assignment.title, assignment.detail, assignment.dueAt, toEpochMs(assignment.dueAt), 'pending', assignment.priority, assignment.needsReview ? 1 : 0, assignment.externalId, assignment.courseId, assignment.courseName, assignment.summary, assignment.url, at, at);
                const id = Number(result.lastInsertRowid);
                return store.getAssignment(id);
            });
            if (created === null) {
                throw new Error(`作业写入后无法读回（title=${assignment.title}）`);
            }
            return created;
        },
        getAssignment(id) {
            const row = db.prepare('SELECT * FROM assignments WHERE id = ?').get(id);
            return row === undefined ? null : rowToAssignment(row);
        },
        listAssignments(filter = {}) {
            const clauses = [];
            const params = [];
            if (filter.status !== undefined) {
                clauses.push('status = ?');
                params.push(filter.status);
            }
            if (filter.courseId !== undefined) {
                clauses.push('course_id = ?');
                params.push(filter.courseId);
            }
            if (filter.keyword !== undefined && filter.keyword.trim() !== '') {
                clauses.push('(title LIKE ? OR detail LIKE ?)');
                const like = `%${filter.keyword.trim()}%`;
                params.push(like, like);
            }
            const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
            const limit = filter.limit !== undefined ? `LIMIT ${Math.max(1, filter.limit)}` : '';
            const rows = db
                .prepare(`SELECT * FROM assignments ${where} ORDER BY due_at_ms IS NULL, due_at_ms ASC, id ASC ${limit}`)
                .all(...params);
            return rows.map(rowToAssignment);
        },
        updateAssignment(id, patch) {
            const assignments = [];
            const params = [];
            const set = (column, value) => {
                assignments.push(`${column} = ?`);
                params.push(value);
            };
            if (patch.title !== undefined)
                set('title', patch.title);
            if (patch.detail !== undefined)
                set('detail', patch.detail);
            if (patch.dueAt !== undefined) {
                // due_at 与 due_at_ms 必须成对更新，否则排序会看到旧时间。
                set('due_at', patch.dueAt);
                set('due_at_ms', toEpochMs(patch.dueAt));
            }
            if (patch.status !== undefined)
                set('status', patch.status);
            if (patch.priority !== undefined)
                set('priority', patch.priority);
            if (patch.needsReview !== undefined)
                set('needs_review', patch.needsReview ? 1 : 0);
            if (patch.courseName !== undefined)
                set('course_name', patch.courseName);
            if (patch.summary !== undefined)
                set('summary', patch.summary);
            if (patch.url !== undefined)
                set('url', patch.url);
            if (assignments.length === 0)
                return store.getAssignment(id);
            set('updated_at', timestamp());
            params.push(id);
            return write('更新作业', () => {
                db.prepare(`UPDATE assignments SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
                return store.getAssignment(id);
            });
        },
        deleteAssignment(id) {
            return write('删除作业', () => {
                const result = db.prepare('DELETE FROM assignments WHERE id = ?').run(id);
                return Number(result.changes) > 0;
            });
        },
        findByExternalId(externalId) {
            if (externalId === '')
                return null;
            const row = db
                .prepare(`SELECT * FROM assignments
           WHERE external_id = ?
           ORDER BY id DESC
           LIMIT 1`)
                .get(externalId);
            return row === undefined ? null : rowToAssignment(row);
        },
        getMeta(key) {
            return readMeta(key);
        },
        setMeta(key, value) {
            write('写入元数据', () => {
                db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
            });
        },
        close() {
            db.close();
        },
    };
    return store;
}
function textValue(value) {
    return typeof value === 'string' ? value : String(value ?? '');
}
/** v4 使用 source_external_id 等列名，v3 及更早使用 source_message_id 等。 */
function legacyText(columns, row, currentName, legacyName) {
    const name = columns.has(currentName)
        ? currentName
        : columns.has(legacyName)
            ? legacyName
            : null;
    return name === null ? null : textOrNull(row[name]);
}
function textOrNull(value) {
    return typeof value === 'string' ? value : null;
}
function numberValue(value) {
    return typeof value === 'number' ? value : Number(value ?? 0);
}
/**
 * 库内时间的唯一格式：UTC、24 字符、毫秒定长（`2025-10-27T04:00:00.000Z`）。
 *
 * 库里按时间比较的查询都是**字符串比较**，所以入库与查询两侧必须用同一个格式，
 * 否则 `+08:00` 的串与 `Z` 的串相比会整体错位 8 小时。
 */
export function toStorageTime(instant) {
    return instant.toISOString();
}
