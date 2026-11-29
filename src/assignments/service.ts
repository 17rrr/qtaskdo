import type { Assignment } from '../domain.ts';
import type { ChaoxingDesktopQuestionClient } from '../sources/chaoxing/desktop-question-client.ts';
import type { ChaoxingQuestionClient } from '../sources/chaoxing/question-client.ts';
import { parseQuestionPage } from '../sources/chaoxing/question-parse.ts';
import type { ChaoxingError } from '../sources/chaoxing/types.ts';
import type { AssignmentQuestionsResult } from './types.ts';
import { resolveAssignmentTargets } from './targets.ts';

export { buildQuestionTarget, buildSubmissionTarget, type ChaoxingSubmissionTarget } from './targets.ts';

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
    const { question: target, inboxEntryId } = resolveAssignmentTargets(assignment);
    const desktop = options.desktopQuestionClient ?? null;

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
      inboxEntryId !== null &&
      (target === null || primaryError?.kind === 'parse')
    ) {
      const fetched = await desktop.fetchWorkHtml(inboxEntryId);
      if (fetched.ok) html = fetched.html;
      else primaryError = fetched.error;
    }

    if (html === null) {
      if (target === null && (desktop === null || inboxEntryId === null)) {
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
