import type { Assignment } from '../domain.ts';
import type { ChaoxingDesktopQuestionClient } from '../sources/chaoxing/desktop-question-client.ts';
import type {
  ChaoxingQuestionClient,
  ChaoxingQuestionTarget,
} from '../sources/chaoxing/question-client.ts';
import { parseQuestionPage } from '../sources/chaoxing/question-parse.ts';
import type { ChaoxingError } from '../sources/chaoxing/types.ts';
import type { AssignmentQuestionsResult } from './types.ts';

/**
 * 「学习通作业 → 取题」的编排层。
 *
 * qtaskdo 不生成答案，也不持有任何模型凭据：它只是 agent 与学习通之间的
 * 通信层。这一层负责：
 * - 从 Assignment 里还原 externalId / courseId / classId
 * - 题目抓取失败/解析失败时返回结构化错误
 * - taskrefId 作业走收件箱电脑端入口
 *
 * 永远不提交作业，也不把答案写回学习通。
 */

export interface AssignmentQuestionService {
  /**
   * 只抓题。外部 agent 拿到题目后自己作答，
   * 再通过 `/draft` 或 `/submit` 把答案交回来。
   */
  questions(assignment: Assignment): Promise<AssignmentQuestionsResult>;
}

export interface AssignmentQuestionServiceOptions {
  questionClient: ChaoxingQuestionClient;
  /**
   * taskrefId 作业的电脑端题目源。`selectWorkQuestion` 不认 taskrefId；
   * 传 null 时这类作业返回 missing_target。
   */
  desktopQuestionClient?: ChaoxingDesktopQuestionClient | null;
  baseUrl: string;
}

export function createAssignmentQuestionService(
  options: AssignmentQuestionServiceOptions,
): AssignmentQuestionService {
  const inFlight = new Set<number>();

  async function fetchQuestionsOnce(assignment: Assignment): Promise<AssignmentQuestionsResult> {
    const target = buildQuestionTarget(assignment);
    const desktop = options.desktopQuestionClient ?? null;
    const desktopWorkId = desktop === null ? null : desktopWorkIdOf(assignment);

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

  return {
    questions(assignment: Assignment): Promise<AssignmentQuestionsResult> {
      // 同一道作业同时只允许一个取题请求：学习通有风控，重复请求既浪费
      // 又容易触发验证码。
      if (inFlight.has(assignment.id)) {
        return Promise.resolve({
          ok: false,
          code: 'busy',
          message: '正在获取题目，请稍候再试',
        });
      }
      inFlight.add(assignment.id);
      return fetchQuestionsOnce(assignment).finally(() => {
        inFlight.delete(assignment.id);
      });
    },
  };
}

export function buildQuestionTarget(
  assignment: Pick<Assignment, 'courseId' | 'externalId' | 'url'>,
): ChaoxingQuestionTarget | null {
  const courseId = digitsOf(assignment.courseId);
  const urlWorkId = queryValue(assignment.url, 'workId');
  // 部分作业链接只有 taskrefId，没有 workId。externalId 此时存的是
  // taskrefId，不能当作 workId 去查题目，否则会拿到别的作业/空页面。
  const taskrefId = queryValue(assignment.url, 'taskrefId');
  const workId = urlWorkId ?? (taskrefId === null ? digitsOf(assignment.externalId) : null);
  if (courseId === null || workId === null) return null;

  return {
    workId,
    courseId,
    classId:
      queryValue(assignment.url, 'classId') ??
      queryValue(assignment.url, 'clazzId') ??
      queryValue(assignment.url, 'clazzid'),
    referer: safeReferer(assignment.url),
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
 * taskrefId 作业的 externalId 就是 taskrefId，普通作业优先用链接里的 workId。
 */
export function buildSubmissionTarget(
  assignment: Pick<Assignment, 'courseId' | 'externalId' | 'url'>,
): ChaoxingSubmissionTarget | null {
  const workId = desktopWorkIdOf(assignment);
  const courseId = digitsOf(assignment.courseId);
  if (workId === null || courseId === null) return null;
  return {
    workId,
    courseId,
    classId:
      queryValue(assignment.url, 'classId') ??
      queryValue(assignment.url, 'clazzId') ??
      queryValue(assignment.url, 'clazzid'),
  };
}

/** 电脑端收件箱用 taskrefId 找入口；普通作业退回 workId。 */
function desktopWorkIdOf(
  assignment: Pick<Assignment, 'externalId' | 'url'>,
): string | null {
  return (
    queryValue(assignment.url, 'taskrefId') ??
    queryValue(assignment.url, 'workId') ??
    digitsOf(assignment.externalId)
  );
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
