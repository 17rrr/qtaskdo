import type { ChaoxingSession } from './auth.ts';
import {
  requestChaoxingHtml,
  type ChaoxingFetchResult,
  type ChaoxingRequestOptions,
} from './request.ts';

/**
 * 学习通作业题目接口（只读）。
 *
 * `selectWorkQuestion` 返回明文题目 HTML，只需要作业的 workId / courseId
 * 与会话 Cookie；不打开答题页、不提交答案。
 */

export interface ChaoxingQuestionTarget {
  workId: string;
  courseId: string;
  classId: string | null;
  /** 原作业链接，作为 Referer；null 时用学习通首页 */
  referer: string | null;
}

export interface ChaoxingQuestionClient {
  fetchQuestions(target: ChaoxingQuestionTarget): Promise<ChaoxingFetchResult>;
}

export interface ChaoxingQuestionClientOptions
  extends Omit<ChaoxingRequestOptions, 'referer' | 'accept'> {
  baseUrl: string;
  session: ChaoxingSession;
}

export function createChaoxingQuestionClient(
  options: ChaoxingQuestionClientOptions,
): ChaoxingQuestionClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');

  return {
    fetchQuestions(target: ChaoxingQuestionTarget): Promise<ChaoxingFetchResult> {
      const query = new URLSearchParams({
        workId: target.workId,
        ut: 'null',
        classId: target.classId ?? '0',
        courseId: target.courseId,
        utenc: 'null',
      });
      return requestChaoxingHtml(`${baseUrl}/api/selectWorkQuestion?${query.toString()}`, {
        session: options.session,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent,
        referer: target.referer ?? `${baseUrl}/`,
        gate: options.gate,
      });
    },
  };
}
