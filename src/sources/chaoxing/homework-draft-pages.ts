import { cleanHtmlText } from './html.ts';
import {
  doHomeworkUrl,
  extractDoHomeworkUrls,
  isTrustedHomeworkUrl,
  parseHomeworkSession,
  parsePhoneQuestion,
  type HomeworkSessionFields,
  type PhoneHomeworkQuestion,
} from './homework-page.ts';
import { requestChaoxingHtml, type ChaoxingFetchResult, type ChaoxingRequestOptions } from './request.ts';
import type { ChaoxingError } from './types.ts';

const MAX_QUESTIONS = 100;

export interface ChaoxingDraftTarget {
  workId: string;
  courseId: string;
  classId: string | null;
  /** 作业任务页或 doHomeWork 页面；优先从页面里找 doHomeWork 链接 */
  entryUrl: string | null;
}

export interface ChaoxingDraftClientOptions extends Omit<ChaoxingRequestOptions, 'referer' | 'accept'> {
  baseUrl: string;
}

type ReadPage = (url: string, referer: string) => Promise<ChaoxingFetchResult>;
type LocatedPage = Extract<ChaoxingFetchResult, { ok: true }>;

interface WalkedQuestion {
  question: PhoneHomeworkQuestion;
  html: string;
  url: string;
}

type DraftPagesResult =
  | { ok: true; questions: WalkedQuestion[]; incomplete?: string }
  | { ok: false; error: ChaoxingError };

export async function loadDraftPages(
  target: ChaoxingDraftTarget,
  options: ChaoxingDraftClientOptions,
): Promise<DraftPagesResult> {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const readPage: ReadPage = async (url, referer) => {
    const page = await requestChaoxingHtml(url, { ...options, referer, followRedirects: true });
    if (!page.ok) return page;
    const finalUrl = URL.parse(page.url);
    if (finalUrl === null || !isTrustedHomeworkUrl(finalUrl, baseUrl)) {
      return parseError('答题页跳转到了不受信任的地址');
    }
    return page;
  };

  try {
    const entry = await loadEntryPage(target, baseUrl, readPage);
    if (!entry.ok) return entry;
    const session = parseHomeworkSession(entry.html);
    if (session.courseId !== '' && session.courseId !== target.courseId) {
      return parseError(`答题页属于课程 ${session.courseId}，与本地作业 ${target.courseId} 不一致`);
    }
    // workRelationId 是作答关系记录，可能不同于入口链接里的 workId。
    if (session.workRelationId === '') session.workRelationId = target.workId;
    if (session.courseId === '') session.courseId = target.courseId;
    if (session.classId === '') session.classId = target.classId ?? '';
    if (session.workRelationAnswerId === '' && session.answerId === '') {
      return parseError('答题页缺少 workAnswerId/answerId，无法定位作业作答记录');
    }
    if (session.enc === '') return parseError('答题页缺少 enc 参数');
    if (session.cpi === '') return parseError('答题页缺少 cpi 参数');
    return await walkQuestions(entry, session, readPage);
  } catch (error) {
    return { ok: false, error: { kind: 'network', message: error instanceof Error ? error.message : String(error) } };
  }
}

async function loadEntryPage(
  target: ChaoxingDraftTarget,
  baseUrl: string,
  readPage: ReadPage,
): Promise<ChaoxingFetchResult> {
  const entry = target.entryUrl === null ? null : URL.parse(target.entryUrl, baseUrl);
  if (entry === null || !isTrustedHomeworkUrl(entry, baseUrl)) {
    return parseError('缺少可用的作业链接，无法打开答题页');
  }
  const first = await readPage(entry.href, baseUrl);
  if (!first.ok) return first;

  const doUrls = extractDoHomeworkUrls(first.html, baseUrl).map((url) => new URL(url));
  let phoneUrl: URL;
  if (doUrls.length > 0) {
    const match = doUrls.find((url) => workIdOf(url) === target.workId) ??
      doUrls.find((url) => workIdOf(url) === null);
    if (match === undefined) {
      return parseError(`作业页里的 doHomeWork 入口与 workId ${target.workId} 不匹配`);
    }
    phoneUrl = match;
  } else {
    if (!/submitTest|questionId/i.test(first.html)) {
      return parseError('作业页里没有找到 doHomeWork 入口；请确认作业已开始且允许作答');
    }
    phoneUrl = new URL(first.url);
    const workId = workIdOf(phoneUrl);
    if (workId !== null && workId !== target.workId) {
      return parseError(`答题页的 workId ${workId} 与本地作业 ${target.workId} 不匹配`);
    }
    if (!phoneUrl.searchParams.has('index') || phoneUrl.searchParams.get('index') === '0') return first;
  }

  // 「继续作答」可能指向中间某题，必须从第 0 题开始。
  phoneUrl.searchParams.set('index', '0');
  return readPage(phoneUrl.href, first.url);
}

async function walkQuestions(
  entry: LocatedPage,
  session: HomeworkSessionFields,
  readPage: ReadPage,
): Promise<DraftPagesResult> {
  const questions: WalkedQuestion[] = [];
  const seen = new Set<string>();
  const origin = new URL(entry.url).origin;
  let page = entry;

  for (;;) {
    const question = parsePhoneQuestion(page.html);
    if (question.questionId === '') {
      if (questions.length === 0) return parseError('答题页没有识别到题目');
      // 越过末题时手机端可返回空 HTML 或明确的结束页。带有题目字段的残页不能证明已经读完。
      const text = cleanHtmlText(page.html);
      if (!/questionId|submitTest|workWrap|blankNum/i.test(page.html) &&
          (text === '' || /^(?:没有(?:更多)?题目|已到最后一题)[。！]?$/.test(text))) {
        break;
      }
      return { ok: true, questions, incomplete: '后续答题页缺少题目 ID，无法确认题目已读全' };
    }
    if (seen.has(question.questionId)) {
      const last = questions.at(-1)?.question;
      if (last?.questionId === question.questionId && last.index === question.index) break;
      return { ok: true, questions, incomplete: `答题页返回了重复的题目 ID ${question.questionId}` };
    }
    if (question.index !== questions.length) {
      return parseError(`答题页题号与请求位置不一致，无法确认第 ${String(questions.length + 1)} 题`);
    }
    if (questions.length === MAX_QUESTIONS) {
      return { ok: true, questions, incomplete: `作业超过 ${String(MAX_QUESTIONS)} 道题，无法完整预览` };
    }
    seen.add(question.questionId);
    questions.push({ question, html: page.html, url: page.url });
    const next = await readPage(doHomeworkUrl(session, question.index + 1, origin), page.url);
    if (!next.ok) return next;
    page = next;
  }
  return { ok: true, questions };
}

function workIdOf(url: URL): string | null {
  return url.searchParams.get('workId') ?? url.searchParams.get('workid');
}

function parseError(message: string): { ok: false; error: ChaoxingError } {
  return { ok: false, error: { kind: 'parse', message } };
}
