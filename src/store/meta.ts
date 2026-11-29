import type { DatabaseSync } from 'node:sqlite';
import type { Store, Write } from './types.ts';

/** 读取已建好的 kv 表；键不存在时返回 null。 */
export function readMeta(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as unknown as
    | { value: string | null }
    | undefined;
  return row === undefined ? null : row.value;
}

/** kv 的读写实现；schema 迁移也需要读 schema_version。 */
export function createMetaStore(
  db: DatabaseSync,
  write: Write,
): Pick<Store, 'getMeta' | 'setMeta'> {
  return {
    getMeta(key: string): string | null {
      return readMeta(db, key);
    },

    setMeta(key: string, value: string): void {
      write('写入元数据', () => {
        db.prepare(
          `INSERT INTO kv (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(key, value);
      });
    },
  };
}
