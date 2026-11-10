import { cleanHtmlText, readAttribute } from './html.ts';
import { extractBlocksByClass } from './html-blocks.ts';

/**
 * 电脑端 dowork 页的选项块。
 *
 * 题目解析与正式提交都要读同一套 `.answerBg` 结构：题干侧只需要 label/text，
 * 提交侧还需要 span 上的 `data` 值。放在这里共用，避免两个解析器各自漂移。
 */

export interface DesktopOption {
  /** A/B/C... */
  label: string;
  /** span 的 data 属性；提交时写入 answer<qid> */
  value: string;
  text: string;
}

export function extractDesktopOptions(inner: string): DesktopOption[] {
  return extractBlocksByClass(inner, 'answerBg').map((block, index) => {
    // 选项标记在 .answer_p 之前；题干富文本里也可能出现带 data 的 span，
    // 不能把它的值当成标签或提交值。
    const markerHtml =
      block.inner.split(/<div\b[^>]*\bclass=["'][^"']*\banswer_p\b/i)[0] ?? block.inner;
    const label = desktopOptionLabel(block.opening, markerHtml, index);
    const span = /<span\b[^>]*\bdata=["']([^"']*)["'][^>]*>/i.exec(markerHtml);
    const value = span?.[1] === undefined || span[1] === '' ? label : span[1];
    const textBlock = extractBlocksByClass(block.inner, 'answer_p')[0];
    const text = cleanHtmlText(textBlock?.inner ?? block.inner);
    return { label, value, text: text === '' ? '[图片]' : text };
  });
}

function desktopOptionLabel(opening: string, inner: string, index: number): string {
  const aria = readAttribute(opening, 'aria-label') ?? '';
  const ariaMatch = /^\s*([A-Z])\b/i.exec(aria);
  if (ariaMatch?.[1] !== undefined) return ariaMatch[1].toUpperCase();
  const span = /<span\b[^>]*\bdata=["']([A-Z])["'][^>]*>/i.exec(inner);
  if (span?.[1] !== undefined) return span[1].toUpperCase();
  return String.fromCharCode(65 + index);
}
