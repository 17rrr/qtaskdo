import type { ChaoxingSession } from './auth.ts';
import type { ChaoxingInboxClient } from './inbox.ts';
import {
  requestChaoxingHtml,
  type ChaoxingFetchResult,
  type ChaoxingRequestOptions,
} from './request.ts';

/**
 * 电脑端作业题目源：收件箱入口 → 302 → mooc2/work/dowork 一页返回全部题目。
 *
 * 只读 GET；不碰电脑端的 addStudentWorkNewWeb 正式提交表单，也不保存草稿。
 */

export interface ChaoxingDesktopQuestionClient {
  fetchWorkHtml(workId: string): Promise<ChaoxingFetchResult>;
}

export interface ChaoxingDesktopQuestionClientOptions
  extends Omit<ChaoxingRequestOptions, 'referer' | 'accept' | 'followRedirects'> {
  session: ChaoxingSession;
  inbox: ChaoxingInboxClient;
}

export function createChaoxingDesktopQuestionClient(
  options: ChaoxingDesktopQuestionClientOptions,
): ChaoxingDesktopQuestionClient {
  return {
    async fetchWorkHtml(workId: string): Promise<ChaoxingFetchResult> {
      const found = await options.inbox.findWorkEntry(workId);
      if (!found.ok) return found;
      return requestChaoxingHtml(found.entry.url, {
        session: options.session,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent,
        gate: options.gate,
        followRedirects: true,
        referer: 'https://i.chaoxing.com/',
      });
    },
  };
}
