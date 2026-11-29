import type { DraftPreviewQuestion } from '../../questions.ts';
import { cleanHtmlText, decodeHtmlEntities } from './html.ts';
import { extractBlocksByClass } from './html-blocks.ts';
import { displayChoiceAnswer, isCheckedInput, parsePhoneOptions, type HomeworkChoiceOption } from './phone-options.ts';

export type { HomeworkChoiceOption } from './phone-options.ts';

/**
 * 学习通手机端 doHomeWork 页面的解析与「草稿保存」表单构造。
 *
 * 这一层是纯函数，不做网络请求。字段名来自公开逆向实现中稳定的手机端页面：
 * - 题目页：`questionId`、`index`、`type{questionId}`、`workWrap`、`blankNum{questionId}`
 * - 提交表单：`#submitTest`，以及 session 字段 `courseId/classId/workRelationId/...`
 *
 * 只构造 `tempSave=true` 的草稿表单；没有正式提交的分支。
 */

export const DRAFT_SAVE_PATH = '/mooc-ans/work/phone/doNormalHomeWorkSubmit?tempSave=true';
export const DEFAULT_ORIGIN = 'https://mooc1-api.chaoxing.com';

export const RICH_TEXT_TYPES = new Set([4, 7]);
export const SAVEABLE_TYPES = new Set([0, 1, 2, 3, 9, 10, 14, 15, 16, 19, 21]);
const NESTED_BLANK_TYPES = new Set([15, 16, 19]);

export interface HomeworkSessionFields {
  courseId: string;
  classId: string;
  workRelationId: string;
  workRelationAnswerId: string;
  answerId: string;
  enc: string;
  encWork: string;
  cpi: string;
  knowledgeid: string;
}

export interface HomeworkBlank {
  slot: string;
  name: string;
  current: string;
}

export interface PhoneHomeworkQuestion {
  index: number;
  questionId: string;
  type: number;
  title: string;
  stemText: string | null;
  blanks: HomeworkBlank[];
  choiceOptions: HomeworkChoiceOption[];
  currentAnswer: string | null;
  supportsSave: boolean;
}

export interface DraftPageAnswer {
  blanks?: string[];
  choice?: string;
  choices?: string[];
}

export function parseHomeworkSession(html: string): HomeworkSessionFields {
  const fields = readScalarFields(html);
  const pick = (name: string): string => fields.get(name) ?? '';

  return {
    courseId: pick('courseId'),
    classId: pick('classId'),
    workRelationId: pick('workRelationId'),
    workRelationAnswerId: pick('workRelationAnswerId') || pick('answerId'),
    answerId: pick('answerId') || pick('workRelationAnswerId'),
    enc: pick('enc'),
    encWork: pick('encWork'),
    cpi: pick('cpi') || pick('currentCpi'),
    knowledgeid: pick('knowledgeid') || '0',
  };
}

export function parsePhoneQuestion(html: string): PhoneHomeworkQuestion {
  // 脚本和注释里可能有未渲染的示例控件，不能用它们推断学生作答。
  html = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const fields = readScalarFields(html);
  const questionId = fields.get('questionId')?.trim() ?? '';
  const index = Number(fields.get('index') ?? 0);
  const type = parseQuestionType(fields, questionId);
  const title = parseTitle(html);
  const stem = parseStem(html);
  const blanks = parseBlanks(fields, questionId, type);
  const choiceOptions = parsePhoneOptions(html, questionId);
  const checked = choiceOptions.filter((option) => option.checked).map((option) => option.value);
  const currentAnswer = checked.join(',') || blanks.map((blank) => blank.current).filter(Boolean).join('\n') ||
    fields.get(`answers${questionId}`)?.trim() || fields.get(`answer${questionId}`)?.trim() ||
    fields.get('answerEditor')?.trim() || null;
  const supportsSave =
    !RICH_TEXT_TYPES.has(type) &&
    (SAVEABLE_TYPES.has(type) || blanks.length > 0 || choiceOptions.length > 0);

  return {
    index,
    questionId,
    type,
    title,
    stemText: stem,
    blanks,
    choiceOptions,
    currentAnswer,
    supportsSave,
  };
}

export function previewPhoneQuestion(question: PhoneHomeworkQuestion): DraftPreviewQuestion {
  const raw = readableAnswer(question.currentAnswer ?? '');
  const choice = question.choiceOptions.length > 0 || [0, 1, 3, 21].includes(question.type);
  const answer = choice ? displayChoiceAnswer(raw, question.choiceOptions, question.type) : raw;
  const answers = question.blanks.length > 0
    ? question.blanks.map((blank) => readableAnswer(blank.current))
    : answer === '' ? [] : [answer];
  return {
    questionId: question.questionId,
    index: question.index + 1,
    stem: question.stemText ?? question.title,
    options: question.choiceOptions.map(({ label, text }) => ({ label, text })),
    answers,
  };
}

function readableAnswer(value: string): string {
  // 富文本编辑器会回传段落，普通答案里的 List<T> 等字面文本应原样展示。
  if (!/^\s*<(?:p|div|span|br)\b/i.test(value)) return value.trim();
  return value.split(/<br\b[^>]*>|<\/(?:p|div)\s*>/gi).map(cleanHtmlText).join('\n').trim();
}

/** 构造草稿保存表单；最后两处硬编码 `tempSave=true` 是防误提交的最后一道闸门。 */
export function buildDraftSaveForm(
  html: string,
  answer: DraftPageAnswer,
): Record<string, string> {
  const fields = parseSubmitTestFields(html);
  if (fields === null) {
    throw new Error('答题页缺少 #submitTest 提交表单，拒绝保存草稿');
  }
  fields.tempSave = 'true';

  const question = parsePhoneQuestion(html);
  const questionId = fields.questionId ?? question.questionId;
  if (questionId !== '' && fields.questionId === undefined) fields.questionId = questionId;

  mergeSessionFields(fields, parseHomeworkSession(html));

  if (answer.blanks !== undefined && answer.blanks.length > 0) {
    if (question.blanks.length > 0) {
      const blankValues: Record<string, string> = {};
      for (let i = 0; i < question.blanks.length; i += 1) {
        const blank = question.blanks[i];
        const value = answer.blanks[i];
        if (blank === undefined || value === undefined) continue;
        fields[blank.name] = value;
        blankValues[blank.name] = value;
      }
      if (NESTED_BLANK_TYPES.has(question.type)) {
        const answerJson = buildNestedBlankAnswer(html, questionId, blankValues);
        if (answerJson !== null) fields[`answer${questionId}`] = answerJson;
      }
    } else {
      for (let i = 0; i < answer.blanks.length; i += 1) {
        fields[`answer${questionId}${String(i + 1)}`] = answer.blanks[i] ?? '';
      }
    }
  }

  if (answer.choice !== undefined) fields[`answer${questionId}`] = answer.choice;
  if (answer.choices !== undefined && answer.choices.length > 0) {
    fields[`answers${questionId}`] = answer.choices.join(',');
  }

  fields.tempSave = 'true';
  return fields;
}

/**
 * 构造手机端 dHomework 地址。session 字段由 doHomeWork 页面解析得到；
 * 缺关键字段时由调用方拒绝，不带着空 enc 去请求。
 */
export function doHomeworkUrl(
  session: HomeworkSessionFields,
  index: number,
  origin = 'https://mooc1-api.chaoxing.com',
): string {
  const url = new URL(`${origin}/mooc-ans/work/phone/doHomeWork`);
  url.searchParams.set('courseId', session.courseId);
  url.searchParams.set('classId', session.classId);
  url.searchParams.set('workId', session.workRelationId);
  url.searchParams.set('workAnswerId', session.workRelationAnswerId || session.answerId);
  url.searchParams.set('cpi', session.cpi);
  url.searchParams.set('knowledgeid', session.knowledgeid || '0');
  url.searchParams.set('enc', session.enc);
  if (session.encWork !== '') url.searchParams.set('encWork', session.encWork);
  url.searchParams.set('mooc', '1');
  url.searchParams.set('source', '0');
  url.searchParams.set('index', String(index));
  return url.toString();
}

export function draftSaveUrl(origin = 'https://mooc1-api.chaoxing.com'): string {
  return `${origin.replace(/\/+$/, '')}${DRAFT_SAVE_PATH}`;
}

/**
 * 学习通页面地址是否可信。
 *
 * 默认只信 chaoxing.com；但允许配置基址（校园镜像/测试端点）及其主机，
 * 与 normalizeAssignmentUrl 的规则保持一致，否则镜像部署能同步作业却打不开答题页。
 * http 只在基址本身是 http（仅回环测试）时允许，避免把 Cookie 降级到明文。
 */
export function isTrustedHomeworkUrl(url: URL, baseUrl: string): boolean {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (host === 'chaoxing.com' || host.endsWith('.chaoxing.com')) {
    return url.protocol === 'https:';
  }
  // 非学习通主机只信配置的基址，并且协议/端口必须一致：
  // 否则 http 基址可以指向同名的另一个端口，或把真实的 https 会话降级成明文。
  return (
    url.protocol === base.protocol &&
    host === base.hostname.toLowerCase() &&
    url.port === base.port
  );
}

/** 从任务页里找 doHomeWork 链接；只返回可信基址下的 http(s) 地址。 */
export function extractDoHomeworkUrls(html: string, baseUrl = DEFAULT_ORIGIN): string[] {
  const urls: string[] = [];
  const pattern = /(?:https?:\/\/[^"'<>\s]+)?\/?[^"'<>\s]*doHomeWork[^"'<>\s]*/gi;
  for (const match of html.matchAll(pattern)) {
    const raw = decodeHtmlEntities(match[0]).replace(/&amp;/g, '&');
    try {
      const url = new URL(raw, baseUrl);
      if (!isTrustedHomeworkUrl(url, baseUrl)) continue;
      if (!urls.includes(url.toString())) urls.push(url.toString());
    } catch {
      // ignore malformed
    }
  }
  return urls;
}

function parseSubmitTestFields(html: string): Record<string, string> | null {
  const inner = extractFormInner(html);
  if (inner === null) return null;
  const fields: Record<string, string> = {};
  for (const match of inner.matchAll(/<input\b([^>]*)\/?>/gi)) {
    applyNamedField(fields, match[1] ?? '', undefined);
  }
  for (const match of inner.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    applyNamedField(fields, match[1] ?? '', match[2]);
  }
  return fields;
}

function extractFormInner(html: string): string | null {
  const open = /<form\b[^>]*\bid=["']submitTest["'][^>]*>/i.exec(html);
  if (open === null) return null;
  const start = open.index + open[0].length;
  const close = findMatchingClose(html, start, 'form');
  return html.slice(start, close);
}

function applyNamedField(
  fields: Record<string, string>,
  attrs: string,
  body: string | undefined,
): void {
  const name = readAttribute(attrs, 'name');
  if (name === null) return;
  const type = (readAttribute(attrs, 'type') ?? 'text').toLowerCase();
  if ((type === 'radio' || type === 'checkbox') && !isCheckedInput(attrs)) return;
  const value = readAttribute(attrs, 'value') ?? decodeHtmlEntities(body ?? '');
  if (name in fields && (type === 'checkbox' || name.startsWith('answers'))) {
    fields[name] = `${fields[name]},${value}`;
  } else {
    fields[name] = value;
  }
}

function parseQuestionType(fields: Map<string, string>, questionId: string): number {
  for (const key of [`type${questionId}`, 'questionDataType']) {
    const value = fields.get(key);
    if (value !== undefined && /^\d+$/.test(value)) return Number(value);
  }
  return -1;
}

function parseTitle(html: string): string {
  return cleanHtmlText(extractBlocksByClass(html, 'titType')[0]?.inner ?? '');
}

function parseStem(html: string): string | null {
  // 选项正文也带 workWrap，不能在缺少题干时用第一项冒充题干。
  const stem = extractBlocksByClass(html, 'workWrap').find((block) =>
    !(readAttribute(block.opening, 'class') ?? '').split(/\s+/).includes('centerSpan'),
  );
  return cleanHtmlText(stem?.inner ?? '') || null;
}

function parseBlanks(fields: Map<string, string>, questionId: string, type: number): HomeworkBlank[] {
  if (NESTED_BLANK_TYPES.has(type)) {
    const nested = parseNestedBlanks(fields, questionId);
    if (nested.length > 0) return nested;
  }
  const blankNum = fields.get(`blankNum${questionId}`) ?? '';
  const slots = blankNum
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (slots.length > 0) {
    return slots.map((slot) => {
      const name = `answer${questionId}${slot}`;
      return { slot, name, current: fields.get(name) ?? '' };
    });
  }
  const found: HomeworkBlank[] = [];
  const pattern = new RegExp(`^answer${escapeRegExp(questionId)}(\\d+)$`, 'i');
  for (const [name, current] of fields) {
    const slot = pattern.exec(name)?.[1];
    if (slot !== undefined) found.push({ slot, name, current });
  }
  return found;
}

function parseNestedBlanks(fields: Map<string, string>, questionId: string): HomeworkBlank[] {
  const blanks: HomeworkBlank[] = [];
  const prefix = `blankName${questionId}`;
  for (const [key, value] of fields) {
    if (!key.startsWith(prefix)) continue;
    const itemId = key.slice(prefix.length);
    for (const slot of value.split(',').map((part) => part.trim()).filter(Boolean)) {
      const name = `my-content${itemId}-${slot}`;
      blanks.push({ slot: `${itemId}-${slot}`, name, current: fields.get(name) ?? '' });
    }
  }
  if (blanks.length > 0) return blanks;
  for (const [name, current] of fields) {
    if (name.startsWith('my-content')) blanks.push({ slot: name.slice('my-content'.length), name, current });
  }
  return blanks;
}

function buildNestedBlankAnswer(
  html: string,
  questionId: string,
  blankValues: Record<string, string>,
): string | null {
  const answerField = `answer${questionId}`;
  const answerObj: Record<string, { answer: Array<{ name: string; content: string }>; type: number }> =
    {};
  const fields = readScalarFields(html);
  for (const match of html.matchAll(/<ul\b([^>]*\bclass=["'][^"']*\bblankList\b[^"']*["'][^>]*)>/gi)) {
    const attrs = match[1] ?? '';
    const data = readAttribute(attrs, 'data');
    const itemId = readAttribute(attrs, 'data-itemId');
    if (data !== answerField || itemId === null) continue;
    const blankName = fields.get(`blankName${questionId}${itemId}`) ?? '1,';
    const slots = blankName.split(',').map((part) => part.trim()).filter((part) => part !== '');
    const answer = slots.map((slot, index) => {
      const fieldName = `my-content${itemId}-${slot}`;
      const raw = blankValues[fieldName] ?? fields.get(fieldName) ?? '';
      return { name: String(index + 1), content: wrapBlank(raw) };
    });
    answerObj[itemId] = { answer, type: readInnerQuestionType(html, itemId) };
  }
  return Object.keys(answerObj).length === 0 ? null : JSON.stringify([answerObj]);
}

function readInnerQuestionType(html: string, itemId: string): number {
  for (const match of html.matchAll(
    /<input\b([^>]*\bclass=["'][^"']*\binnerQuestion\b[^"']*["'][^>]*)>/gi,
  )) {
    const attrs = match[1] ?? '';
    if (readAttribute(attrs, 'data') !== itemId) continue;
    const raw = readAttribute(attrs, 'value') ?? '2';
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) ? parsed : 2;
  }
  return 2;
}

function wrapBlank(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '' || /<[a-zA-Z]/.test(trimmed)) return value;
  return `<p>${value}</p>`;
}

function mergeSessionFields(fields: Record<string, string>, session: HomeworkSessionFields): void {
  const pairs: Array<[string, string]> = [
    ['enc', session.enc],
    ['encWork', session.encWork],
    ['courseId', session.courseId],
    ['classId', session.classId],
    ['workRelationId', session.workRelationId],
    ['workRelationAnswerId', session.workRelationAnswerId],
    ['answerId', session.answerId],
    ['cpi', session.cpi],
    ['currentCpi', session.cpi],
    ['knowledgeid', session.knowledgeid],
  ];
  for (const [key, value] of pairs) {
    if (value !== '' && (fields[key] === undefined || fields[key] === '')) fields[key] = value;
  }
}

/** 单选/复选控件的 value 是候选值；它们的作答状态只在 parsePhoneOptions 里读取。 */
function readScalarFields(html: string): Map<string, string> {
  const fields = new Map<string, string>();
  const controls = /<input\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>|<textarea\b([^>]*)>([\s\S]*?)<\/textarea\s*>/gi;
  for (const match of html.matchAll(controls)) {
    const attrs = match[1] ?? match[2] ?? '';
    const type = readAttribute(attrs, 'type') ?? 'text';
    if (/^(radio|checkbox|button|reset|submit|image|file)$/i.test(type)) continue;
    const value = match[3] === undefined ? readAttribute(attrs, 'value') ?? '' : decodeHtmlEntities(match[3]);
    for (const key of [readAttribute(attrs, 'name'), readAttribute(attrs, 'id')]) {
      if (key && !fields.get(key)) fields.set(key, value);
    }
  }
  return fields;
}

function readAttribute(attrs: string, name: string): string | null {
  const match = new RegExp(`(?:^|\\s)${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return match === null ? null : decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '');
}

function findMatchingClose(html: string, start: number, tag: string): number {
  const open = new RegExp(`<${escapeRegExp(tag)}\\b[^>]*>`, 'gi');
  const close = new RegExp(`</${escapeRegExp(tag)}\\s*>`, 'gi');
  let depth = 1;
  let cursor = start;
  while (depth > 0 && cursor < html.length) {
    open.lastIndex = cursor;
    close.lastIndex = cursor;
    const nextOpen = open.exec(html);
    const nextClose = close.exec(html);
    if (nextClose === null) return html.length;
    if (
      nextOpen !== null &&
      nextOpen.index < nextClose.index &&
      !nextOpen[0].trimEnd().endsWith('/>')
    ) {
      depth += 1;
      cursor = nextOpen.index + nextOpen[0].length;
    } else {
      depth -= 1;
      if (depth === 0) return nextClose.index;
      cursor = nextClose.index + nextClose[0].length;
    }
  }
  return html.length;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
