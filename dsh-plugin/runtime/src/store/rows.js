export function rowToAssignment(row) {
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
/** 把带偏移的 ISO 时间换算成 epoch 毫秒。无法解析返回 null。 */
export function toEpochMs(iso) {
    if (iso === null)
        return null;
    const parsed = Date.parse(iso);
    return Number.isNaN(parsed) ? null : parsed;
}
export function textValue(value) {
    return typeof value === 'string' ? value : String(value ?? '');
}
/** v4 使用 source_external_id 等列名，v3 及更早使用 source_message_id 等。 */
export function legacyText(columns, row, currentName, legacyName) {
    const name = columns.has(currentName)
        ? currentName
        : columns.has(legacyName)
            ? legacyName
            : null;
    return name === null ? null : textOrNull(row[name]);
}
export function textOrNull(value) {
    return typeof value === 'string' ? value : null;
}
export function numberValue(value) {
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
