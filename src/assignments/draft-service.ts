import type { Todo } from '../domain.ts';
import type {
  ChaoxingDraftAnswer,
  ChaoxingDraftClient,
  ChaoxingDraftResult,
  DraftSaveIssue,
} from '../sources/chaoxing/homework-draft.ts';
import { buildQuestionTarget } from './service.ts';

/**
 * 「人工确认后保存到学习通草稿」的编排层。
 *
 * 不正式提交：只把答案交给 ChaoxingDraftClient，由它构造 tempSave=true 表单。
 * API 层还要求 confirm=true；服务层只负责校验答案形状与调用客户端。
 */

export interface DraftSubmissionAnswer {
  questionId: string;
  index: number | null;
  answer: string;
}

export type DraftSubmissionErrorCode =
  | 'not_chaoxing'
  | 'missing_target'
  | 'no_answers'
  | 'invalid_answers'
  | 'busy'
  | 'upstream';

export type DraftSubmissionResult =
  | {
      ok: true;
      saved: number;
      failed: DraftSaveIssue[];
      rejected: DraftSaveIssue[];
      warnings: string[];
      message: string;
    }
  | { ok: false; code: DraftSubmissionErrorCode; message: string };

export interface DraftSubmissionService {
  save(todo: Todo, answers: DraftSubmissionAnswer[]): Promise<DraftSubmissionResult>;
}

export interface DraftSubmissionServiceOptions {
  draftClient: ChaoxingDraftClient;
}

const MAX_ANSWER_LENGTH = 2000;
const MAX_QUESTION_ID_LENGTH = 200;
const MAX_ANSWERS = 100;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function createDraftSubmissionService(
  options: DraftSubmissionServiceOptions,
): DraftSubmissionService {
  const inFlight = new Set<number>();

  return {
    async save(todo, answers): Promise<DraftSubmissionResult> {
      if (todo.sourceKind !== 'chaoxing') {
        return { ok: false, code: 'not_chaoxing', message: '只有学习通作业支持保存草稿' };
      }

      const target = buildQuestionTarget(todo);
      if (target === null || todo.sourceUrl === null) {
        return {
          ok: false,
          code: 'missing_target',
          message: '这条作业缺少 workId / courseId / 作业链接，无法保存草稿',
        };
      }

      const cleaned = normalizeAnswers(answers);
      if (!cleaned.ok) {
        return { ok: false, code: cleaned.code, message: cleaned.message };
      }

      if (inFlight.has(todo.id)) {
        return { ok: false, code: 'busy', message: '正在保存草稿，请稍候再试' };
      }
      inFlight.add(todo.id);
      try {
        const result = await options.draftClient.save(
          {
            workId: target.workId,
            courseId: target.courseId,
            classId: target.classId,
            entryUrl: todo.sourceUrl,
          },
          cleaned.answers,
        );
        if (!result.ok) {
          return { ok: false, code: 'upstream', message: result.error.message };
        }
        return {
          ok: true,
          saved: result.saved,
          failed: result.failed,
          rejected: result.rejected,
          warnings: result.warnings,
          message: draftMessage(result),
        };
      } finally {
        inFlight.delete(todo.id);
      }
    },
  };
}

type NormalizedAnswers =
  | { ok: true; answers: ChaoxingDraftAnswer[] }
  | { ok: false; code: 'no_answers' | 'invalid_answers'; message: string };

function normalizeAnswers(answers: DraftSubmissionAnswer[]): NormalizedAnswers {
  if (answers.length === 0) return { ok: false, code: 'no_answers', message: '没有可保存的答案' };
  if (answers.length > MAX_ANSWERS) {
    return {
      ok: false,
      code: 'invalid_answers',
      message: `一次最多保存 ${String(MAX_ANSWERS)} 道题`,
    };
  }

  const cleaned: ChaoxingDraftAnswer[] = [];
  for (const answer of answers) {
    const questionId = answer.questionId.trim();
    const value = answer.answer.trim();
    if (questionId === '') {
      return { ok: false, code: 'invalid_answers', message: '题目 ID 不能为空' };
    }
    if (questionId.length > MAX_QUESTION_ID_LENGTH) {
      return {
        ok: false,
        code: 'invalid_answers',
        message: `题目 ID 超过 ${String(MAX_QUESTION_ID_LENGTH)} 字`,
      };
    }
    if (CONTROL_CHARS.test(questionId)) {
      return { ok: false, code: 'invalid_answers', message: '题目 ID 包含控制字符' };
    }
    if (value === '') {
      return { ok: false, code: 'invalid_answers', message: `题目 ${questionId} 的答案为空` };
    }
    if (value.length > MAX_ANSWER_LENGTH) {
      return {
        ok: false,
        code: 'invalid_answers',
        message: `题目 ${questionId} 的答案超过 ${String(MAX_ANSWER_LENGTH)} 字`,
      };
    }
    if (CONTROL_CHARS.test(value)) {
      return {
        ok: false,
        code: 'invalid_answers',
        message: `题目 ${questionId} 的答案包含控制字符`,
      };
    }
    if (answer.index !== null && (!Number.isInteger(answer.index) || answer.index <= 0)) {
      return {
        ok: false,
        code: 'invalid_answers',
        message: `题目 ${questionId} 的题号非法`,
      };
    }
    cleaned.push({ questionId, index: answer.index, answer: value });
  }
  return { ok: true, answers: cleaned };
}

function draftMessage(result: Extract<ChaoxingDraftResult, { ok: true }>): string {
  const parts = [`已保存 ${String(result.saved)} 道题到学习通草稿`];
  if (result.rejected.length > 0) parts.push(`${String(result.rejected.length)} 道被拒绝`);
  if (result.failed.length > 0) parts.push(`${String(result.failed.length)} 道保存失败`);
  return parts.join('；');
}
