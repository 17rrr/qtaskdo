import { decodeHtmlEntities } from './html.ts';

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

export interface HomeworkChoiceOption {
  name: string;
  value: string;
  checked: boolean;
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
  const pick = (id: string, name = id): string =>
    readIdValue(html, id) ?? readNamedValue(html, name) ?? '';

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
  const questionId = readIdValue(html, 'questionId') ?? readNamedValue(html, 'questionId') ?? '';
  const indexRaw = readIdValue(html, 'index') ?? readNamedValue(html, 'index') ?? '0';
  const parsedIndex = Number.parseInt(indexRaw, 10);
  const index = Number.isFinite(parsedIndex) ? parsedIndex : 0;
  const type = parseQuestionType(html, questionId);
  const title = parseTitle(html);
  const stem = parseStem(html);
  const blanks = parseBlanks(html, questionId, type);
  const choice = parseChoiceOptions(html, questionId);
  let currentAnswer = choice.current;
  if (currentAnswer === null && blanks.length > 0) {
    const filled = blanks.map((blank) => blank.current).filter((value) => value !== '');
    currentAnswer = filled.length > 0 ? filled.join('\n') : null;
  }
  if (currentAnswer === null) {
    const editor =
      readIdValue(html, 'answerEditor') ?? readNamedValue(html, `answer${questionId}`);
    if (editor !== null && editor.trim() !== '') currentAnswer = editor;
  }
  const supportsSave =
    !RICH_TEXT_TYPES.has(type) &&
    (SAVEABLE_TYPES.has(type) || blanks.length > 0 || choice.options.length > 0);

  return {
    index,
    questionId,
    type,
    title,
    stemText: stem,
    blanks,
    choiceOptions: choice.options,
    currentAnswer,
    supportsSave,
  };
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

  const questionId =
    fields.questionId ?? readIdValue(html, 'questionId') ?? readNamedValue(html, 'questionId') ?? '';
  if (questionId !== '' && fields.questionId === undefined) fields.questionId = questionId;

  mergeSessionFields(fields, parseHomeworkSession(html));
  const question = parsePhoneQuestion(html);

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
  if ((type === 'radio' || type === 'checkbox') && !/\bchecked\b/i.test(attrs)) return;
  const value = readAttribute(attrs, 'value') ?? decodeHtmlEntities(body ?? '');
  if (name in fields && (type === 'checkbox' || name.startsWith('answers'))) {
    fields[name] = `${fields[name]},${value}`;
  } else {
    fields[name] = value;
  }
}

function parseQuestionType(html: string, questionId: string): number {
  const typed = readNamedValue(html, `type${questionId}`);
  if (typed !== null && /^\d+$/.test(typed)) return Number.parseInt(typed, 10);
  const dataType = readIdValue(html, 'questionDataType');
  if (dataType !== null && /^\d+$/.test(dataType)) return Number.parseInt(dataType, 10);
  return -1;
}

function parseTitle(html: string): string {
  const match = /<[^>]*\bclass=["'][^"']*\btitType\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/i.exec(
    html,
  );
  if (match !== null) return stripTags(match[1] ?? '');
  return '';
}

function parseStem(html: string): string | null {
  const open = /<([a-zA-Z][\w:-]*)\b[^>]*\bclass=["'][^"']*\bworkWrap\b[^"']*["'][^>]*>/i.exec(
    html,
  );
  if (open === null || open.index === undefined) return null;
  const start = open.index + open[0].length;
  const close = findMatchingClose(html, start, open[1] ?? 'div');
  const text = stripTags(html.slice(start, close));
  return text === '' ? null : text;
}

function parseBlanks(html: string, questionId: string, type: number): HomeworkBlank[] {
  if (NESTED_BLANK_TYPES.has(type)) {
    const nested = parseNestedBlanks(html, questionId);
    if (nested.length > 0) return nested;
  }
  const blankNum =
    readIdValue(html, `blankNum${questionId}`) ??
    readNamedValue(html, `blankNum${questionId}`) ??
    '';
  const slots = blankNum
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (slots.length > 0) {
    return slots.map((slot) => {
      const name = `answer${questionId}${slot}`;
      return { slot, name, current: readNamedValue(html, name) ?? readIdValue(html, name) ?? '' };
    });
  }
  const found: HomeworkBlank[] = [];
  const pattern = new RegExp(
    `\\b(?:name|id)=["']answer${escapeRegExp(questionId)}(\\d+)["']`,
    'gi',
  );
  for (const match of html.matchAll(pattern)) {
    const slot = match[1] ?? '';
    if (slot === '' || found.some((blank) => blank.slot === slot)) continue;
    const name = `answer${questionId}${slot}`;
    found.push({ slot, name, current: readNamedValue(html, name) ?? readIdValue(html, name) ?? '' });
  }
  return found;
}

function parseNestedBlanks(html: string, questionId: string): HomeworkBlank[] {
  const blanks: HomeworkBlank[] = [];
  const pattern = new RegExp(
    `\\bid=["']blankName${escapeRegExp(questionId)}([^"']+)["'][^>]*\\bvalue=["']([^"']*)["']`,
    'gi',
  );
  for (const match of html.matchAll(pattern)) {
    const itemId = match[1] ?? '';
    for (const slot of (match[2] ?? '').split(',').map((part) => part.trim())) {
      if (slot === '') continue;
      const name = `my-content${itemId}-${slot}`;
      blanks.push({ slot: `${itemId}-${slot}`, name, current: readIdValue(html, name) ?? '' });
    }
  }
  if (blanks.length > 0) return blanks;
  for (const match of html.matchAll(
    /<(?:textarea|input)\b[^>]*\bid=["'](my-content[^"']+)["'][^>]*>/gi,
  )) {
    const name = match[1] ?? '';
    if (name === '') continue;
    blanks.push({ slot: name.replace(/^my-content/, ''), name, current: readIdValue(html, name) ?? '' });
  }
  return blanks;
}

function parseChoiceOptions(html: string, questionId: string): {
  options: HomeworkChoiceOption[];
  current: string | null;
} {
  const options: HomeworkChoiceOption[] = [];
  const seen = new Set<string>();
  const push = (name: string, value: string, checked: boolean): void => {
    const cleaned = value.trim();
    if (cleaned === '') return;
    const key = `${name}\u0000${cleaned}`;
    if (seen.has(key)) return;
    seen.add(key);
    options.push({ name, value: cleaned, checked });
  };

  const matchesQuestion = (name: string): boolean =>
    questionId === '' || name === `answer${questionId}` || name === `answers${questionId}`;

  for (const match of html.matchAll(
    /<input\b([^>]*\btype=["'](?:radio|checkbox)["'][^>]*)>/gi,
  )) {
    const attrs = match[1] ?? '';
    const name = readAttribute(attrs, 'name');
    const value = readAttribute(attrs, 'value');
    if (name === null || value === null || !matchesQuestion(name)) continue;
    push(name, value, /\bchecked\b/i.test(attrs));
  }

  // 手机端答题页不用 radio/checkbox，而是：
  //   <span data="answer<qid>" class="choose check" orichoice="A">A</span>
  // 选中状态靠 class="checked"，答案写回隐藏 input answer<qid>。
  for (const match of html.matchAll(
    /<span\b([^>]*\bclass=["'][^"']*\bchoose\b[^"']*["'][^>]*)>([\s\S]*?)<\/span>/gi,
  )) {
    const attrs = match[1] ?? '';
    const name = readAttribute(attrs, 'data');
    if (name === null || !matchesQuestion(name)) continue;
    const value = readAttribute(attrs, 'orichoice') ?? stripTags(match[2] ?? '');
    const className = readAttribute(attrs, 'class') ?? '';
    push(name, value, /\bchecked\b/i.test(className));
  }

  const checked = options.filter((option) => option.checked).map((option) => option.value);
  return { options, current: checked.length === 0 ? null : checked.join(',') };
}

function buildNestedBlankAnswer(
  html: string,
  questionId: string,
  blankValues: Record<string, string>,
): string | null {
  const answerField = `answer${questionId}`;
  const answerObj: Record<string, { answer: Array<{ name: string; content: string }>; type: number }> =
    {};
  for (const match of html.matchAll(/<ul\b([^>]*\bclass=["'][^"']*\bblankList\b[^"']*["'][^>]*)>/gi)) {
    const attrs = match[1] ?? '';
    const data = readAttribute(attrs, 'data');
    const itemId = readAttribute(attrs, 'data-itemId');
    if (data !== answerField || itemId === null) continue;
    const blankName = readIdValue(html, `blankName${questionId}${itemId}`) ?? '1,';
    const slots = blankName.split(',').map((part) => part.trim()).filter((part) => part !== '');
    const answer = slots.map((slot, index) => {
      const fieldName = `my-content${itemId}-${slot}`;
      const raw = blankValues[fieldName] ?? readIdValue(html, fieldName) ?? '';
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

function readNamedValue(html: string, name: string): string | null {
  const escaped = escapeRegExp(name);
  const patterns = [
    new RegExp(`<input\\b[^>]*\\bname=["']${escaped}["'][^>]*\\bvalue=["']([^"']*)["']`, 'i'),
    new RegExp(`<input\\b[^>]*\\bvalue=["']([^"']*)["'][^>]*\\bname=["']${escaped}["']`, 'i'),
    new RegExp(
      `<textarea\\b[^>]*\\bname=["']${escaped}["'][^>]*>([\\s\\S]*?)<\\/textarea>`,
      'i',
    ),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match?.[1] !== undefined) return decodeHtmlEntities(match[1]);
  }
  return null;
}

function readIdValue(html: string, id: string): string | null {
  const escaped = escapeRegExp(id);
  const patterns = [
    new RegExp(`<input\\b[^>]*\\bid=["']${escaped}["'][^>]*\\bvalue=["']([^"']*)["']`, 'i'),
    new RegExp(`<input\\b[^>]*\\bvalue=["']([^"']*)["'][^>]*\\bid=["']${escaped}["']`, 'i'),
    new RegExp(
      `<textarea\\b[^>]*\\bid=["']${escaped}["'][^>]*>([\\s\\S]*?)<\\/textarea>`,
      'i',
    ),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match?.[1] !== undefined) return decodeHtmlEntities(match[1]);
  }
  return null;
}

function readAttribute(attrs: string, name: string): string | null {
  const match = new RegExp(`\\b${escapeRegExp(name)}=["']([^"']*)["']`, 'i').exec(attrs);
  return match?.[1] === undefined ? null : decodeHtmlEntities(match[1]);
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

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
