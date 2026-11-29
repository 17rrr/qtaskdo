import type { ChaoxingSession } from './auth.ts';
import {
  postChaoxingForm,
  requestChaoxingHtml,
  type ChaoxingRequestGate,
} from './request.ts';
import type { ChaoxingError } from './types.ts';

/**
 * 学习通收件箱里的作业入口。
 *
 * 手机任务消息给的 `taskrefId` 不能直接查题目；但收件箱的站内信附件里
 * 带一条 `examApi/intoexamorwork?...` 链接，跟着它走会 302 到电脑端
 * `mooc2/work/dowork`，一次返回整份作业的题目。这个客户端只负责从收件箱
 * 找到这条入口；不提交任何作业。
 */

export interface ChaoxingInboxEntry {
  workId: string;
  title: string | null;
  courseName: string | null;
  /** examApi/intoexamorwork 入口，只允许 chaoxing.com 的 https 地址 */
  url: string;
}

export type ChaoxingInboxResult =
  | { ok: true; entry: ChaoxingInboxEntry }
  | { ok: false; error: ChaoxingError };

export interface ChaoxingInboxClient {
  findWorkEntry(workId: string): Promise<ChaoxingInboxResult>;
}

export interface ChaoxingInboxClientOptions {
  session: ChaoxingSession;
  gate?: ChaoxingRequestGate;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  userAgent?: string;
  /** 默认 https://i.chaoxing.com */
  spaceBaseUrl?: string;
  /** 默认 https://notice.chaoxing.com */
  noticeBaseUrl?: string;
  /** 收件箱列表最多翻几页；默认 5 */
  maxPages?: number;
}

const DEFAULT_SPACE_BASE_URL = 'https://i.chaoxing.com';
const DEFAULT_NOTICE_BASE_URL = 'https://notice.chaoxing.com';
const DEFAULT_MAX_PAGES = 5;

export function createChaoxingInboxClient(
  options: ChaoxingInboxClientOptions,
): ChaoxingInboxClient {
  const spaceBaseUrl = (options.spaceBaseUrl ?? DEFAULT_SPACE_BASE_URL).replace(/\/+$/, '');
  const noticeBaseUrl = (options.noticeBaseUrl ?? DEFAULT_NOTICE_BASE_URL).replace(/\/+$/, '');
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;

  return {
    async findWorkEntry(workId: string): Promise<ChaoxingInboxResult> {
      const space = await requestChaoxingHtml(
        `${spaceBaseUrl}/base?ws=1&t=${String(Date.now())}`,
        {
          session: options.session,
          fetchImpl: options.fetchImpl,
          timeoutMs: options.timeoutMs,
          userAgent: options.userAgent,
          gate: options.gate,
          followRedirects: true,
          referer: `${spaceBaseUrl}/`,
        },
      );
      if (!space.ok) return space;

      const noticePath = /(?:https:\/\/notice\.chaoxing\.com)?\/pc\/notice\/myNotice\?[^"'\s<>]+/.exec(
        space.html,
      )?.[0];
      if (noticePath === undefined) {
        return {
          ok: false,
          error: { kind: 'parse', message: '个人空间里没有找到收件箱入口' },
        };
      }
      const noticeUrl = new URL(noticePath, noticeBaseUrl).toString();

      const inbox = await requestChaoxingHtml(noticeUrl, {
        session: options.session,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent,
        gate: options.gate,
        followRedirects: true,
        referer: `${spaceBaseUrl}/`,
      });
      if (!inbox.ok) return inbox;

      const noticeType = /window\.type\s*=\s*['"]([^'"]*)['"]/.exec(inbox.html)?.[1] ?? '2';
      const nowYear =
        /window\.nowYear\s*=\s*['"]([^'"]*)['"]/.exec(inbox.html)?.[1] ??
        String(new Date().getFullYear());
      const fidsCode = /window\.fidsCode\s*=\s*['"]([^'"]*)['"]/.exec(inbox.html)?.[1] ?? '';

      let lastValue = '';
      for (let page = 0; page < maxPages; page += 1) {
        const form = new URLSearchParams({
          type: noticeType,
          notice_type: '',
          lastValue,
          sort: '',
          folderUUID: '',
          kw: '',
          startTime: '',
          endTime: '',
          gKw: '',
          gName: '',
          year: nowYear,
          tag: '',
          fidsCode,
          queryFolderNoticePrevYear: '0',
          filterSenderPuids: '',
          filterTags: '',
        });
        const response = await postChaoxingForm(
          `${noticeBaseUrl}/pc/notice/getNoticeList`,
          Object.fromEntries(form),
          {
            intent: 'query',
            session: options.session,
            fetchImpl: options.fetchImpl,
            timeoutMs: options.timeoutMs,
            userAgent: options.userAgent,
            gate: options.gate,
            referer: noticeUrl,
          },
        );
        if (!response.ok) return response;

        const list = parseNoticeList(response.body);
        if (!list.ok) return list;
        const entry = findEntry(list.notices, workId);
        if (entry !== null) return { ok: true, entry };

        if (list.lastPage || list.lastGetId === null || list.lastGetId === lastValue) break;
        lastValue = list.lastGetId;
      }

      return {
        ok: false,
        error: {
          kind: 'parse',
          message: `收件箱里没有找到作业 ${workId} 的电脑端入口`,
        },
      };
    },
  };
}

function parseNoticeList(body: string):
  | { ok: true; notices: unknown[]; lastPage: boolean; lastGetId: string | null }
  | { ok: false; error: ChaoxingError } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, error: { kind: 'parse', message: '收件箱列表不是有效的 JSON' } };
  }
  if (!isRecord(parsed) || parsed.status !== true) {
    return { ok: false, error: { kind: 'parse', message: '收件箱列表返回失败' } };
  }
  const notices = parsed.notices;
  if (!isRecord(notices) || !Array.isArray(notices.list)) {
    return { ok: false, error: { kind: 'parse', message: '收件箱列表结构异常' } };
  }
  return {
    ok: true,
    notices: notices.list,
    lastPage: notices.lastPage === 1 || notices.lastPage === true,
    lastGetId:
      typeof notices.lastGetId === 'string' && notices.lastGetId !== ''
        ? notices.lastGetId
        : null,
  };
}

function findEntry(notices: unknown[], workId: string): ChaoxingInboxEntry | null {
  for (const notice of notices) {
    if (!isRecord(notice)) continue;
    const raw = notice.attachment ?? notice.attachments;
    if (raw === undefined) continue;
    let attachments: unknown = raw;
    if (typeof raw === 'string') {
      try {
        attachments = JSON.parse(raw);
      } catch {
        continue;
      }
    }
    if (!Array.isArray(attachments)) continue;

    for (const item of attachments) {
      if (!isRecord(item)) continue;
      const web = item.att_web;
      if (!isRecord(web)) continue;
      if (String(web.examOrWorkId ?? '') !== workId) continue;
      if (typeof web.url !== 'string' || !isTrustedEntryUrl(web.url)) continue;
      return {
        workId,
        title: typeof web.title === 'string' ? web.title : null,
        courseName: null,
        url: web.url,
      };
    }
  }
  return null;
}

function isTrustedEntryUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.port !== '') return false;
    if (url.pathname !== '/examApi/intoexamorwork') return false;
    const host = url.hostname.toLowerCase();
    return host === 'chaoxing.com' || host.endsWith('.chaoxing.com');
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
