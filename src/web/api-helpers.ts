import {
  ASSIGNMENT_PRIORITIES,
  ASSIGNMENT_STATUSES,
  type AssignmentPriority,
  type AssignmentStatus,
} from '../domain.ts';
import type { SubmissionAnswer } from '../assignments/submission-answers.ts';
import { parseIso, toIsoWithOffset } from '../time.ts';
import type { ApiRequest, ApiResponse, ParsedSubmissionAnswers } from './api-types.ts';

export const MAX_LIMIT = 500;

export function json(status: number, body: unknown): ApiResponse {
  return { status, json: body };
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** 有副作用的接口要求 JSON：跨站表单发不出这个 Content-Type。 */
export function isJsonRequest(request: ApiRequest): boolean {
  return (request.contentType ?? '').toLowerCase().startsWith('application/json');
}

export function unsupportedMediaType(): ApiResponse {
  return json(415, {
    error: 'unsupported_media_type',
    message: '该接口只接受 application/json 请求',
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseStatus(raw: unknown): AssignmentStatus | null {
  if (typeof raw !== 'string') return null;
  return (ASSIGNMENT_STATUSES as readonly string[]).includes(raw)
    ? (raw as AssignmentStatus)
    : null;
}

export function parsePriority(raw: unknown): AssignmentPriority | null {
  if (typeof raw !== 'string') return null;
  return (ASSIGNMENT_PRIORITIES as readonly string[]).includes(raw)
    ? (raw as AssignmentPriority)
    : null;
}

/**
 * 解析截止时间。无偏移的输入按配置时区解释，统一存成带偏移字符串。
 */
export function parseDueInput(raw: unknown, timeZone: string): string | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  const text = asString(raw);
  if (text === null) return 'invalid';
  if (text.trim() === '') return null;
  const parsed = parseIso(text, timeZone);
  if (parsed === null) return 'invalid';
  return toIsoWithOffset(parsed, timeZone);
}

export function parseAnswersBody(request: ApiRequest): ParsedSubmissionAnswers {
  if (!isRecord(request.body)) {
    return { ok: false, response: json(400, { error: 'invalid_body' }) };
  }

  const rawAnswers = request.body.answers;
  if (!Array.isArray(rawAnswers) || rawAnswers.length === 0) {
    return {
      ok: false,
      response: json(400, { error: 'answers_required', message: 'answers 不能为空' }),
    };
  }

  const answers: SubmissionAnswer[] = [];
  for (const raw of rawAnswers) {
    if (!isRecord(raw)) {
      return { ok: false, response: json(400, { error: 'invalid_answer' }) };
    }
    const questionId = asString(raw.questionId)?.trim() ?? '';
    const answer = asString(raw.answer);
    if (questionId === '' || answer === null) {
      return {
        ok: false,
        response: json(400, {
          error: 'invalid_answer',
          message: '每项需要 questionId 与 answer',
        }),
      };
    }
    const rawIndex = raw.index;
    if (rawIndex !== undefined && rawIndex !== null && typeof rawIndex !== 'number') {
      return {
        ok: false,
        response: json(400, {
          error: 'invalid_answer',
          message: 'index 必须是数字或 null',
        }),
      };
    }
    answers.push({
      questionId,
      index: typeof rawIndex === 'number' ? rawIndex : null,
      answer,
    });
  }
  return { ok: true, answers };
}

