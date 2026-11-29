import type { Assignment } from '../domain.ts';
import type { ChaoxingQuestionTarget } from '../sources/chaoxing/question-client.ts';

type AssignmentIdentity = Pick<Assignment, 'externalId' | 'courseId' | 'url'>;

export interface ChaoxingSubmissionTarget {
  /** 写入客户端需要的是收件箱入口 ID，可能是 taskrefId 而非普通题目接口的 workId。 */
  workId: string;
  courseId: string;
  classId: string | null;
}

interface AssignmentTargets {
  question: ChaoxingQuestionTarget | null;
  inboxEntryId: string | null;
  submission: ChaoxingSubmissionTarget | null;
}

/** 同一条作业可能同时带两种 ID：题目接口用 workId，电脑端收件箱优先用 taskrefId。 */
export function resolveAssignmentTargets(assignment: AssignmentIdentity): AssignmentTargets {
  const url = assignment.url === null ? null : URL.parse(assignment.url);
  const taskrefId = queryId(url, 'taskrefId', 'taskrefid');
  const urlWorkId = queryId(url, 'workId', 'workid');
  const storedId = digits(assignment.externalId.trim());
  const questionWorkId = urlWorkId ?? (taskrefId === null ? storedId : null);
  const inboxEntryId = taskrefId ?? urlWorkId ?? storedId;
  const courseId = digits(assignment.courseId?.trim() ?? null);
  const classId = queryId(url, 'classId', 'clazzId', 'clazzid', 'classid');

  return {
    question: questionWorkId !== null && courseId !== null
      ? { workId: questionWorkId, courseId, classId, referer: safeReferer(url) }
      : null,
    inboxEntryId,
    submission: inboxEntryId !== null && courseId !== null
      ? { workId: inboxEntryId, courseId, classId }
      : null,
  };
}

export function buildQuestionTarget(assignment: AssignmentIdentity): ChaoxingQuestionTarget | null {
  return resolveAssignmentTargets(assignment).question;
}

export function buildSubmissionTarget(assignment: AssignmentIdentity): ChaoxingSubmissionTarget | null {
  return resolveAssignmentTargets(assignment).submission;
}

function digits(value: string | null): string | null {
  return value !== null && /^\d+$/.test(value) ? value : null;
}

function queryId(url: URL | null, ...names: string[]): string | null {
  if (url !== null) {
    for (const name of names) {
      const value = digits(url.searchParams.get(name));
      if (value !== null) return value;
    }
  }
  return null;
}

function safeReferer(url: URL | null): string | null {
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null;
  return url.hostname === 'chaoxing.com' || url.hostname.endsWith('.chaoxing.com')
    ? url.href
    : null;
}
