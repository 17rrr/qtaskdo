/** 同一条作业可能同时带两种 ID：题目接口用 workId，电脑端收件箱优先用 taskrefId。 */
export function resolveAssignmentTargets(assignment) {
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
export function buildQuestionTarget(assignment) {
    return resolveAssignmentTargets(assignment).question;
}
export function buildSubmissionTarget(assignment) {
    return resolveAssignmentTargets(assignment).submission;
}
function digits(value) {
    return value !== null && /^\d+$/.test(value) ? value : null;
}
function queryId(url, ...names) {
    if (url !== null) {
        for (const name of names) {
            const value = digits(url.searchParams.get(name));
            if (value !== null)
                return value;
        }
    }
    return null;
}
function safeReferer(url) {
    if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:'))
        return null;
    return url.hostname === 'chaoxing.com' || url.hostname.endsWith('.chaoxing.com')
        ? url.href
        : null;
}
