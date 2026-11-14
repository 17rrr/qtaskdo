import { ASSIGNMENT_PRIORITIES, ASSIGNMENT_STATUSES, } from "../domain.js";
import { parseIso, toIsoWithOffset } from "../time.js";
const MAX_LIMIT = 500;
const MAX_ERRORS = 20;
function json(status, body) {
    return { status, json: body };
}
function asString(value) {
    return typeof value === 'string' ? value : null;
}
/** 有副作用的接口要求 JSON：跨站表单发不出这个 Content-Type。 */
function isJsonRequest(request) {
    return (request.contentType ?? '').toLowerCase().startsWith('application/json');
}
function unsupportedMediaType() {
    return json(415, {
        error: 'unsupported_media_type',
        message: '该接口只接受 application/json 请求',
    });
}
async function syncNow(deps) {
    if (deps.sync === undefined || deps.sync === null) {
        return json(503, { error: 'chaoxing_not_configured' });
    }
    const summary = await deps.sync();
    if (summary === null) {
        return json(409, {
            error: 'chaoxing_not_configured',
            message: '还没配置学习通账号，请先在设置里填写账号密码',
        });
    }
    return json(200, summary);
}
async function saveSettings(request, deps) {
    if (deps.settings === undefined || deps.settings === null) {
        return json(503, { error: 'settings_unavailable' });
    }
    if (!isRecord(request.body))
        return json(400, { error: 'invalid_body' });
    const username = asString(request.body.username);
    const password = asString(request.body.password);
    const fidRaw = request.body.fid;
    if (username === null || password === null) {
        return json(400, { error: 'invalid_body', message: 'username 与 password 必须是字符串' });
    }
    if (fidRaw !== undefined && fidRaw !== null && typeof fidRaw !== 'string') {
        return json(400, { error: 'invalid_body', message: 'fid 必须是字符串或 null' });
    }
    // fid 会拼进登录表单，只接受数字，避免任何注入面。
    const fid = typeof fidRaw === 'string' && fidRaw.trim() !== '' ? fidRaw.trim() : null;
    if (fid !== null && !/^-?\d+$/.test(fid)) {
        return json(400, { error: 'invalid_fid', message: 'fid 只能是数字（个人账号留空）' });
    }
    if (/[\u0000-\u001f\u007f]/.test(username) || /[\u0000-\u001f\u007f]/.test(password)) {
        return json(400, { error: 'invalid_body', message: '账号或密码不能包含控制字符' });
    }
    const result = await deps.settings.save({ username, password, fid });
    if (!result.ok) {
        return json(400, { error: 'settings_rejected', message: result.message });
    }
    // 回脱敏后的视图，前端不必再取一次；密码不会出现在响应里。
    return json(200, { ok: true, settings: deps.settings.read() });
}
const BATCH_ACTIONS = ['done', 'dismiss', 'delete'];
/**
 * 批量操作：逐条处理，不因一条失败中断整批。
 *
 * 删除只删本地记录，不动学习通；面板必须把这点说清楚，
 * 所以响应里单独回一句 note。
 */
function batchAssignments(request, deps) {
    if (!isRecord(request.body))
        return json(400, { error: 'invalid_body' });
    const action = asString(request.body.action);
    if (action === null || !BATCH_ACTIONS.includes(action)) {
        return json(400, {
            error: 'invalid_action',
            message: `action 只能是 ${BATCH_ACTIONS.join(' / ')}`,
        });
    }
    const idsRaw = request.body.ids;
    if (!Array.isArray(idsRaw) || idsRaw.length === 0) {
        return json(400, { error: 'invalid_ids', message: 'ids 必须是非空数组' });
    }
    // 上限防止一次误操作把整个库清空；超出直接拒绝，而不是静默截断。
    if (idsRaw.length > 200) {
        return json(400, { error: 'too_many_ids', message: '一次最多处理 200 条' });
    }
    const ids = [];
    for (const raw of idsRaw) {
        if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
            return json(400, { error: 'invalid_ids', message: 'ids 只能包含正整数' });
        }
        ids.push(raw);
    }
    const succeeded = [];
    const failed = [];
    for (const id of ids) {
        try {
            if (action === 'delete') {
                if (deps.store.deleteAssignment(id))
                    succeeded.push(id);
                else
                    failed.push({ id, message: '作业不存在' });
                continue;
            }
            const patch = action === 'done' ? { status: 'done' } : { status: 'dismissed' };
            const updated = deps.store.updateAssignment(id, patch);
            if (updated === null)
                failed.push({ id, message: '作业不存在' });
            else
                succeeded.push(id);
        }
        catch (error) {
            failed.push({ id, message: error instanceof Error ? error.message : String(error) });
        }
    }
    return json(200, {
        ok: failed.length === 0,
        action: action,
        succeeded,
        failed,
        note: action === 'delete'
            ? '只删除了本地记录，学习通上的作业不受影响'
            : '只改了本地状态，学习通上的作业不受影响',
    });
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parseStatus(raw) {
    if (typeof raw !== 'string')
        return null;
    return ASSIGNMENT_STATUSES.includes(raw)
        ? raw
        : null;
}
function parsePriority(raw) {
    if (typeof raw !== 'string')
        return null;
    return ASSIGNMENT_PRIORITIES.includes(raw)
        ? raw
        : null;
}
/**
 * 解析截止时间。无偏移的输入按配置时区解释（面板输入的就是本地时间），
 * 统一存成带偏移字符串。
 *
 * 三种情况要分清：
 *   - 字段缺省（undefined）或显式 null / 空串 → 无截止时间
 *   - 解析失败 → 'invalid'，调用方报 400，而不是悄悄存个假时间
 *   - 解析成功 → 带偏移的 ISO8601
 */
function parseDueInput(raw, timeZone) {
    if (raw === undefined || raw === null)
        return null;
    const text = asString(raw);
    if (text === null)
        return 'invalid';
    if (text.trim() === '')
        return null;
    const parsed = parseIso(text, timeZone);
    if (parsed === null)
        return 'invalid';
    return toIsoWithOffset(parsed, timeZone);
}
/**
 * 路由入口：把请求分派到具体处理函数。
 *
 * 返回 `ApiResponse | Promise<ApiResponse>`：列表/更新/删除是同步的，
 * 学习通答题/草稿/提交需要等上游，所以这几条返回 Promise。
 */
export function handleApiRequest(request, deps) {
    const { path, method } = request;
    const segments = path.split('/').filter((s) => s !== '');
    // 所有 /api/* 都要求 segments[0] === 'api'
    if (segments[0] !== 'api')
        return json(404, { error: 'not_found' });
    const resource = segments[1];
    const idPart = segments[2];
    if (resource === 'status' && method === 'GET') {
        return json(200, deps.status());
    }
    // POST /api/sync：立即跑一轮学习通同步，不等轮询周期
    if (resource === 'sync') {
        if (segments.length > 2)
            return json(404, { error: 'not_found' });
        if (method !== 'POST')
            return json(405, { error: 'method_not_allowed' });
        if (!isJsonRequest(request))
            return unsupportedMediaType();
        return syncNow(deps);
    }
    // GET/PUT /api/settings：学习通账号设置（密码永不返回）
    if (resource === 'settings') {
        if (segments.length > 2)
            return json(404, { error: 'not_found' });
        if (method === 'GET') {
            if (deps.settings === undefined || deps.settings === null) {
                return json(503, { error: 'settings_unavailable' });
            }
            return json(200, deps.settings.read());
        }
        if (method === 'PUT') {
            if (!isJsonRequest(request))
                return unsupportedMediaType();
            return saveSettings(request, deps);
        }
        return json(405, { error: 'method_not_allowed' });
    }
    if (resource === 'assignments') {
        if (idPart === undefined) {
            if (method === 'GET')
                return listAssignments(request, deps);
            return json(405, { error: 'method_not_allowed' });
        }
        // POST /api/assignments/batch：批量完成/忽略/删除本地记录
        if (idPart === 'batch') {
            if (segments.length > 3)
                return json(404, { error: 'not_found' });
            if (method !== 'POST')
                return json(405, { error: 'method_not_allowed' });
            if (!isJsonRequest(request))
                return unsupportedMediaType();
            return batchAssignments(request, deps);
        }
        const id = Number(idPart);
        if (!Number.isInteger(id) || id <= 0)
            return json(400, { error: 'invalid_id' });
        // GET /api/assignments/:id/questions：只取题目，答案由外部 agent 自己生成
        if (segments[3] === 'questions') {
            if (segments.length > 4)
                return json(404, { error: 'not_found' });
            if (method !== 'GET')
                return json(405, { error: 'method_not_allowed' });
            return questionAssignment(id, deps);
        }
        // POST /api/assignments/:id/draft：人工确认后保存到学习通草稿（tempSave=true）
        if (segments[3] === 'draft') {
            if (segments.length > 4)
                return json(404, { error: 'not_found' });
            if (method !== 'POST')
                return json(405, { error: 'method_not_allowed' });
            if (!(request.contentType ?? '').toLowerCase().startsWith('application/json')) {
                return json(415, {
                    error: 'unsupported_media_type',
                    message: '该接口只接受 application/json 请求',
                });
            }
            return saveDraft(id, request, deps);
        }
        // POST /api/assignments/:id/submit：人工确认后正式提交（pyFlag=3，不可撤回）
        if (segments[3] === 'submit') {
            if (segments.length > 4)
                return json(404, { error: 'not_found' });
            if (method !== 'POST')
                return json(405, { error: 'method_not_allowed' });
            if (!(request.contentType ?? '').toLowerCase().startsWith('application/json')) {
                return json(415, {
                    error: 'unsupported_media_type',
                    message: '该接口只接受 application/json 请求',
                });
            }
            return submitAssignment(id, request, deps);
        }
        if (segments.length > 3)
            return json(404, { error: 'not_found' });
        if (method === 'GET') {
            const assignment = deps.store.getAssignment(id);
            return assignment === null ? json(404, { error: 'not_found' }) : json(200, assignment);
        }
        if (method === 'PATCH')
            return updateAssignment(id, request, deps);
        if (method === 'DELETE') {
            const removed = deps.store.deleteAssignment(id);
            return removed ? json(200, { ok: true, id }) : json(404, { error: 'not_found' });
        }
        return json(405, { error: 'method_not_allowed' });
    }
    return json(404, { error: 'not_found' });
}
async function questionAssignment(id, deps) {
    const assignment = deps.store.getAssignment(id);
    if (assignment === null)
        return json(404, { error: 'not_found' });
    if (deps.assignments === undefined || deps.assignments === null) {
        return json(503, {
            error: 'chaoxing_not_configured',
            message: '学习通服务未初始化，无法获取题目。',
        });
    }
    const result = await deps.assignments.questions(assignment);
    if (result.ok)
        return json(200, result);
    const status = result.code === 'busy' ? 409 : result.code === 'missing_target' ? 400 : 502;
    return json(status, { error: result.code, message: result.message });
}
async function saveDraft(id, request, deps) {
    const assignment = deps.store.getAssignment(id);
    if (assignment === null)
        return json(404, { error: 'not_found' });
    if (deps.assignmentsDraft === undefined || deps.assignmentsDraft === null) {
        return json(503, {
            error: 'chaoxing_not_configured',
            message: '学习通服务未初始化，无法保存草稿。',
        });
    }
    if (!isRecord(request.body))
        return json(400, { error: 'invalid_body' });
    if (request.body.confirm !== true) {
        return json(400, {
            error: 'confirmation_required',
            message: '保存草稿需要显式确认（confirm=true）',
        });
    }
    const parsed = parseAnswersBody(request);
    if (!parsed.ok)
        return parsed.response;
    const result = await deps.assignmentsDraft.save(assignment, parsed.answers);
    if (result.ok)
        return json(200, result);
    const status = result.code === 'busy'
        ? 409
        : result.code === 'missing_target' ||
            result.code === 'no_answers' ||
            result.code === 'invalid_answers' ||
            result.code === 'not_savable'
            ? 400
            : 502;
    return json(status, { error: result.code, message: result.message });
}
async function submitAssignment(id, request, deps) {
    const assignment = deps.store.getAssignment(id);
    if (assignment === null)
        return json(404, { error: 'not_found' });
    if (deps.assignmentsSubmit === undefined || deps.assignmentsSubmit === null) {
        return json(503, {
            error: 'chaoxing_not_configured',
            message: '学习通服务未初始化，无法正式提交。',
        });
    }
    if (!isRecord(request.body))
        return json(400, { error: 'invalid_body' });
    if (request.body.confirm !== true) {
        return json(400, {
            error: 'confirmation_required',
            message: '正式提交需要显式确认（confirm=true）',
        });
    }
    const parsed = parseAnswersBody(request);
    if (!parsed.ok)
        return parsed.response;
    const result = await deps.assignmentsSubmit.submit(assignment, parsed.answers);
    if (result.ok)
        return json(200, result);
    const status = result.code === 'busy'
        ? 409
        : result.code === 'missing_target' ||
            result.code === 'no_answers' ||
            result.code === 'invalid_answers' ||
            result.code === 'incomplete' ||
            result.code === 'not_submittable'
            ? 400
            : 502;
    return json(status, {
        error: result.code,
        message: result.message,
        ...(result.issues === undefined ? {} : { issues: result.issues }),
    });
}
/** 草稿保存与正式提交共用同一套 answers 请求体校验。 */
function parseAnswersBody(request) {
    if (!isRecord(request.body)) {
        return { ok: false, response: json(400, { error: 'invalid_body' }) };
    }
    const rawAnswers = request.body.answers;
    if (!Array.isArray(rawAnswers) || rawAnswers.length === 0) {
        return {
            ok: false,
            response: json(400, { error: 'answers_required', message: 'answers 不能为空' }),
        };
    }
    const answers = [];
    for (const raw of rawAnswers) {
        if (!isRecord(raw)) {
            return { ok: false, response: json(400, { error: 'invalid_answer' }) };
        }
        const questionId = asString(raw.questionId)?.trim() ?? '';
        const answer = asString(raw.answer);
        if (questionId === '' || answer === null) {
            return {
                ok: false,
                response: json(400, {
                    error: 'invalid_answer',
                    message: '每项需要 questionId 与 answer',
                }),
            };
        }
        const rawIndex = raw.index;
        if (rawIndex !== undefined && rawIndex !== null && typeof rawIndex !== 'number') {
            return {
                ok: false,
                response: json(400, {
                    error: 'invalid_answer',
                    message: 'index 必须是数字或 null',
                }),
            };
        }
        answers.push({
            questionId,
            index: typeof rawIndex === 'number' ? rawIndex : null,
            answer,
        });
    }
    return { ok: true, answers };
}
function listAssignments(request, deps) {
    const filter = {};
    const statusParam = request.query.get('status');
    if (statusParam !== null && statusParam !== '' && statusParam !== 'all') {
        const status = parseStatus(statusParam);
        if (status === null)
            return json(400, { error: 'invalid_status' });
        filter.status = status;
    }
    const courseParam = request.query.get('courseId');
    if (courseParam !== null && courseParam !== '')
        filter.courseId = courseParam;
    const keywordParam = request.query.get('keyword');
    if (keywordParam !== null && keywordParam !== '')
        filter.keyword = keywordParam;
    const limitParam = request.query.get('limit');
    if (limitParam !== null && limitParam !== '') {
        const limit = Number(limitParam);
        if (!Number.isInteger(limit) || limit <= 0)
            return json(400, { error: 'invalid_limit' });
        filter.limit = Math.min(limit, MAX_LIMIT);
    }
    return json(200, { assignments: deps.store.listAssignments(filter) });
}
function updateAssignment(id, request, deps) {
    if (!isRecord(request.body)) {
        return json(400, { error: 'body_required' });
    }
    const body = request.body;
    // 先确认存在，避免 PATCH 不存在的 id 被当成「无字段变更」而静默成功。
    const existing = deps.store.getAssignment(id);
    if (existing === null)
        return json(404, { error: 'not_found' });
    const patch = {};
    // 校验策略统一：字段一旦出现，就必须是合法值或明确的「清空」。
    if ('title' in body) {
        const title = asString(body.title)?.trim() ?? '';
        if (title === '')
            return json(400, { error: 'title_required' });
        patch.title = title;
    }
    if ('detail' in body) {
        if (body.detail === null || body.detail === undefined) {
            patch.detail = null;
        }
        else {
            const detail = asString(body.detail);
            if (detail === null)
                return json(400, { error: 'invalid_detail' });
            patch.detail = detail === '' ? null : detail;
        }
    }
    if ('priority' in body) {
        if (body.priority === null) {
            patch.priority = null;
        }
        else {
            const priority = parsePriority(body.priority);
            if (priority === null)
                return json(400, { error: 'invalid_priority' });
            patch.priority = priority;
        }
    }
    if ('needsReview' in body) {
        if (typeof body.needsReview !== 'boolean')
            return json(400, { error: 'invalid_needs_review' });
        patch.needsReview = body.needsReview;
    }
    if ('dueAt' in body) {
        const due = parseDueInput(body.dueAt, deps.timeZone);
        if (due === 'invalid')
            return json(400, { error: 'invalid_due_at' });
        patch.dueAt = due;
    }
    if ('status' in body) {
        const status = parseStatus(body.status);
        if (status === null)
            return json(400, { error: 'invalid_status' });
        patch.status = status;
    }
    // 一个字段都没认出来就返回 400，而不是 200。
    if (Object.keys(patch).length === 0) {
        return json(400, {
            error: 'no_known_fields',
            accepted: ['title', 'detail', 'dueAt', 'status', 'priority', 'needsReview'],
        });
    }
    const updated = deps.store.updateAssignment(id, patch);
    return updated === null ? json(404, { error: 'not_found' }) : json(200, updated);
}
export function createStatusTracker(now = () => new Date()) {
    const errors = [];
    let login = { kind: 'unknown' };
    let credentialSource = 'none';
    return {
        recordError(source, message) {
            errors.push({ at: now().toISOString(), source, message });
            // 只保留最近若干条：面板是排障入口，不是日志系统。
            if (errors.length > MAX_ERRORS)
                errors.splice(0, errors.length - MAX_ERRORS);
        },
        recordLogin(state) {
            login = state;
        },
        setCredentialSource(source) {
            credentialSource = source;
        },
        snapshot(options) {
            return {
                recentErrors: [...errors].reverse(),
                credentialSource,
                login,
                now: toIsoWithOffset(now(), options.timeZone),
            };
        },
    };
}
/** 把学习通登录错误映射成面板能读懂的状态。 */
export function loginStateFromError(kind, message, at = new Date()) {
    const stamp = at.toISOString();
    if (kind === 'verification')
        return { kind: 'verification', at: stamp, message };
    if (kind === 'auth')
        return { kind: 'auth', at: stamp, message };
    if (kind === 'network' || kind === 'http')
        return { kind: 'network', at: stamp, message };
    return { kind: 'unknown' };
}
