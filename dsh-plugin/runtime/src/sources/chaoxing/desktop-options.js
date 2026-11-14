import { cleanHtmlText, readAttribute } from "./html.js";
import { extractBlocksByClass } from "./html-blocks.js";
export function extractDesktopOptions(inner) {
    return extractBlocksByClass(inner, 'answerBg').map((block, index) => {
        // 选项标记在 .answer_p 之前；题干富文本里也可能出现带 data 的 span，
        // 不能把它的值当成标签或提交值。
        const markerHtml = block.inner.split(/<div\b[^>]*\bclass=["'][^"']*\banswer_p\b/i)[0] ?? block.inner;
        const label = desktopOptionLabel(block.opening, markerHtml, index);
        const span = /<span\b[^>]*\bdata=["']([^"']*)["'][^>]*>/i.exec(markerHtml);
        const value = span?.[1] === undefined || span[1] === '' ? label : span[1];
        const textBlock = extractBlocksByClass(block.inner, 'answer_p')[0];
        const text = cleanHtmlText(textBlock?.inner ?? block.inner);
        return { label, value, text: text === '' ? '[图片]' : text };
    });
}
function desktopOptionLabel(opening, inner, index) {
    const aria = readAttribute(opening, 'aria-label') ?? '';
    const ariaMatch = /^\s*([A-Z])\b/i.exec(aria);
    if (ariaMatch?.[1] !== undefined)
        return ariaMatch[1].toUpperCase();
    const span = /<span\b[^>]*\bdata=["']([A-Z])["'][^>]*>/i.exec(inner);
    if (span?.[1] !== undefined)
        return span[1].toUpperCase();
    return String.fromCharCode(65 + index);
}
