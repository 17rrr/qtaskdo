import { readAttribute } from './html.ts';

/**
 * 按 class 取完整的 HTML 块。
 *
 * 学习通页面没有稳定的 DOM 库可用，题目块、选项块又都是嵌套 div。
 * 这里只做一件事：从开始标签找到同名结束标签，返回块的内容与位置。
 * 调用方决定「哪个 class 才是题目块」，本模块不认识任何学习通业务字段。
 */

export interface HtmlBlock {
  tag: string;
  opening: string;
  inner: string;
  start: number;
  end: number;
}

export function extractBlocksByClass(html: string, className: string): HtmlBlock[] {
  const blocks: HtmlBlock[] = [];
  const openingRe = /<([a-z][a-z0-9]*)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = openingRe.exec(html)) !== null) {
    const opening = match[0];
    const classes = (readAttribute(opening, 'class') ?? '').split(/\s+/);
    if (!classes.includes(className)) continue;

    const tag = (match[1] ?? '').toLowerCase();
    if (tag === '') continue;
    const contentStart = match.index + opening.length;
    const closing = findClosingTag(html, tag, contentStart);
    if (closing === null) continue;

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
export function innermostBlocks(blocks: HtmlBlock[]): HtmlBlock[] {
  return blocks
    .filter((block) => !blocks.some((other) => other !== block && contains(block, other)))
    .sort((a, b) => a.start - b.start);
}

function contains(outer: HtmlBlock, inner: HtmlBlock): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

export function findClosingTag(
  html: string,
  tag: string,
  from: number,
): { start: number; end: number } | null {
  const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = from;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html)) !== null) {
    if (match[0].endsWith('/>')) continue;
    if (match[1] === '/') {
      depth -= 1;
      if (depth === 0) return { start: match.index, end: tagRe.lastIndex };
    } else {
      depth += 1;
    }
  }
  return null;
}
