import {
  FALSE_OPTION_VALUES,
  multipleChoiceLetters,
  singleChoiceLetter,
  splitBlankAnswer,
  TRUE_OPTION_VALUES,
  trueFalsePolarity,
} from '../../assignments/answer-format.ts';
import {
  extractDesktopOptions,
  type DesktopOption,
} from './desktop-options.ts';
import { decodeHtmlEntities, readAttribute } from './html.ts';
import {
  extractBlocksByClass,
  findClosingTag,
  innermostBlocks,
  type HtmlBlock,
} from './html-blocks.ts';

/**
 * 电脑端作答页（`/mooc-ans/mooc2/work/dowork`）的正式提交表单。
 *
 * 只处理电脑端 dowork 页；手机端草稿保存仍由 homework-page.ts 负责。
 * 正式提交与草稿保存是两条独立路径：
 * - 草稿：`doNormalHomeWorkSubmit?tempSave=true`
 * - 正式提交：`addStudentWorkNewWeb` + `pyFlag=3`
 *
 * 这一层是纯函数：解析 HTML、把答案写进表单字段，不发请求。
 * `pyFlag=3` 由本模块强制设置，调用方不能传入。
 */

export const DESKTOP_SUBMIT_FORM_ID = 'submitForm';
export const DESKTOP_SUBMIT_PY_FLAG = '3';

export type DesktopSubmitOption = DesktopOption;

export interface DesktopSubmitQuestion {
  /** 与 AI 题目的 externalId 一致，通常是 `question<数字>` */
  questionId: string;
  /** 表单字段名里的数字 ID */
  rawId: string;
  /** 1-based */
  index: number;
  /** answertype<qid> 的数值；缺失为 null */
  type: number | null;
  typeName: string | null;
  /** answer<qid> 的 input/textarea name；选择题是隐藏 input，简答题是 textarea */
  answerField: string | null;
  options: DesktopSubmitOption[];
  /** 填空题每个空对应的输入框 name */
  blanks: string[];
  /** tiankongsize<qid> 声明的空数；缺失为 null */
  blankCount: number | null;
  /** 页面使用 answercheck<qid> 复选框时，当前提交路径不支持 */
  usesAnswerCheck: boolean;
}

export interface DesktopSubmitPage {
  action: string;
  fields: Record<string, string>;
  questions: DesktopSubmitQuestion[];
}

export interface DesktopSubmitAnswer {
  questionId: string;
  index: number | null;
  answer: string;
}

export interface SubmitMappingIssue {
  questionId: string;
  index: number;
  message: string;
}

export type BuildDesktopSubmitResult =
  | {
      ok: true;
      fields: Record<string, string>;
      submitted: number;
      warnings: string[];
    }
  | {
      ok: false;
      message: string;
      issues: SubmitMappingIssue[];
    };

interface FormParts {
  opening: string;
  inner: string;
}

export function parseDesktopSubmitPage(html: string): DesktopSubmitPage | null {
  const form = extractSubmitForm(html);
  if (form === null) return null;
  const action = readAttribute(form.opening, 'action');
  if (action === null) return null;

  const fields = parseNamedFields(form.inner);
  // answercheck 可能写在题目块外，且属性里可能有空格；整表单扫一遍，
  // 只要这个 qid 出现该字段就按不支持处理。
  const answerCheckIds = new Set<string>();
  for (const match of form.inner.matchAll(
    /\bname\s*=\s*["']answercheck([^"']*)["']/gi,
  )) {
    if (match[1] !== undefined) answerCheckIds.add(match[1]);
  }
  const blocks = innermostBlocks(extractBlocksByClass(html, 'questionLi'));
  const questions: DesktopSubmitQuestion[] = [];
  const seenIds = new Set<string>();
  const seenRawIds = new Set<string>();
  for (const [zeroBased, block] of blocks.entries()) {
    const question = parseQuestion(block, zeroBased + 1, fields);
    if (question === null) return null;
    if (answerCheckIds.has(question.rawId)) question.usesAnswerCheck = true;
    // 字段名由 rawId 决定；两道题共用一个 rawId 时无法安全区分，直接拒绝。
    if (seenRawIds.has(question.rawId)) return null;
    seenRawIds.add(question.rawId);

    // 与 question-parse.ts 的重复 ID 处理保持一致：同一题面多次出现时
    // 依次加 -2/-3，让 AI 草稿的 externalId 仍能对上。
    let externalId = question.questionId;
    let suffix = 2;
    while (seenIds.has(externalId)) {
      externalId = `${question.questionId}-${String(suffix)}`;
      suffix += 1;
    }
    question.questionId = externalId;
    seenIds.add(externalId);
    questions.push(question);
  }
  if (questions.length === 0) return null;

  return { action, fields, questions };
}

/**
 * 把答案写进电脑端提交表单。
 *
 * 正式提交会一次提交整份作业，所以这里要求每道题都有答案；任何一题
 * 找不到答案或题型不支持，都返回失败而不是提交一份部分为空的作业。
 * 已有答案字段会先全部清空，避免把页面上旧的占位答案带进去。
 */
export function buildDesktopSubmitForm(
  page: DesktopSubmitPage,
  answers: DesktopSubmitAnswer[],
): BuildDesktopSubmitResult {
  const byId = new Map(page.questions.map((question) => [question.questionId, question]));
  const used = new Set<string>();
  const mapped = new Map<string, Record<string, string>>();
  const issues: SubmitMappingIssue[] = [];
  const warnings: string[] = [];

  for (const question of page.questions) {
    if (question.usesAnswerCheck) {
      issues.push({
        questionId: question.questionId,
        index: question.index,
        message: '该题使用 answercheck 表单，暂不支持正式提交',
      });
    }
  }

  for (const draft of answers) {
    // 正式提交不可撤回：只接受题目 ID 精确匹配。按题号兜底在 AI 题目与
    // 提交页来自不同渲染时可能把答案写到错误的题上，这里宁可拒绝。
    const question = byId.get(draft.questionId);
    if (question === undefined) {
      issues.push({
        questionId: draft.questionId,
        index: draft.index ?? 0,
        message: '答题页中没有找到该题目 ID，请重新生成答案后再提交',
      });
      continue;
    }
    if (used.has(question.questionId)) {
      warnings.push(`题目 ${question.questionId} 有多条答案，保留第一条`);
      continue;
    }
    used.add(question.questionId);

    const result = mapAnswer(question, draft.answer);
    if ('error' in result) {
      issues.push({
        questionId: question.questionId,
        index: question.index,
        message: result.error,
      });
      continue;
    }
    mapped.set(question.questionId, result.fields);
  }

  for (const question of page.questions) {
    if (!used.has(question.questionId)) {
      issues.push({
        questionId: question.questionId,
        index: question.index,
        message: '未作答，正式提交已取消',
      });
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      message: `有 ${String(issues.length)} 道题没有可提交的答案，已取消正式提交`,
      issues,
    };
  }

  const fields = { ...page.fields };
  for (const question of page.questions) clearAnswerFields(fields, question);
  for (const values of mapped.values()) {
    for (const [name, value] of Object.entries(values)) fields[name] = value;
  }

  // 正式提交标记由服务端强制写入，绝不接受调用方传入。
  fields.pyFlag = DESKTOP_SUBMIT_PY_FLAG;
  fields.answerwqbid = page.questions.map((question) => `${question.rawId},`).join('');
  delete fields.tempSave;

  return {
    ok: true,
    fields,
    submitted: page.questions.length,
    warnings,
  };
}

function mapAnswer(
  question: DesktopSubmitQuestion,
  raw: string,
): { fields: Record<string, string> } | { error: string } {
  const answer = raw.trim();
  if (answer === '') return { error: '答案为空' };
  const type = question.type;
  const typeLabel = question.typeName ?? (type === null ? '未知题型' : `题型 ${String(type)}`);

  if (type === 3) {
    const value = trueFalseValue(question, answer);
    if (value === null) return { error: '判断题答案应为「对」或「错」' };
    if (question.answerField === null) return { error: '题目缺少 answer 提交字段' };
    return { fields: { [question.answerField]: value } };
  }

  if (question.options.length > 0 && type === null) {
    return { error: '未识别题型，拒绝按选项直接提交' };
  }

  if (question.options.length > 0 && (type === 0 || type === 1 || type === 21)) {
    const allLetters = multipleChoiceLetters(answer);
    const letters =
      type === 0 ? singleChoiceLetters(answer) : allLetters;
    if (letters.length === 0) {
      return { error: type === 0 ? '单选题答案应为单个选项字母' : '答案应包含选项字母' };
    }
    if (type === 0 && allLetters.length > 1) {
      return { error: '单选题答案只能有一个选项字母' };
    }
    const values: string[] = [];
    for (const letter of letters) {
      const option = question.options.find((item) => item.label === letter);
      if (option === undefined) return { error: `选项 ${letter} 不存在` };
      values.push(option.value === '' ? option.label : option.value);
    }
    if (question.answerField === null) return { error: '题目缺少 answer 提交字段' };
    return { fields: { [question.answerField]: values.join('') } };
  }

  if (type === 2) {
    if (question.blanks.length === 0) return { error: '填空题没有找到作答输入框' };
    if (question.blankCount !== null && question.blankCount !== question.blanks.length) {
      return {
        error: `填空题声明了 ${String(question.blankCount)} 个空，页面只找到 ${String(question.blanks.length)} 个输入框`,
      };
    }
    const parts =
      question.blanks.length === 1 ? [answer] : splitBlankAnswer(answer);
    if (parts.length !== question.blanks.length) {
      return {
        error: `题目有 ${String(question.blanks.length)} 个空，答案分成了 ${String(parts.length)} 段`,
      };
    }
    const fields: Record<string, string> = {};
    for (let i = 0; i < question.blanks.length; i += 1) {
      const field = question.blanks[i];
      const value = parts[i];
      if (field === undefined || value === undefined) continue;
      fields[field] = value;
    }
    return { fields };
  }

  if (type === 4 || type === 5 || type === 6 || type === 7 || type === 8 || type === 18) {
    if (question.answerField === null) return { error: '题目缺少简答提交字段' };
    return { fields: { [question.answerField]: answer } };
  }

  return { error: `题型「${typeLabel}」暂不支持正式提交` };
}

function singleChoiceLetters(answer: string): string[] {
  const letter = singleChoiceLetter(answer);
  return letter === null ? [] : [letter];
}

function trueFalseValue(question: DesktopSubmitQuestion, answer: string): string | null {
  const label = singleChoiceLetter(answer);
  if (label !== null) {
    const option = question.options.find((item) => item.label === label);
    if (option !== undefined) return option.value === '' ? option.label : option.value;
  }

  const polarity = trueFalsePolarity(answer);
  if (polarity === null) return null;
  const wanted = polarity === 'positive' ? TRUE_OPTION_VALUES : FALSE_OPTION_VALUES;
  const matched = question.options.find(
    (option) =>
      wanted.has(option.value.trim().toLowerCase()) ||
      wanted.has(option.text.trim().toLowerCase()),
  );
  if (matched !== undefined) return matched.value === '' ? matched.label : matched.value;

  // 选项值/文案都对不上时不能按位置猜「对/错」：页面完全可能把「错」放在
  // 第一个选项。正式提交宁可拒绝，也不写一个可能是相反的答案。
  return null;
}

function extractSubmitForm(html: string): FormParts | null {
  const open = new RegExp(
    `<form\\b[^>]*\\bid=["']${DESKTOP_SUBMIT_FORM_ID}["'][^>]*>`,
    'i',
  ).exec(html);
  if (open === null) return null;
  const contentStart = open.index + open[0].length;
  const closing = findClosingTag(html, 'form', contentStart);
  if (closing === null) return null;
  return { opening: open[0], inner: html.slice(contentStart, closing.start) };
}

function parseNamedFields(formInner: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const match of formInner.matchAll(/<input\b[^>]*>/gi)) {
    const tag = match[0];
    const name = readAttribute(tag, 'name');
    if (name === null) continue;
    const type = (readAttribute(tag, 'type') ?? 'text').toLowerCase();
    if ((type === 'radio' || type === 'checkbox') && !/\bchecked\b/i.test(tag)) continue;
    const value = readAttribute(tag, 'value') ?? '';
    if (name in fields && (type === 'checkbox' || name.startsWith('answers'))) {
      fields[name] = `${fields[name]},${value}`;
    } else {
      fields[name] = value;
    }
  }
  for (const match of formInner.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
    const name = readAttribute(match[1] ?? '', 'name');
    if (name === null) continue;
    fields[name] = cleanTextarea(match[2] ?? '');
  }
  return fields;
}

function cleanTextarea(value: string): string {
  // textarea 的内容是用户答案原文，只解实体，不压空白。
  return decodeHtmlEntities(value);
}

function parseQuestion(
  block: HtmlBlock,
  index: number,
  fields: Record<string, string>,
): DesktopSubmitQuestion | null {
  const id = readAttribute(block.opening, 'id');
  const data = readAttribute(block.opening, 'data');
  const rawId = data ?? (id?.startsWith('question') ? id.slice('question'.length) : null);
  if (rawId === null || rawId === '') return null;

  const questionId =
    readAttribute(block.opening, 'data-question-id') ??
    readAttribute(block.opening, 'data-qid') ??
    id ??
    rawId;
  const typeName = readAttribute(block.opening, 'typeName');
  const type = parseType(fields[`answertype${rawId}`] ?? null) ?? typeFromName(typeName);
  const blankCount = parseType(fields[`tiankongsize${rawId}`] ?? null);

  return {
    questionId,
    rawId,
    index,
    type,
    typeName,
    answerField: findAnswerField(block.inner, rawId),
    options: extractDesktopOptions(block.inner),
    blanks: extractBlanks(block.inner, rawId),
    blankCount,
    usesAnswerCheck: new RegExp(
      `\\bname=["']answercheck${escapeRegExp(rawId)}["']`,
      'i',
    ).test(block.inner),
  };
}

function parseType(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** answertype 缺失时从 typeName 推断；题型文案比字段名稳定。 */
function typeFromName(name: string | null): number | null {
  if (name === null) return null;
  if (/单项选|单选/.test(name)) return 0;
  if (/多项选|多选/.test(name)) return 1;
  if (/判断/.test(name)) return 3;
  if (/填空/.test(name)) return 2;
  if (/简答|计算|论述|分析|问答/.test(name)) return 4;
  return null;
}

function findAnswerField(inner: string, rawId: string): string | null {
  const pattern = new RegExp(
    `<(?:input|textarea)\\b[^>]*\\bname=["']answer${escapeRegExp(rawId)}["'][^>]*>`,
    'i',
  );
  const match = pattern.exec(inner);
  return match === null ? null : readAttribute(match[0], 'name');
}

function extractBlanks(inner: string, rawId: string): string[] {
  const pattern = new RegExp(
    `<(?:textarea|input)\\b[^>]*\\bname=["'](answerEditor${escapeRegExp(rawId)}\\d+)["'][^>]*>`,
    'gi',
  );
  const blanks: Array<{ name: string; slot: number }> = [];
  for (const match of inner.matchAll(pattern)) {
    const name = match[1];
    if (name === undefined) continue;
    const slot = Number.parseInt(name.slice(`answerEditor${rawId}`.length), 10);
    if (!Number.isFinite(slot)) continue;
    blanks.push({ name, slot });
  }
  return blanks.sort((a, b) => a.slot - b.slot).map((blank) => blank.name);
}

function clearAnswerFields(
  fields: Record<string, string>,
  question: DesktopSubmitQuestion,
): void {
  // 只清空这道题自己的字段。不能用 `answer${rawId}` 前缀匹配：题号之间可能
  // 互为前缀（如 21536806 与 215368060），前缀匹配会清掉另一道题的答案。
  const names = new Set<string>([`answer${question.rawId}`, `answers${question.rawId}`]);
  if (question.answerField !== null) names.add(question.answerField);
  for (const blank of question.blanks) names.add(blank);
  for (const name of names) {
    if (name in fields) fields[name] = '';
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
