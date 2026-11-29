import { assignmentView, UNCONFIGURED_WRITE } from "./assignment-view.js";
import { asString, isRecord, json, MAX_LIMIT, parseAnswersBody, parseDueInput, parsePriority, parseStatus, } from "./api-helpers.js";
const BATCH_ACTIONS = ['done', 'dismiss', 'delete'];
export function batchAssignments(request, deps) {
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
export async function questionAssignment(id, deps) {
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
export async function previewDraft(id, deps) {
    const assignment = deps.store.getAssignment(id);
    if (assignment === null)
        return json(404, { error: 'not_found' });
    const service = deps.assignmentsDraft;
    if (!service) {
        return json(503, { error: 'chaoxing_not_configured', message: '请先配置学习通账号，再读取草稿。' });
    }
    const result = await service.preview(assignment);
    if (result.ok)
        return json(200, result);
    const status = result.code === 'upstream' ? 502 : result.code === 'missing_target' ? 400 : 409;
    return json(status, { error: result.code, message: result.message });
}
export async function saveDraft(id, request, deps) {
    const assignment = deps.store.getAssignment(id);
    if (assignment === null)
        return json(404, { error: 'not_found' });
    if (deps.assignmentsDraft === undefined || deps.assignmentsDraft === null) {
        return json(503, {
            error: UNCONFIGURED_WRITE.code, message: UNCONFIGURED_WRITE.message,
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
export async function submitAssignment(id, request, deps) {
    const assignment = deps.store.getAssignment(id);
    if (assignment === null)
        return json(404, { error: 'not_found' });
    // confirm=true 只说明请求体里的业务确认；正式提交还必须来自已验证的 UI 代理。
    // 这个门放在 qtaskdo HTTP 服务端，绕过 DSH 代理也必须显式提供界面标记。
    if (!request.uiConfirmed) {
        return json(403, {
            error: 'ui_confirmation_required',
            message: '正式提交只能由界面确认请求发起',
        });
    }
    if (deps.assignmentsSubmit === undefined || deps.assignmentsSubmit === null) {
        return json(503, {
            error: UNCONFIGURED_WRITE.code, message: UNCONFIGURED_WRITE.message,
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
export function listAssignments(request, deps) {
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
    return json(200, { assignments: deps.store.listAssignments(filter).map((row) => assignmentView(row, deps)) });
}
export function getAssignment(id, deps) {
    const assignment = deps.store.getAssignment(id);
    return assignment === null ? json(404, { error: 'not_found' }) : json(200, assignmentView(assignment, deps));
}
export function deleteAssignment(id, deps) {
    const removed = deps.store.deleteAssignment(id);
    return removed ? json(200, { ok: true, id }) : json(404, { error: 'not_found' });
}
export function updateAssignment(id, request, deps) {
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
    return updated === null ? json(404, { error: 'not_found' }) : json(200, assignmentView(updated, deps));
}
