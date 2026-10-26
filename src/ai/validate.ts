import { TODO_PRIORITIES, type TodoPriority } from '../domain.ts';
import { parseIso, toIsoWithOffset } from '../time.ts';
import type { IncomingMessage } from '../onebot/normalize.ts';

/**
 * AI 抽取结果的校验与规整。
 *
 * 这一层是「脏数据不进库」的唯一闸门：模型返回什么形状都不可信，
 * 校验失败一律返回原因而不抛异常，让调用方决定重试还是降级。
 */

export interface ExtractedTodo {
  title: string;
  detail: string | null;
  /** 带偏移的 ISO8601；模型给不出可解析时间时为 null */
  dueAt: string | null;
  priority: TodoPriority | null;
  confidence: number | null;
  /** 该待办来自批次里的第几条消息（0 基），越界则置 null */
  sourceMessageIndex: number | null;
  /** 时间给了但解析失败，需要人工复核 */
  needsReview: boolean;
}

export type ValidationResult =
  | { ok: true; todos: ExtractedTodo[] }
  | { ok: false; reason: string };

const MAX_TITLE_LENGTH = 100;

/** 时间字段解析失败时置空并标记复核，但标题等致命问题会让整条无效。 */
function parseDueAt(raw: unknown, timeZone: string): { dueAt: string | null; bad: boolean } {
  if (raw === null || raw === undefined) return { dueAt: null, bad: false };
  if (typeof raw !== 'string') return { dueAt: null, bad: true };
  if (raw.trim() === '') return { dueAt: null, bad: false };
  const parsed = parseIso(raw, timeZone);
  if (parsed === null) return { dueAt: null, bad: true };
  return { dueAt: toIsoWithOffset(parsed, timeZone), bad: false };
}

function parsePriority(raw: unknown): TodoPriority | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return (TODO_PRIORITIES as readonly string[]).includes(value) ? (value as TodoPriority) : null;
}

function parseConfidence(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw < 0) return null;
  return raw > 1 ? 1 : raw;
}

function parseDetail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

/** 从模型输出里剥出 JSON 数组。容忍 ```json 围栏与前后多余文字。 */
export function extractJsonArray(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') throw new Error('模型返回内容为空');

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced !== null && fenced[1] !== undefined ? fenced[1].trim() : trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    // 模型偶尔会在数组前后加解释文字，退一步只取最外层方括号内容。
    const start = candidate.indexOf('[');
    const end = candidate.lastIndexOf(']');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        // 落到下面的统一报错
      }
    }
    throw new Error('模型返回的不是合法 JSON');
  }
}

/**
 * 校验并规整一批抽取结果。
 * 单条致命问题（缺标题、类型错、非对象）让整批失败 —— 因为无法判断模型是否理解了任务；
 * 非致命问题（时间不可解析、下标越界）降级处理并标记 needsReview。
 */
export function validateExtractedTodos(
  payload: unknown,
  options: { timeZone: string; messageCount: number },
): ValidationResult {
  if (!Array.isArray(payload)) {
    return { ok: false, reason: '抽取结果不是数组' };
  }
  if (payload.length === 0) {
    return { ok: true, todos: [] };
  }

  const todos: ExtractedTodo[] = [];

  for (let index = 0; index < payload.length; index += 1) {
    const item: unknown = payload[index];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return { ok: false, reason: `第 ${index + 1} 项不是对象` };
    }

    const record = item as Record<string, unknown>;

    // is_for_owner 为 false 的条目是模型明确判定「与号主无关」，直接丢弃（不是错误）。
    if (record.is_for_owner === false) continue;

    const titleRaw = record.title;
    if (typeof titleRaw !== 'string') {
      return { ok: false, reason: `第 ${index + 1} 项缺少字符串 title` };
    }
    const title = titleRaw.trim();
    if (title === '') {
      return { ok: false, reason: `第 ${index + 1} 项 title 为空` };
    }
    if (title.length > MAX_TITLE_LENGTH) {
      return { ok: false, reason: `第 ${index + 1} 项 title 超过 ${MAX_TITLE_LENGTH} 字` };
    }

    const { dueAt, bad: badDue } = parseDueAt(record.due_at, options.timeZone);

    let sourceMessageIndex: number | null = null;
    let badIndex = false;
    if (record.source_message_index !== undefined && record.source_message_index !== null) {
      const raw = record.source_message_index;
      if (typeof raw !== 'number' || !Number.isInteger(raw)) {
        badIndex = true;
      } else if (raw < 0 || raw >= options.messageCount) {
        badIndex = true;
      } else {
        sourceMessageIndex = raw;
      }
    }

    todos.push({
      title,
      detail: parseDetail(record.detail),
      dueAt,
      priority: parsePriority(record.priority),
      confidence: parseConfidence(record.confidence),
      sourceMessageIndex,
      needsReview: badDue || badIndex,
    });
  }

  return { ok: true, todos };
}

/** 把批次渲染成给模型看的消息清单，下标与 source_message_index 对齐。 */
export function renderBatchMessages(messages: IncomingMessage[], timeZone: string): string {
  return messages
    .map((message, index) => {
      const when = toIsoWithOffset(new Date(message.sentAt), timeZone);
      return `[${index}] ${when} ${message.senderName}: ${message.text}`;
    })
    .join('\n');
}
