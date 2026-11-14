import { readAttribute } from "./html.js";
export function extractBlocksByClass(html, className) {
    const blocks = [];
    const openingRe = /<([a-z][a-z0-9]*)\b[^>]*>/gi;
    let match;
    while ((match = openingRe.exec(html)) !== null) {
        const opening = match[0];
        const classes = (readAttribute(opening, 'class') ?? '').split(/\s+/);
        if (!classes.includes(className))
            continue;
        const tag = (match[1] ?? '').toLowerCase();
        if (tag === '')
            continue;
        const contentStart = match.index + opening.length;
        const closing = findClosingTag(html, tag, contentStart);
        if (closing === null)
            continue;
        blocks.push({
            tag,
            opening,
            inner: html.slice(contentStart, closing.start),
            start: match.index,
            end: closing.end,
        });
        // 跳过整个块，避免嵌套的同 class 元素被重复计入。
        openingRe.lastIndex = closing.end;
    }
    return blocks;
}
/** 保留最细粒度的块，跳过包住其它块的容器，并按文档顺序排序。 */
export function innermostBlocks(blocks) {
    return blocks
        .filter((block) => !blocks.some((other) => other !== block && contains(block, other)))
        .sort((a, b) => a.start - b.start);
}
function contains(outer, inner) {
    return outer.start <= inner.start && inner.end <= outer.end;
}
export function findClosingTag(html, tag, from) {
    const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    tagRe.lastIndex = from;
    let depth = 1;
    let match;
    while ((match = tagRe.exec(html)) !== null) {
        if (match[0].endsWith('/>'))
            continue;
        if (match[1] === '/') {
            depth -= 1;
            if (depth === 0)
                return { start: match.index, end: tagRe.lastIndex };
        }
        else {
            depth += 1;
        }
    }
    return null;
}
