import type { Todo } from '../domain.ts';
import type { ChaoxingDesktopQuestionClient } from '../sources/chaoxing/desktop-question-client.ts';
import type {
  ChaoxingQuestionClient,
  ChaoxingQuestionTarget,
} from '../sources/chaoxing/question-client.ts';
import { parseQuestionPage } from '../sources/chaoxing/question-parse.ts';
import type { ChaoxingError } from '../sources/chaoxing/types.ts';
import type { AnswerSolver } from './solver.ts';
import type {
  AnswerAssignmentResult,
  AssignmentQuestion,
  AssignmentQuestionsResult,
} from './types.ts';
import {
  AnswerValidationError,
  validateAnswerDrafts,
  type ValidateAnswersResult,
} from './validate.ts';

/**
 * 「作业 → 抓题 → AI 草稿」的编排层。
 *
 * 它只依赖两个接缝：题目客户端（学习通）与答案生成器（AI）。HTTP、HTML 解析、
 * AI 传输分别在各自模块里；这一层负责：
 * - 从 Todo 里还原 workId/courseId/classId
 * - 题目抓取失败/解析失败时返回结构化错误
 * - AI 未配置时仍返回题目，方便人工作答
 * - AI 返回格式错误时带 feedback 重试一次，之后保留题目并给出错误
 *
 * 永远不提交作业，也不把答案写回学习通。
 */

export interface AssignmentAnswerService {
  answer(todo: Todo): Promise<AnswerAssignmentResult>;
  /**
   * 模式 B：只抓题、不调用服务端 AI。外部 agent 拿到题目后自己作答，
   * 再通过 `/draft` 或 `/submit` 把答案交回来。
   */
  questions(todo: Todo): Promise<AssignmentQuestionsResult>;
}

export interface AssignmentAnswerServiceOptions {
  questionClient: ChaoxingQuestionClient;
  /**
   * taskrefId 作业的电脑端题目源。`selectWorkQuestion` 不认 taskrefId；
   * 传 null 时这类作业返回 missing_target。
   */
  desktopQuestionClient?: ChaoxingDesktopQuestionClient | null;
  solver: AnswerSolver | null;
  baseUrl: string;
  /** 最终 AI 失败时通知状态栏；题目抓取失败由调用方根据返回值处理 */
  onAiError?: (message: string) => void;
}

export function createAssignmentAnswerService(
  options: AssignmentAnswerServiceOptions,
): AssignmentAnswerService {
  const inFlight = new Set<number>();

  /**
   * 只抓题、解析；不调用 AI。`answer` 和 `questions` 共用这一段，
   * 避免外部 agent 取题时被迫消耗服务端 AI 额度。
   */
  async function fetchQuestionsOnce(todo: Todo): Promise<AssignmentQuestionsResult> {
    if (todo.sourceKind !== 'chaoxing') {
      return {
        ok: false,
        code: 'not_chaoxing',
        message: '只有学习通作业支持获取题目',
      };
    }

    const target = buildQuestionTarget(todo);
    const desktop = options.desktopQuestionClient ?? null;
    const desktopWorkId = desktop === null ? null : desktopWorkIdOf(todo);

    let html: string | null = null;
    let primaryError: ChaoxingError | null = null;

    if (target !== null) {
      const fetched = await options.questionClient.fetchQuestions(target);
      if (fetched.ok) html = fetched.html;
      else primaryError = fetched.error;
    }

    // selectWorkQuestion 不认 taskrefId；这类作业走收件箱里的电脑端入口。
    // 普通作业只在题目接口明确返回解析错误时降级，避免网络抖动触发双请求。
    if (
      html === null &&
      desktop !== null &&
      desktopWorkId !== null &&
      (target === null || primaryError?.kind === 'parse')
    ) {
      const fetched = await desktop.fetchWorkHtml(desktopWorkId);
      if (fetched.ok) html = fetched.html;
      else primaryError = fetched.error;
    }

    if (html === null) {
      if (target === null && (desktop === null || desktopWorkId === null)) {
        return {
          ok: false,
          code: 'missing_target',
          message: '这条作业缺少 workId / taskrefId，无法定位题目',
        };
      }
      return {
        ok: false,
        code: 'fetch',
        message: primaryError?.message ?? '无法获取学习通题目',
      };
    }

    const parsed = parseQuestionPage(html, { baseUrl: options.baseUrl });
    if (!parsed.ok) {
      return { ok: false, code: 'parse', message: parsed.error.message };
    }
    return { ok: true, questions: parsed.questions, warnings: parsed.warnings };
  }

  async function answerOnce(todo: Todo): Promise<AnswerAssignmentResult> {
    const fetched = await fetchQuestionsOnce(todo);
    if (!fetched.ok) return fetched;
    const { questions } = fetched;
    const warnings = [...fetched.warnings];

    if (options.solver === null) {
      return {
        ok: true,
        questions,
        drafts: [],
        warnings,
        aiEnabled: false,
        model: null,
        aiError: '未配置 AI，已只获取题目；请配置 AI_BASE_URL / AI_API_KEY / AI_MODEL',
      };
    }

    const solved = await solveWithRetry(options.solver, questions);
    if (!solved.ok) {
      options.onAiError?.(solved.message);
      return {
        ok: true,
        questions,
        drafts: [],
        warnings,
        aiEnabled: true,
        model: options.solver.model,
        aiError: solved.message,
      };
    }

    return {
      ok: true,
      questions,
      drafts: solved.drafts,
      warnings: [...warnings, ...solved.warnings],
      aiEnabled: true,
      model: options.solver.model,
      aiError: null,
    };
  }

  async function runExclusive<T>(
    todo: Todo,
    action: () => Promise<T>,
    busy: T,
  ): Promise<T> {
    if (inFlight.has(todo.id)) return busy;
    inFlight.add(todo.id);
    try {
      return await action();
    } finally {
      inFlight.delete(todo.id);
    }
  }

  return {
    answer(todo: Todo): Promise<AnswerAssignmentResult> {
      return runExclusive(todo, () => answerOnce(todo), {
        ok: false,
        code: 'busy',
        message: '正在获取题目/生成答案，请稍候再试',
      });
    },
    questions(todo: Todo): Promise<AssignmentQuestionsResult> {
      return runExclusive(todo, () => fetchQuestionsOnce(todo), {
        ok: false,
        code: 'busy',
        message: '正在获取题目/生成答案，请稍候再试',
      });
    },
  };
}

export function buildQuestionTarget(
  todo: Pick<Todo, 'sourceCourseId' | 'sourceExternalId' | 'sourceUrl'>,
): ChaoxingQuestionTarget | null {
  const courseId = digitsOf(todo.sourceCourseId);
  const urlWorkId = queryValue(todo.sourceUrl, 'workId');
  // 部分作业链接只有 taskrefId，没有 workId。sourceExternalId 此时存的是
  // taskrefId，不能当作 workId 去查题目，否则会拿到别的作业/空页面。
  const taskrefId = queryValue(todo.sourceUrl, 'taskrefId');
  const workId = urlWorkId ?? (taskrefId === null ? digitsOf(todo.sourceExternalId) : null);
  if (courseId === null || workId === null) return null;

  return {
    workId,
    courseId,
    classId:
      queryValue(todo.sourceUrl, 'classId') ??
      queryValue(todo.sourceUrl, 'clazzId') ??
      queryValue(todo.sourceUrl, 'clazzid'),
    referer: safeReferer(todo.sourceUrl),
  };
}

export interface ChaoxingSubmissionTarget {
  /** 收件箱里的作业入口 ID（taskrefId 或 workId） */
  workId: string;
  courseId: string;
  classId: string | null;
}

/**
 * 正式提交需要的是「收件箱入口 ID」，不是 selectWorkQuestion 的 workId。
 * taskrefId 作业的 sourceExternalId 就是 taskrefId，普通作业优先用链接里的 workId。
 */
export function buildSubmissionTarget(
  todo: Pick<Todo, 'sourceCourseId' | 'sourceExternalId' | 'sourceUrl'>,
): ChaoxingSubmissionTarget | null {
  const workId = desktopWorkIdOf(todo);
  const courseId = digitsOf(todo.sourceCourseId);
  if (workId === null || courseId === null) return null;
  return {
    workId,
    courseId,
    classId:
      queryValue(todo.sourceUrl, 'classId') ??
      queryValue(todo.sourceUrl, 'clazzId') ??
      queryValue(todo.sourceUrl, 'clazzid'),
  };
}

/** 电脑端收件箱用 taskrefId 找入口；普通作业退回 workId。 */
function desktopWorkIdOf(
  todo: Pick<Todo, 'sourceExternalId' | 'sourceUrl'>,
): string | null {
  return (
    queryValue(todo.sourceUrl, 'taskrefId') ??
    queryValue(todo.sourceUrl, 'workId') ??
    digitsOf(todo.sourceExternalId)
  );
}

async function solveWithRetry(
  solver: AnswerSolver,
  questions: AssignmentQuestion[],
): Promise<
  | ({ ok: true } & ValidateAnswersResult)
  | { ok: false; message: string }
> {
  let feedback: string | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const raw = await solver.solve(questions, feedback);
      return { ok: true, ...validateAnswerDrafts(raw, questions, solver.model) };
    } catch (error) {
      // 只对「格式不对」重试：网络/401/超时重试一次只会把等待时间和
      // AI 费用翻倍，而且把传输错误当 feedback 对模型没有帮助。
      if (attempt === 0 && error instanceof AnswerValidationError) {
        feedback = error.feedback;
        continue;
      }
      return { ok: false, message: `AI 答案生成失败：${messageOf(error)}` };
    }
  }
  return { ok: false, message: 'AI 答案生成失败' };
}

function digitsOf(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) ? trimmed : null;
}

function queryValue(url: string | null, name: string): string | null {
  if (url === null) return null;
  try {
    const value = new URL(url).searchParams.get(name);
    if (value === null || !/^\d+$/.test(value)) return null;
    return value;
  } catch {
    return null;
  }
}

function safeReferer(url: string | null): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'chaoxing.com' && !host.endsWith('.chaoxing.com')) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
