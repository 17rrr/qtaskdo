import type { DatabaseSync } from 'node:sqlite';
import type { Assignment, NewAssignment } from '../domain.ts';
import type { AssignmentFilter, AssignmentPatch, Store, Write } from './types.ts';
import { type AssignmentRow, rowToAssignment, toEpochMs } from './rows.ts';

/**
 * 作业表的 CRUD。
 *
 * 只负责 SQL 与行映射；事务/重试由 `Write` 注入，时间格式由 `timestamp` 注入。
 * 这样 `openStore` 不需要把 connection、schema、CRUD 塞进同一个闭包。
 */
export function createAssignmentStore(
  db: DatabaseSync,
  write: Write,
  timestamp: () => string,
): Pick<
  Store,
  | 'insertAssignment'
  | 'getAssignment'
  | 'listAssignments'
  | 'updateAssignment'
  | 'deleteAssignment'
  | 'findByExternalId'
> {
  const insertAssignmentStmt = (): ReturnType<DatabaseSync['prepare']> =>
    db.prepare(`
      INSERT INTO assignments (
        title, detail, due_at, due_at_ms, status, priority, needs_review,
        external_id, course_id, course_name, summary, url, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

  function getAssignment(id: number): Assignment | null {
    const row = db.prepare('SELECT * FROM assignments WHERE id = ?').get(id) as unknown as
      | AssignmentRow
      | undefined;
    return row === undefined ? null : rowToAssignment(row);
  }

  return {
    insertAssignment(assignment: NewAssignment): Assignment {
      const at = timestamp();
      const created = write('写入作业', () => {
        const result = insertAssignmentStmt().run(
          assignment.title,
          assignment.detail,
          assignment.dueAt,
          toEpochMs(assignment.dueAt),
          'pending',
          assignment.priority,
          assignment.needsReview ? 1 : 0,
          assignment.externalId,
          assignment.courseId,
          assignment.courseName,
          assignment.summary,
          assignment.url,
          at,
          at,
        );
        const id = Number(result.lastInsertRowid);
        return getAssignment(id);
      });
      if (created === null) {
        throw new Error(`作业写入后无法读回（title=${assignment.title}）`);
      }
      return created;
    },

    getAssignment,

    listAssignments(filter: AssignmentFilter = {}): Assignment[] {
      const clauses: string[] = [];
      const params: (string | number)[] = [];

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
        .prepare(
          `SELECT * FROM assignments ${where} ORDER BY due_at_ms IS NULL, due_at_ms ASC, id ASC ${limit}`,
        )
        .all(...params) as unknown as AssignmentRow[];
      return rows.map(rowToAssignment);
    },

    updateAssignment(id: number, patch: AssignmentPatch): Assignment | null {
      const sets: string[] = [];
      const params: (string | number | null)[] = [];

      const set = (column: string, value: string | number | null): void => {
        sets.push(`${column} = ?`);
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
      if (patch.courseName !== undefined) set('course_name', patch.courseName);
      if (patch.summary !== undefined) set('summary', patch.summary);
      if (patch.url !== undefined) set('url', patch.url);

      if (sets.length === 0) return getAssignment(id);

      set('updated_at', timestamp());
      params.push(id);

      return write('更新作业', () => {
        db.prepare(`UPDATE assignments SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        return getAssignment(id);
      });
    },

    deleteAssignment(id: number): boolean {
      return write('删除作业', () => {
        const result = db.prepare('DELETE FROM assignments WHERE id = ?').run(id);
        return Number(result.changes) > 0;
      });
    },

    findByExternalId(externalId: string): Assignment | null {
      if (externalId === '') return null;
      const row = db
        .prepare(
          `SELECT * FROM assignments
           WHERE external_id = ?
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(externalId) as unknown as AssignmentRow | undefined;
      return row === undefined ? null : rowToAssignment(row);
    },
  };
}
