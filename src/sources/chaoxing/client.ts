import type { ChaoxingSession } from './auth.ts';
import {
  requestChaoxingHtml,
  type ChaoxingFetchResult,
  type ChaoxingRequestOptions,
} from './request.ts';

/**
 * 学习通「我的作业」客户端。
 *
 * HTTP/会话/错误分类统一在 request.ts；这里只负责拼作业列表地址。
 */

export type { ChaoxingFetchResult } from './request.ts';

export interface ChaoxingClient {
  fetchHomeworkHtml(): Promise<ChaoxingFetchResult>;
}

export interface ChaoxingClientOptions extends Omit<ChaoxingRequestOptions, 'referer' | 'accept'> {
  /** 学习通 Web 基址，如 https://mooc1.chaoxing.com */
  baseUrl: string;
  session: ChaoxingSession;
}

export function createChaoxingClient(options: ChaoxingClientOptions): ChaoxingClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const endpoint = `${baseUrl}/work/stu-work?ut=s`;

  return {
    fetchHomeworkHtml(): Promise<ChaoxingFetchResult> {
      return requestChaoxingHtml(endpoint, {
        session: options.session,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent,
        referer: `${baseUrl}/`,
        gate: options.gate,
      });
    },
  };
}
