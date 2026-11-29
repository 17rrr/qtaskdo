import { FALSE_OPTION_VALUES, TRUE_OPTION_VALUES } from '../../answer-format.ts';
import type { QuestionOption } from '../../questions.ts';
import { cleanHtmlText, readAttribute } from './html.ts';
import { findClosingTag } from './html-blocks.ts';

export interface HomeworkChoiceOption extends QuestionOption {
  name: string;
  value: string;
  checked: boolean;
}

/** checked 是布尔属性；aria-checked、class 或其它属性的值不表示原生控件已选。 */
export function isCheckedInput(attrs: string): boolean {
  return /(?:^|\s)checked(?=[\s=/]|$)/i.test(attrs.replace(/"[^"]*"|'[^']*'/g, '""'));
}

export function parsePhoneOptions(html: string, questionId: string): HomeworkChoiceOption[] {
  const options = new Map<string, HomeworkChoiceOption>();
  const controls = /<input\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>|<span\b([^>]*\bclass=["'][^"']*\bchoose\b[^"']*["'][^>]*)>([\s\S]*?)<\/span>/gi;
  for (const match of html.matchAll(controls)) {
    const input = match[1] !== undefined;
    const attrs = match[1] ?? match[2] ?? '';
    if (input && !/^(radio|checkbox)$/i.test(readAttribute(attrs, 'type') ?? '')) continue;
    const name = readAttribute(attrs, input ? 'name' : 'data');
    if (name !== `answer${questionId}` && name !== `answers${questionId}`) continue;
    const marker = cleanHtmlText(match[3] ?? '');
    const value = readAttribute(attrs, input ? 'value' : 'orichoice') ?? marker;
    if (value === '') continue;

    const checked = input ? isCheckedInput(attrs) : (readAttribute(attrs, 'class') ?? '').split(/\s+/).includes('checked');
    const previous = options.get(value);
    const aria = cleanHtmlText(readAttribute(attrs, 'aria-label') ?? '');
    const adjacent = adjacentOptionText(html.slice(match.index + match[0].length));
    const prefix = /^(?:选项\s*)?([A-Z])(?:[.．、:：\s]+|$)/i;
    const label = (prefix.exec(aria)?.[1] ?? prefix.exec(marker)?.[1] ?? prefix.exec(adjacent)?.[1] ??
      previous?.label ?? (/^[A-Z]$/i.test(value) ? value : String.fromCharCode(65 + options.size))).toUpperCase();
    const text = aria.replace(prefix, '') || adjacent.replace(prefix, '') || marker.replace(prefix, '') || previous?.text || value;
    options.set(value, { name, value, checked: checked || previous?.checked === true, label, text });
  }
  return [...options.values()];
}

function adjacentOptionText(after: string): string {
  const plain = /^[^<]+/.exec(after)?.[0].trim();
  if (plain) return cleanHtmlText(plain);
  const open = /^\s*<(div|label|span|p)\b([^>]*)>/i.exec(after);
  if (open === null) return '';
  const tag = (open[1] ?? '').toLowerCase();
  const classes = readAttribute(open[2] ?? '', 'class');
  if (tag !== 'label' && !(tag === 'span' && classes === null) && !classes?.split(/\s+/).includes('centerSpan')) return '';
  const end = findClosingTag(after, tag, open[0].length);
  return end === null ? '' : cleanHtmlText(after.slice(open[0].length, end.start));
}

/** 手机端隐藏字段可能保存平台值或连写的选项字母；显示时对回本页的选项。 */
export function displayChoiceAnswer(raw: string, options: HomeworkChoiceOption[], type: number): string {
  const byValue = new Map(options.map((option) => [option.value, option]));
  let values = byValue.has(raw) ? [raw] : raw.split(/[,，、;；\s]+/).filter(Boolean);
  if ((type === 1 || type === 21) && /^[A-Z]{2,}$/i.test(raw) && !byValue.has(raw)) {
    const letters = [...raw];
    if (letters.every((letter) => options.some((option) => option.label === letter || option.value === letter))) values = letters;
  }
  return values.map((value) => {
    const option = byValue.get(value);
    if (type === 3) {
      for (const word of [option?.text, value]) {
        if (TRUE_OPTION_VALUES.has(word?.toLowerCase() ?? '')) return '对';
        if (FALSE_OPTION_VALUES.has(word?.toLowerCase() ?? '')) return '错';
      }
    }
    return option?.label ?? value;
  }).join(',');
}
