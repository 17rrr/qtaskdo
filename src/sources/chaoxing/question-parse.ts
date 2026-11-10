import type {
  AssignmentQuestion,
  QuestionOption,
  QuestionType,
} from '../../assignments/types.ts';
import { cleanHtmlText, readAttribute } from './html.ts';
import type { ChaoxingError } from './types.ts';

/**
 * 解析 `selectWorkQuestion` 返回的明文题目 HTML。
 *
 * 只认学习通确实出现过的三套结构：
 * - `.TiMu`：旧版考试/测验题目块
 * - `.questionLi` / `.questionItem`：新版章节测验题目块
 * - `.question-wrapper` / `.examQuestion`：带 data-question-id 的包装
 *
 * 不追求通用 DOM：题目里有嵌套 div，所以用一个小的标签深度扫描器取完整块。
 * 一个题目都认不出来时返回 parse 错误，绝不把「页面改版」当成「没有题目」。
 */

const DEFAULT_BASE_URL = 'https://mooc1.chaoxing.com';
const QUESTION_CLASSES = [
  'TiMu',
  'questionLi',
  'questionItem',
  'examQuestion',
  'question-wrapper',
  'question-box',
] as const;
const STEM_CLASSES = [
  'Zy_TItle',
  'q_content',
  'stem_wrap',
  'mark_question',
  'mark_name',
  'question-title',
  'question-stem',
] as const;
const OPTION_CLASSES = [
  'Zy_ulTop',
  'question-options',
  'answerList',
  'optionList',
  'options',
] as const;

const TYPE_LABELS: ReadonlyArray<{ pattern: RegExp; type: QuestionType }> = [
  { pattern: /单选题|单选/, type: 'single_choice' },
  { pattern: /多选题|多选/, type: 'multiple_choice' },
  { pattern: /判断题|判断/, type: 'true_false' },
  { pattern: /填空题|填空/, type: 'fill_blank' },
  { pattern: /简答题|论述题|计算题|分析题|问答题|简答/, type: 'short_answer' },
];

const MAX_IMAGES = 20;

export interface ParseQuestionOptions {
  baseUrl?: string;
}

export type ParseQuestionResult =
  | { ok: true; questions: AssignmentQuestion[]; warnings: string[] }
  | { ok: false; error: ChaoxingError };

export function parseQuestionPage(
  html: string,
  options: ParseQuestionOptions = {},
): ParseQuestionResult {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const warnings: string[] = [];

  // 加密字体页面的可见文本是私用区字形，继续解析只会把乱码发给 AI。
  // ADR 0004 明确选择「直接报错」而不是猜。
  if (/font-cxsecret/i.test(html)) {
    return {
      ok: false,
      error: {
        kind: 'parse',
        message: '题目文本使用加密字体，当前版本不支持字体解密',
      },
    };
  }

  const blocks = firstNonEmptyBlocks(html);
  if (blocks.length === 0) {
    return {
      ok: false,
      error: { kind: 'parse', message: '未识别到题目，学习通题目页面可能已改版' },
    };
  }

  const questions: AssignmentQuestion[] = [];
  const seenIds = new Set<string>();

  for (const [zeroBased, block] of blocks.entries()) {
    const parsed = parseQuestionBlock(block, zeroBased + 1, baseUrl);
    if (parsed === null) {
      warnings.push(`第 ${String(zeroBased + 1)} 个题目块没有可读题干，已跳过`);
      continue;
    }
    let externalId = parsed.externalId;
    let suffix = 2;
    while (seenIds.has(externalId)) {
      externalId = `${parsed.externalId}-${String(suffix)}`;
      suffix += 1;
    }
    parsed.externalId = externalId;
    seenIds.add(externalId);
    if (parsed.images.length > 0) {
      warnings.push(`第 ${String(parsed.index)} 题含图片，AI 仅依据文字作答`);
    }
    if (parsed.type === 'unknown') {
      warnings.push(`第 ${String(parsed.index)} 题未识别题型，答案格式可能不准确`);
    }
    if (
      (parsed.type === 'single_choice' || parsed.type === 'multiple_choice') &&
      parsed.options.length === 0
    ) {
      warnings.push(`第 ${String(parsed.index)} 题未解析到选项，答案字母无法核对`);
    }
    questions.push(parsed);
  }

  if (questions.length === 0) {
    return {
      ok: false,
      error: { kind: 'parse', message: '识别到题目块，但没有可读题干' },
    };
  }

  return { ok: true, questions, warnings };
}

interface Block {
  tag: string;
  opening: string;
  inner: string;
  start: number;
  end: number;
}

function firstNonEmptyBlocks(html: string): Block[] {
  const collected: Block[] = [];
  for (const className of QUESTION_CLASSES) {
    for (const block of extractBlocksByClass(html, className)) {
      // 同一位置的重复命中直接忽略（不同 class 可能落在同一个标签上）。
      if (
        collected.some(
          (existing) => existing.start === block.start && existing.end === block.end,
        )
      ) {
        continue;
      }
      collected.push(block);
    }
  }

  // 容器和子块可能同时命中不同 class：保留最细粒度的块，跳过包住它的容器。
  // 电脑端 dowork 页就是这种情况：外层 TiMu 包住 30 个 questionLi。
  return collected
    .filter((block) => !collected.some((other) => other !== block && contains(block, other)))
    .sort((a, b) => a.start - b.start);
}

function contains(outer: Block, inner: Block): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

function extractBlocksByClass(html: string, className: string): Block[] {
  const blocks: Block[] = [];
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

function findClosingTag(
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

function parseQuestionBlock(
  block: Block,
  index: number,
  baseUrl: string,
): AssignmentQuestion | null {
  const fullText = cleanHtmlText(block.inner);
  const typeLabel = detectTypeLabel(block.opening, fullText);
  const options = extractOptions(block.inner);
  const stem = extractStem(block.inner, fullText, typeLabel);
  if (stem === '') return null;

  const type = typeLabel === null ? inferType(options) : typeOfLabel(typeLabel);
  const externalId =
    readAttribute(block.opening, 'data-question-id') ??
    readAttribute(block.opening, 'data-qid') ??
    readAttribute(block.opening, 'id') ??
    `q${String(index)}`;

  return {
    externalId: externalId.slice(0, 100),
    index,
    type,
    typeLabel,
    stem,
    options,
    images: extractImages(block.inner, baseUrl),
  };
}

function detectTypeLabel(opening: string, fullText: string): string | null {
  const bracket = /【\s*([^】]{1,12})\s*】/.exec(fullText);
  if (bracket !== null) {
    const label = (bracket[1] ?? '').trim();
    if (TYPE_LABELS.some((entry) => entry.pattern.test(label))) return label;
  }

  // 电脑端 dowork 页把题型写在题目块的 typeName 属性上。
  const typeName = readAttribute(opening, 'typeName');
  if (typeName !== null && TYPE_LABELS.some((entry) => entry.pattern.test(typeName))) {
    return typeName;
  }

  const classes = (readAttribute(opening, 'class') ?? '').toLowerCase();
  if (classes.includes('singlechoice')) return '单选题';
  if (classes.includes('multiplechoice')) return '多选题';
  if (classes.includes('judgement') || classes.includes('truefalse')) return '判断题';
  if (classes.includes('fillblank')) return '填空题';
  if (classes.includes('shortanswer') || classes.includes('essay')) return '简答题';
  return null;
}

function typeOfLabel(label: string): QuestionType {
  for (const entry of TYPE_LABELS) {
    if (entry.pattern.test(label)) return entry.type;
  }
  return 'unknown';
}

function inferType(options: QuestionOption[]): QuestionType {
  if (options.length === 2 && options.every((option) => /^(对|错|正确|错误|是|否)$/.test(option.text))) {
    return 'true_false';
  }
  return 'unknown';
}

function extractStem(
  inner: string,
  fullText: string,
  typeLabel: string | null,
): string {
  let stem = '';
  let fromDedicatedElement = false;
  for (const className of STEM_CLASSES) {
    const html = innerHtmlOfFirstElementByClass(inner, className);
    if (html !== null) {
      stem = cleanHtmlText(html);
      if (stem !== '') {
        fromDedicatedElement = true;
        break;
      }
    }
  }

  if (!fromDedicatedElement) {
    // 没有专用题干节点时只能退回整块文本。不能按选项文本做全局删除：
    // 选项是「1」「2」而题干是「1 + 1 = ?」时，会把题干删成「+ = ?」。
    // 只按选项标签截断（A. / B. 这类），保留题干里的数字。
    stem = fullText;
    const optionStart = /(?:^|\s)[A-Z][.、．]\s+/.exec(stem);
    if (optionStart !== null && optionStart.index > 0) {
      stem = stem.slice(0, optionStart.index);
    }
  }

  // 去掉题号和「(单选题, 2分)」这类排版信息，别让它们干扰 AI。
  stem = stem
    .replace(/^\s*\d+\s*[.、．]\s*/, '')
    .replace(
      /^\(\s*(?:单选题|多选题|判断题|填空题|简答题|计算题|论述题|分析题)[^)]*\)\s*/,
      '',
    );

  if (typeLabel !== null) {
    stem = stem.replace(`【${typeLabel}】`, ' ').replace(/\s+/g, ' ').trim();
  }
  return stem.replace(/\s+/g, ' ').trim();
}

function extractOptions(inner: string): QuestionOption[] {
  const desktop = extractDesktopOptions(inner);
  if (desktop.length >= 2) return desktop;

  for (const className of OPTION_CLASSES) {
    const html = innerHtmlOfFirstElementByClass(inner, className);
    if (html === null) continue;
    const options = parseListItems(html);
    if (options.length > 0) return options;
  }

  // 没有已知 class 时，找第一个至少有两个 li 的 ul。
  const ulRe = /<ul\b[^>]*>([\s\S]*?)<\/ul>/gi;
  let match: RegExpExecArray | null;
  while ((match = ulRe.exec(inner)) !== null) {
    const options = parseListItems(match[1] ?? '');
    if (options.length >= 2) return options;
  }
  return [];
}

/**
 * 电脑端 dowork 页的选项：
 * <div class="answerBg" aria-label="A 作业调度与控制选择">
 *   <span data="A">A</span>
 *   <div class="answer_p">作业调度与控制</div>
 * </div>
 */
function extractDesktopOptions(inner: string): QuestionOption[] {
  const blocks = extractBlocksByClass(inner, 'answerBg');
  if (blocks.length < 2) return [];
  return blocks.map((block, index) => {
    const label = desktopOptionLabel(block.opening, block.inner, index);
    const textHtml = innerHtmlOfFirstElementByClass(block.inner, 'answer_p');
    const text = cleanHtmlText(textHtml ?? block.inner);
    return { label, text: text === '' ? '[图片]' : text };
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

function parseListItems(html: string): QuestionOption[] {
  const options: QuestionOption[] = [];
  const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  let match: RegExpExecArray | null;
  let itemIndex = 0;
  while ((match = liRe.exec(html)) !== null) {
    const itemHtml = match[1] ?? '';
    const text = cleanHtmlText(itemHtml);

    let label = '';
    let labelIsExplicit = false;
    const labelMatch =
      /<i\b[^>]*class="[^"]*\bfl\b[^"]*"[^>]*>([\s\S]*?)<\/i>/i.exec(itemHtml) ??
      /<span\b[^>]*class="[^"]*(?:label|option-label)[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(
        itemHtml,
      );
    if (labelMatch !== null) {
      const candidate = cleanHtmlText(labelMatch[1] ?? '');
      if (/^[A-Z]$/.test(candidate)) {
        label = candidate;
        labelIsExplicit = true;
      }
    }
    if (label === '') {
      const prefix = /^([A-Z])[.、．:：\s]/.exec(text);
      if (prefix !== null && prefix[1] !== undefined) {
        label = prefix[1];
        labelIsExplicit = true;
      }
    }
    if (label === '') label = optionLabel(itemIndex);
    itemIndex += 1;

    // 只有标签真的出现在文本里时才剥掉它。推断出来的 A/B/C 不能从
    // "Apple" / "Banana" 里删首字母，否则选项内容会变成 "pple"。
    let optionText = labelIsExplicit
      ? text.replace(new RegExp(`^${label}[.、．:：\\s]*`), '').trim()
      : text;
    if (optionText === '' && /<img\b/i.test(itemHtml)) optionText = '[图片]';
    if (optionText === '') continue;
    options.push({ label, text: optionText });
  }
  return options;
}

function optionLabel(index: number): string {
  return String.fromCharCode('A'.charCodeAt(0) + (index % 26));
}

function extractImages(inner: string, baseUrl: string): string[] {
  const images: string[] = [];
  const imgRe = /<img\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = imgRe.exec(inner)) !== null && images.length < MAX_IMAGES) {
    const raw =
      readAttribute(match[0], 'src') ??
      readAttribute(match[0], 'data-src') ??
      readAttribute(match[0], 'data-original');
    if (raw === null) continue;
    const normalized = normalizeImageUrl(raw, baseUrl);
    if (normalized !== null && !images.includes(normalized)) images.push(normalized);
  }
  return images;
}

function normalizeImageUrl(raw: string, baseUrl: string): string | null {
  try {
    const url = new URL(raw, baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function innerHtmlOfFirstElementByClass(html: string, className: string): string | null {
  const openingRe = /<([a-z][a-z0-9]*)\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = openingRe.exec(html)) !== null) {
    const classes = (readAttribute(match[0], 'class') ?? '').split(/\s+/);
    if (!classes.includes(className)) continue;
    const tag = (match[1] ?? '').toLowerCase();
    if (tag === '') continue;
    const closing = findClosingTag(html, tag, openingRe.lastIndex);
    if (closing === null) continue;
    return html.slice(openingRe.lastIndex, closing.start);
  }
  return null;
}
