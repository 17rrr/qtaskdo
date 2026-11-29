import type { SyncFailureReason, SyncResult } from '../sync-result.ts';
import type { ApiDeps, ApiRequest, ApiResponse, SettingsApi, SettingsView } from './api-types.ts';
import { asString, isRecord, json } from './api-helpers.ts';

const syncFailureMessages: Record<SyncFailureReason, string> = {
  auth: '同步失败：学习通登录已失效，请检查账号后重新登录。',
  verification: '同步失败：学习通要求完成验证，请先到学习通网页处理。',
  network: '同步失败：无法连接学习通，请检查网络。',
  upstream: '同步失败：学习通服务未能返回可用的作业列表。',
  parse: '同步失败：无法识别学习通返回的作业页面。',
  internal: '同步失败：处理或写入本地作业时发生错误。',
};

export async function syncNow(deps: ApiDeps): Promise<ApiResponse> {
  if (!deps.sync) return json(503, {
    ok: false, status: 'failed', error: 'chaoxing_not_configured', message: '学习通同步服务未初始化。',
  });
  let result: SyncResult | null;
  try {
    result = await deps.sync();
  } catch {
    // 同步依赖意外拒绝时也要遵守同一契约，不向客户端暴露原始异常。
    result = { status: 'failed', reason: 'internal' };
  }
  if (result === null) return json(409, {
    ok: false, status: 'failed', error: 'chaoxing_not_configured',
    message: '还没配置学习通账号，请先在设置里填写账号密码',
  });

  // 保留成功响应的 ok 和计数。学习通登录失效并非面板口令错误，不能回 401。
  switch (result.status) {
    case 'success': return json(200, { ok: true, ...result });
    case 'cancelled': return json(409, {
      ok: false, status: 'cancelled', error: 'sync_cancelled', message: '同步已取消：原会话已停止或已切换。',
    });
    case 'failed': return json(result.reason === 'internal' ? 500 : 502, {
      ok: false, status: 'failed', error: 'sync_failed', reason: result.reason, message: syncFailureMessages[result.reason],
    });
  }
}

/** HTTP 出口按公开字段构造响应；结构类型不会在运行时剔除额外属性。 */
export function readSettingsView(settings: SettingsApi): SettingsView {
  const { source, locked, configured, usernameMasked, fid, path } = settings.read();
  return { source, locked, configured, usernameMasked, fid, path };
}

export async function saveSettings(
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> {
  if (deps.settings === undefined || deps.settings === null) {
    return json(503, { error: 'settings_unavailable' });
  }
  if (!isRecord(request.body)) return json(400, { error: 'invalid_body' });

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
  return json(200, { ok: true, settings: readSettingsView(deps.settings) });
}

