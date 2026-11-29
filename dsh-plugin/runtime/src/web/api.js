import { batchAssignments, deleteAssignment, getAssignment, listAssignments, previewDraft, questionAssignment, saveDraft, submitAssignment, updateAssignment } from "./api-assignments.js";
import { isJsonRequest, json, unsupportedMediaType } from "./api-helpers.js";
import { readSettingsView, saveSettings, syncNow } from "./api-settings.js";
export { createStatusTracker, loginStateFromError } from "./status.js";
/**
 * 面板 JSON API 的路由与处理。
 *
 * 路由只负责分派：作业资源在 `api-assignments.ts`，设置/同步在
 * `api-settings.ts`，公共输入校验在 `api-helpers.ts`，运行状态在 `status.ts`。
 * 业务规则不再堆在一个 god file 里。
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
            return json(200, readSettingsView(deps.settings));
        }
        if (method === 'PUT') {
            if (!isJsonRequest(request))
                return unsupportedMediaType();
            return saveSettings(request, deps);
        }
        return json(405, { error: 'method_not_allowed' });
    }
    if (resource !== 'assignments')
        return json(404, { error: 'not_found' });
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
    // 同一份学习通草稿：GET 只读取，POST 才会校验确认并保存。
    if (segments[3] === 'draft') {
        if (segments.length > 4)
            return json(404, { error: 'not_found' });
        if (method === 'GET')
            return previewDraft(id, deps);
        if (method !== 'POST')
            return json(405, { error: 'method_not_allowed' });
        if (!isJsonRequest(request))
            return unsupportedMediaType();
        return saveDraft(id, request, deps);
    }
    // POST /api/assignments/:id/submit：人工确认后正式提交（pyFlag=3，不可撤回）
    if (segments[3] === 'submit') {
        if (segments.length > 4)
            return json(404, { error: 'not_found' });
        if (method !== 'POST')
            return json(405, { error: 'method_not_allowed' });
        if (!isJsonRequest(request))
            return unsupportedMediaType();
        return submitAssignment(id, request, deps);
    }
    if (segments.length > 3)
        return json(404, { error: 'not_found' });
    if (method === 'GET')
        return getAssignment(id, deps);
    if (method === 'PATCH')
        return updateAssignment(id, request, deps);
    if (method === 'DELETE')
        return deleteAssignment(id, deps);
    return json(405, { error: 'method_not_allowed' });
}
