/**
 * 领域类型。跨模块共用的数据结构集中在这里，避免各模块互相 import 形成环。
 *
 * 当前产品只同步学习通作业，因此领域模型里不再有「来源类型」这一层：
 * 每一条记录都是一份学习通作业。
 */
export const ASSIGNMENT_STATUSES = ['pending', 'done', 'dismissed'];
export const ASSIGNMENT_PRIORITIES = ['low', 'normal', 'high'];
export const MAX_SUMMARY_LENGTH = 200;
/** 把平台文案压成单行并截断到 200 字，作为来源摘要。 */
export function toSummary(text) {
    const flat = text.replace(/\s+/g, ' ').trim();
    if (flat.length <= MAX_SUMMARY_LENGTH)
        return flat;
    return flat.slice(0, MAX_SUMMARY_LENGTH);
}
