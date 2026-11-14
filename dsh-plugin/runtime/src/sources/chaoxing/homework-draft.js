import { FALSE_OPTION_VALUES, multipleChoiceLetters, singleChoiceLetter, splitBlankAnswer, TRUE_OPTION_VALUES, trueFalsePolarity, } from "../../assignments/answer-format.js";
import { parseFormStatus } from "./form-response.js";
import { buildDraftSaveForm, DEFAULT_ORIGIN, doHomeworkUrl, draftSaveUrl, extractDoHomeworkUrls, isTrustedHomeworkUrl, parseHomeworkSession, parsePhoneQuestion, RICH_TEXT_TYPES, } from "./homework-page.js";
import { postChaoxingForm, requestChaoxingHtml, } from "./request.js";
/**
 * 学习通作业「草稿保存」客户端。
 *
 * 只做一件事：打开手机端 doHomeWork 页面，把用户已确认的答案写进
 * `tempSave=true` 的草稿表单。没有正式提交分支，也不接受 `tempSave=false`。
 *
 * 页面顺序：
 *   作业入口/任务页 → doHomeWork(index=0..N) → 每题提交表单
 *   最后 POST /mooc-ans/work/phone/doNormalHomeWorkSubmit?tempSave=true
 */
const MAX_QUESTIONS = 100;
export function createChaoxingDraftClient(options) {
    const baseUrl = options.baseUrl.replace(/\/+$/, '');
    return {
        async save(target, answers) {
            if (answers.length === 0) {
                return {
                    ok: false,
                    error: { kind: 'parse', message: '没有可保存的答案' },
                };
            }
            const entry = await loadEntryPage(target, baseUrl, options);
            if (!entry.ok)
                return entry;
            const session = parseHomeworkSession(entry.page.html);
            // 不比较 workRelationId 与 workId：前者是作答关系记录，真实页面里可能
            // 与作业 id 不同；入口链接的 workId 已经做过匹配。
            if (session.courseId !== '' && session.courseId !== target.courseId) {
                return {
                    ok: false,
                    error: {
                        kind: 'parse',
                        message: `答题页属于课程 ${session.courseId}，与本地作业 ${target.courseId} 不一致，拒绝保存`,
                    },
                };
            }
            if (session.workRelationId === '')
                session.workRelationId = target.workId;
            if (session.courseId === '')
                session.courseId = target.courseId;
            if (session.classId === '')
                session.classId = target.classId ?? '';
            if (session.workRelationAnswerId === '' && session.answerId === '') {
                return {
                    ok: false,
                    error: {
                        kind: 'parse',
                        message: '答题页缺少 workAnswerId/answerId，无法定位作业作答记录',
                    },
                };
            }
            if (session.enc === '') {
                return {
                    ok: false,
                    error: { kind: 'parse', message: '答题页缺少 enc 参数，无法保存草稿' },
                };
            }
            if (session.cpi === '') {
                return {
                    ok: false,
                    error: { kind: 'parse', message: '答题页缺少 cpi 参数，无法保存草稿' },
                };
            }
            let walked;
            try {
                const result = await walkQuestions(entry.page, session, options);
                if (!result.ok)
                    return result;
                walked = result.questions;
            }
            catch (error) {
                return {
                    ok: false,
                    error: {
                        kind: 'network',
                        message: error instanceof Error ? error.message : String(error),
                    },
                };
            }
            if (walked.length === 0) {
                return {
                    ok: false,
                    error: { kind: 'parse', message: '答题页没有识别到题目' },
                };
            }
            const byId = new Map(walked.map((item) => [item.question.questionId, item]));
            const byIndex = new Map(walked.map((item) => [item.question.index + 1, item]));
            const used = new Set();
            const failed = [];
            const rejected = [];
            const warnings = [];
            let saved = 0;
            for (const draft of answers) {
                const located = byId.get(draft.questionId) ??
                    (draft.index === null ? undefined : byIndex.get(draft.index));
                if (located === undefined) {
                    rejected.push({
                        questionId: draft.questionId,
                        index: draft.index,
                        message: '答题页中没有找到对应题目，未保存',
                    });
                    continue;
                }
                const question = located.question;
                if (used.has(question.questionId)) {
                    warnings.push(`题目 ${question.questionId} 有多条答案，保留第一条`);
                    continue;
                }
                used.add(question.questionId);
                if (draft.questionId !== question.questionId) {
                    warnings.push(`题目 ${draft.questionId} 按题号 ${String(question.index + 1)} 匹配到 ${question.questionId}`);
                }
                const mapped = mapAnswer(question, draft.answer);
                if ('error' in mapped) {
                    rejected.push({
                        questionId: question.questionId,
                        index: question.index + 1,
                        message: mapped.error,
                    });
                    continue;
                }
                let form;
                try {
                    form = buildDraftSaveForm(located.html, mapped);
                }
                catch (error) {
                    rejected.push({
                        questionId: question.questionId,
                        index: question.index + 1,
                        message: error instanceof Error ? error.message : String(error),
                    });
                    continue;
                }
                if (form.tempSave !== 'true') {
                    rejected.push({
                        questionId: question.questionId,
                        index: question.index + 1,
                        message: '拒绝保存：表单不是 tempSave=true 草稿',
                    });
                    continue;
                }
                const origin = originOf(located.url, baseUrl) ?? DEFAULT_ORIGIN;
                const saveUrl = draftSaveUrl(origin);
                if (!saveUrl.includes('tempSave=true')) {
                    rejected.push({
                        questionId: question.questionId,
                        index: question.index + 1,
                        message: '拒绝保存：草稿地址缺少 tempSave=true',
                    });
                    continue;
                }
                const response = await postChaoxingForm(saveUrl, form, {
                    session: options.session,
                    fetchImpl: options.fetchImpl,
                    timeoutMs: options.timeoutMs,
                    userAgent: options.userAgent,
                    gate: options.gate,
                    referer: located.url,
                });
                if (!response.ok) {
                    failed.push({
                        questionId: question.questionId,
                        index: question.index + 1,
                        message: response.error.message,
                    });
                    continue;
                }
                const saveError = responseError(response.body);
                if (saveError !== null) {
                    failed.push({
                        questionId: question.questionId,
                        index: question.index + 1,
                        message: saveError,
                    });
                    continue;
                }
                saved += 1;
            }
            return { ok: true, saved, failed, rejected, warnings };
        },
    };
}
async function loadEntryPage(target, baseUrl, options) {
    const entryUrl = safeEntryUrl(target.entryUrl, baseUrl);
    if (entryUrl === null) {
        return {
            ok: false,
            error: { kind: 'parse', message: '缺少可用的作业链接，无法打开答题页' },
        };
    }
    const first = await requestChaoxingHtml(entryUrl, {
        session: options.session,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent,
        gate: options.gate,
        followRedirects: true,
        referer: baseUrl,
    });
    if (!first.ok)
        return first;
    const doUrls = extractDoHomeworkUrls(first.html, baseUrl);
    if (doUrls.length === 0) {
        if (/submitTest|questionId/i.test(first.html)) {
            // 入口本身就是答题页时，同样不能从 URL 里的续答 index 开始，
            // 否则前面的题会被跳过。
            const pageUrl = new URL(first.url);
            if (pageUrl.searchParams.has('index')) {
                pageUrl.searchParams.set('index', '0');
                const zero = await requestChaoxingHtml(pageUrl.toString(), {
                    session: options.session,
                    fetchImpl: options.fetchImpl,
                    timeoutMs: options.timeoutMs,
                    userAgent: options.userAgent,
                    gate: options.gate,
                    followRedirects: true,
                    referer: first.url,
                });
                return zero.ok
                    ? { ok: true, page: { html: zero.html, url: zero.url } }
                    : { ok: false, error: zero.error };
            }
            return { ok: true, page: { html: first.html, url: first.url } };
        }
        return {
            ok: false,
            error: {
                kind: 'parse',
                message: '作业页里没有找到 doHomeWork 入口；请确认作业已开始且允许作答',
            },
        };
    }
    // 优先 workId 匹配；没有 workId 的入口留给后面的 session 校验兜底。
    // 所有入口都带 workId 却没有一个匹配时，宁可拒绝也不能写错作业。
    const firstUrl = doUrls.find((url) => workIdOf(url) === target.workId) ??
        doUrls.find((url) => workIdOf(url) === null);
    if (firstUrl === undefined) {
        return {
            ok: false,
            error: {
                kind: 'parse',
                message: `作业页里的 doHomeWork 入口与 workId ${target.workId} 不匹配，拒绝保存`,
            },
        };
    }
    const phoneUrl = new URL(firstUrl);
    // 任务页常把「继续作答」链接写成上次浏览的 index；必须从第 0 题重新走，
    // 否则前面的题不会被识别，已确认的答案会被当成「找不到对应题目」。
    phoneUrl.searchParams.set('index', '0');
    const phone = await requestChaoxingHtml(phoneUrl.toString(), {
        session: options.session,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        userAgent: options.userAgent,
        gate: options.gate,
        followRedirects: true,
        referer: first.url,
    });
    return phone.ok
        ? { ok: true, page: { html: phone.html, url: phone.url } }
        : { ok: false, error: phone.error };
}
async function walkQuestions(entry, session, options) {
    const questions = [];
    const seen = new Set();
    let page = entry;
    const origin = originOf(entry.url, options.baseUrl) ?? DEFAULT_ORIGIN;
    for (let step = 0; step < MAX_QUESTIONS; step += 1) {
        const question = parsePhoneQuestion(page.html);
        if (question.questionId === '')
            break;
        if (seen.has(question.questionId))
            break;
        seen.add(question.questionId);
        questions.push({ question, html: page.html, url: page.url });
        const next = await requestChaoxingHtml(doHomeworkUrl(session, question.index + 1, origin), {
            session: options.session,
            fetchImpl: options.fetchImpl,
            timeoutMs: options.timeoutMs,
            userAgent: options.userAgent,
            gate: options.gate,
            followRedirects: true,
            referer: page.url,
        });
        if (!next.ok)
            return { ok: false, error: next.error };
        if (parsePhoneQuestion(next.html).questionId === '')
            break;
        page = { html: next.html, url: next.url };
    }
    return { ok: true, questions };
}
function mapAnswer(question, raw) {
    const answer = raw.trim();
    if (answer === '')
        return { error: '答案为空' };
    if (!question.supportsSave)
        return { error: '该题型不支持保存草稿' };
    if (RICH_TEXT_TYPES.has(question.type)) {
        return { error: '简答/计算题需要富文本或附件，当前只支持选择、判断、填空草稿' };
    }
    if (question.type === 0) {
        const letter = singleChoiceLetter(answer);
        if (letter === null)
            return { error: '单选题答案应为单个选项字母' };
        const value = valueOfChoice(question, letter);
        return value === null ? { error: `选项 ${letter} 不存在` } : { choice: value };
    }
    if (question.type === 1 || question.type === 21) {
        const letters = multipleChoiceLetters(answer);
        if (letters.length === 0)
            return { error: '多选题答案应包含选项字母' };
        const values = [];
        for (const letter of letters) {
            const value = valueOfChoice(question, letter);
            if (value === null)
                return { error: `选项 ${letter} 不存在` };
            values.push(value);
        }
        return { choices: values };
    }
    if (question.type === 3) {
        const value = trueFalseValue(question, answer);
        return value === null ? { error: '判断题答案应为「对」或「错」' } : { choice: value };
    }
    // 题型未知但页面有选项时，按答案里的字母数量推断单选/多选；否则继续走填空。
    if (question.choiceOptions.length > 0) {
        const letters = multipleChoiceLetters(answer);
        if (letters.length > 0) {
            const values = [];
            for (const letter of letters) {
                const value = valueOfChoice(question, letter);
                if (value === null)
                    return { error: `选项 ${letter} 不存在` };
                values.push(value);
            }
            return letters.length === 1 ? { choice: values[0] ?? '' } : { choices: values };
        }
    }
    if (question.blanks.length > 0) {
        const parts = question.blanks.length === 1 ? [answer] : splitBlankAnswer(answer);
        if (parts.length !== question.blanks.length) {
            return {
                error: `题目有 ${String(question.blanks.length)} 个空，答案分成了 ${String(parts.length)} 段`,
            };
        }
        return { blanks: parts };
    }
    return { blanks: [answer] };
}
function valueOfChoice(question, letter) {
    const index = letter.charCodeAt(0) - 'A'.charCodeAt(0);
    const option = question.choiceOptions[index];
    return option === undefined || option.value === '' ? null : option.value;
}
function trueFalseValue(question, answer) {
    const polarity = trueFalsePolarity(answer);
    if (polarity === null)
        return null;
    // 先按选项值本身匹配，避免页面把「错」渲染在「对」前面时写反。
    const wanted = polarity === 'positive' ? TRUE_OPTION_VALUES : FALSE_OPTION_VALUES;
    const matched = question.choiceOptions.find((option) => wanted.has(option.value.trim().toLowerCase()));
    if (matched !== undefined && matched.value !== '')
        return matched.value;
    const index = polarity === 'positive' ? 0 : 1;
    const option = question.choiceOptions[index];
    return option === undefined || option.value === ''
        ? polarity === 'positive'
            ? 'true'
            : 'false'
        : option.value;
}
/** 只有明确的成功应答才算保存成功；判定规则在 form-response.ts 里共用。 */
function responseError(body) {
    const result = parseFormStatus(body, '草稿保存');
    return result.ok ? null : result.message;
}
function workIdOf(raw) {
    try {
        const url = new URL(raw);
        return url.searchParams.get('workId') ?? url.searchParams.get('workid');
    }
    catch {
        return null;
    }
}
function safeEntryUrl(raw, baseUrl) {
    if (raw === null)
        return null;
    try {
        const url = new URL(raw, baseUrl);
        return isTrustedHomeworkUrl(url, baseUrl) ? url.toString() : null;
    }
    catch {
        return null;
    }
}
function originOf(raw, baseUrl) {
    try {
        const url = new URL(raw);
        return isTrustedHomeworkUrl(url, baseUrl) ? url.origin : null;
    }
    catch {
        return null;
    }
}
