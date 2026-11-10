import { multipleChoiceLetters } from './answer-format.ts';
import type {
  AnswerDraft,
  AssignmentQuestion,
  QuestionOption,
} from './types.ts';

/**
 * 把模型返回的答案草稿校验并规整成领域对象。
 *
 * 答案允许部分成功：一道题格式不对不应该把整份作业的其他答案全扔掉。
 * 格式错误会进入警告；如果一条有效答案都没有，则抛 AnswerValidationError，
 * 让服务层带着 feedback 重试一次。
 */

export interface ValidateAnswersResult {
  drafts: AnswerDraft[];
  warnings: string[];
}

export class AnswerValidationError extends Error {
  readonly feedback: string;

  constructor(feedback: string) {
    super(`AI 答案格式不合法：${feedback}`);
    this.name = 'AnswerValidationError';
    this.feedback = feedback;
  }
}

const MAX_ANSWER_LENGTH = 2000;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function validateAnswerDrafts(
  raw: unknown,
  questions: AssignmentQuestion[],
  model: string,
): ValidateAnswersResult {
  if (!Array.isArray(raw)) {
    throw new AnswerValidationError('返回不是 JSON 数组');
  }

  const byId = new Map(questions.map((question) => [question.externalId, question]));
  const drafts: AnswerDraft[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const used = new Set<string>();

  for (const [index, item] of raw.entries()) {
    if (!isRecord(item)) {
      errors.push(`第 ${String(index + 1)} 项不是对象`);
      continue;
    }

    const questionId = stringOf(item.question_id ?? item.questionId ?? item.id);
    if (questionId === null) {
      errors.push(`第 ${String(index + 1)} 项缺少 question_id`);
      continue;
    }
    const question = byId.get(questionId);
    if (question === undefined) {
      warnings.push(`AI 返回了未知题目 id：${questionId}，已忽略`);
      continue;
    }
    if (used.has(questionId)) {
      warnings.push(`题目 ${questionId} 有重复答案，保留第一条`);
      continue;
    }

    const normalized = normalizeAnswer(item.answer, question);
    if (normalized.error !== null) {
      errors.push(`题目 ${questionId}：${normalized.error}`);
      continue;
    }

    used.add(questionId);
    if (
      (question.type === 'single_choice' || question.type === 'multiple_choice') &&
      question.options.length === 0
    ) {
      warnings.push(`题目 ${questionId} 未解析到选项，答案字母无法核对`);
    }
    const confidence = normalizeConfidence(item.confidence);
    if (confidence === null) {
      warnings.push(`题目 ${questionId} 缺少合法 confidence，按 0.5 处理`);
    }
    drafts.push({
      questionExternalId: questionId,
      answer: normalized.answer,
      explanation: normalizeExplanation(item.explanation),
      confidence: confidence ?? 0.5,
      model,
    });
  }

  for (const question of questions) {
    if (!used.has(question.externalId)) {
      warnings.push(`第 ${String(question.index)} 题没有 AI 答案`);
    }
  }

  if (drafts.length === 0) {
    throw new AnswerValidationError(errors.length > 0 ? errors.join('；') : '没有任何有效答案');
  }
  if (errors.length > 0) {
    warnings.push(`部分答案格式不合法：${errors.join('；')}`);
  }

  return { drafts, warnings };
}

function normalizeAnswer(
  raw: unknown,
  question: AssignmentQuestion,
): { answer: string; error: null } | { answer: ''; error: string } {
  const text = rawText(raw);
  if (text === '') return { answer: '', error: '答案为空' };

  if (question.type === 'single_choice') {
    return normalizeSingleChoice(text, question.options);
  }
  if (question.type === 'multiple_choice') {
    return normalizeMultipleChoice(text, question.options);
  }
  if (question.type === 'true_false') {
    const normalized = normalizeTrueFalse(text);
    return normalized === null
      ? { answer: '', error: '判断题答案应为「对」或「错」' }
      : { answer: normalized, error: null };
  }

  return { answer: text, error: null };
}

function normalizeSingleChoice(
  raw: string,
  options: QuestionOption[],
): { answer: string; error: null } | { answer: ''; error: string } {
  // 模型写「D 不对，选 A」时，明确的「选 A」比开头的 D 更可信。
  const explicit = /选\s*([A-Z])/.exec(raw.toUpperCase());
  const letters =
    explicit !== null && explicit[1] !== undefined ? [explicit[1]] : firstChoiceGroup(raw);
  const answer = letters[0];
  if (answer === undefined || letters.length !== 1) {
    return { answer: '', error: '单选题答案应为单个选项字母' };
  }
  if (options.length > 0 && !options.some((option) => option.label === answer)) {
    return { answer: '', error: `选项 ${answer} 不存在` };
  }
  return { answer, error: null };
}

function normalizeMultipleChoice(
  raw: string,
  options: QuestionOption[],
): { answer: string; error: null } | { answer: ''; error: string } {
  const letters = multipleChoiceLetters(raw);
  if (letters.length === 0) {
    return { answer: '', error: '多选题答案应包含至少一个选项字母' };
  }
  if (options.length > 0) {
    const missing = letters.find((letter) => !options.some((option) => option.label === letter));
    if (missing !== undefined) return { answer: '', error: `选项 ${missing} 不存在` };
  }
  return { answer: letters.join(','), error: null };
}

/**
 * 只取答案开头那一段连续的选项字母。
 *
 * 不能全文抓 [A-Z]：模型返回「A、C（D 不对）」时，全文抓取会把 D 也当成
 * 用户选的答案。`single` 为 true 时只取第一个字母。
 */
function firstChoiceGroup(raw: string): string[] {
  const text = raw.toUpperCase();
  const match = /(?:^|[：:选])\s*([A-Z](?:\s*[,，、;；/]?\s*[A-Z])*)/.exec(text);
  if (match === null) return [];
  return match[1]?.match(/[A-Z]/g) ?? [];
}

function normalizeTrueFalse(raw: string): string | null {
  const text = raw.trim().toLowerCase();
  if (/^(对|正确|是|true|t|√)$/.test(text)) return '对';
  if (/^(错|错误|否|false|f|×|x)$/.test(text)) return '错';
  return null;
}

function normalizeConfidence(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.min(1, Math.max(0, raw));
}

function normalizeExplanation(raw: unknown): string | null {
  const text = rawText(raw);
  return text === '' ? null : text.slice(0, MAX_ANSWER_LENGTH);
}

function rawText(raw: unknown): string {
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (typeof raw === 'number' && Number.isFinite(raw)) {
    text = String(raw);
  } else if (typeof raw === 'boolean') {
    text = String(raw);
  } else if (Array.isArray(raw)) {
    text = raw
      .filter(
        (item): item is string | number | boolean =>
          typeof item === 'string' ||
          (typeof item === 'number' && Number.isFinite(item)) ||
          typeof item === 'boolean',
      )
      .map(String)
      .join(',');
  }
  return text.replace(CONTROL_CHARS, ' ').trim().slice(0, MAX_ANSWER_LENGTH);
}

function stringOf(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const value = raw.trim();
    return value === '' ? null : value;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
