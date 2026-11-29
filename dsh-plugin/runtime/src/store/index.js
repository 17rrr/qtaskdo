import { openConnection } from "./connection.js";
import { migrateSchema } from "./schema.js";
import { createAssignmentStore } from "./assignments.js";
import { createMetaStore } from "./meta.js";
export { toStorageTime } from "./rows.js";
export function openStore(options) {
    const { db, write, timestamp } = openConnection(options);
    return {
        migrate: () => migrateSchema(db, write),
        ...createAssignmentStore(db, write, timestamp),
        ...createMetaStore(db, write),
        close: () => db.close(),
    };
}
