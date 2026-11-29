import { openConnection } from './connection.ts';
import { migrateSchema } from './schema.ts';
import { createAssignmentStore } from './assignments.ts';
import { createMetaStore } from './meta.ts';
import type { OpenStoreOptions, Store } from './types.ts';

/**
 * SQLite 存储层入口。
 *
 * 这里只做组装：连接/事务在 `connection.ts`，建表/迁移在 `schema.ts`，
 * 作业 CRUD 在 `assignments.ts`，kv 在 `meta.ts`。具体实现不再堆在一个
 * 400 行的 `openStore` 闭包里。
 */

export type {
  AssignmentFilter,
  AssignmentPatch,
  OpenStoreOptions,
  Store,
} from './types.ts';
export { toStorageTime } from './rows.ts';

export function openStore(options: OpenStoreOptions): Store {
  const { db, write, timestamp } = openConnection(options);

  return {
    migrate: () => migrateSchema(db, write),
    ...createAssignmentStore(db, write, timestamp),
    ...createMetaStore(db, write),
    close: () => db.close(),
  };
}
