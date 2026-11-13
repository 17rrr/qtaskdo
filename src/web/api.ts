import type { DraftSubmissionService } from '../assignments/draft-service.ts';
import type { SubmissionAnswer } from '../assignments/submission-answers.ts';
import type { SubmitSubmissionService } from '../assignments/submit-service.ts';
import type { AssignmentQuestionService } from '../assignments/service.ts';
import type { AssignmentFilter, Store } from '../store/index.ts';
import {
  ASSIGNMENT_PRIORITIES,
  ASSIGNMENT_STATUSES,
  type AssignmentPriority,
  type AssignmentStatus,
} from '../domain.ts';
import { parseIso, toIsoWithOffset } from '../time.ts';

/**
 * 面板 JSON API 的路由与处理。
 *
 * 这一层只做三件事：解析请求 → 调用 store / 作业服务 → 序列化响应。
 * 业务规则（同步去重、答案校验、提交时机）都不在这里。
 *
 * 契约：
 *   GET    /api/assignments               列表，支持 status / courseId / keyword / limit
 *   GET    /api/assignments/:id           读取单条
 *   PATCH  /api/assignments/:id           局部更新（标题/详情/截止/优先级/状态）
 *   DELETE /api/assignments/:id           删除
 *   GET    /api/assignments/:id/questions 只取题目（答案由外部 agent 生成）
 *   POST   /api/assignments/:id/draft     人工确认后保存学习通草稿（tempSave=true）
 *   POST   /api/assignments/:id/submit    人工确认后正式提交（pyFlag=3）
 *   GET    /api/status                    运行状态
 *
 * 约定：写操作返回更新后的对象，前端不必重取。
 */

export interface ApiRequest {
  method: string;
  /** 已去掉查询串的路径，如 `/api/assignments/3` */
  path: string;
  /** 查询参数（已解码） */
  query: URLSearchParams;
  /** 已解析的 JSON 体；无体或解析失败为 undefined */
  body: unknown;
  /** 原始 Content-Type；有副作用的接口要求 application/json */
  contentType: string | null;
}

export interface ApiResponse {
  status: number;
  /** JSON 响应体；静态资源走 null 由上层处理 */
  json: unknown;
}

/** 运行状态快照，供面板展示服务是否正常。 */
export interface RuntimeStatus {
  /** 最近错误（学习通 / HTTP 分类） */
  recentErrors: Array<{ at: string; source: string; message: string }>;
  /** 学习通凭据来源：env / settings / none；none 表示还没配置账号 */
  credentialSource: CredentialSource;
  /** 当前登录状态，供面板显示可读文案 */
  login: LoginState;
  /** 当前时间 */
  now: string;
}

/** 凭据来源。`.env` 优先于面板保存的设置。 */
export type CredentialSource = 'env' | 'settings' | 'none';

/**
 * 登录状态。
 *
 * qtaskdo 只是 agent 与学习通之间的通信层，所以「没配账号」是一种正常状态，
 * 不是启动错误；面板据此显示配置引导。
 */
export type LoginState =
  | { kind: 'unconfigured' }
  | { kind: 'unknown' }
  | { kind: 'ok'; at: string }
  | { kind: 'auth'; at: string; message: string }
  | { kind: 'verification'; at: string; message: string }
  | { kind: 'network'; at: string; message: string };

export interface ApiDeps {
  store: Store;
  timeZone: string;
  /** 读取当前运行状态；由 main 提供，面板每轮轮询 */
  status: () => RuntimeStatus;
  /** 取题服务（qtaskdo 不生成答案，答案由外部 agent 生成） */
  assignments?: AssignmentQuestionService | null;
  /** 人工确认后保存到学习通草稿 */
  assignmentsDraft?: DraftSubmissionService | null;
  /** 人工确认后正式提交到学习通 */
  assignmentsSubmit?: SubmitSubmissionService | null;
  /** 立即跑一轮学习通同步；未配置凭据时返回 null */
  sync?: () => Promise<SyncSummary | null>;
  /** 学习通账号设置；未接线时 settings 路由返回 503 */
  settings?: SettingsApi | null;
}

/** 一轮同步的结果，直接回给面板。 */
export interface SyncSummary {
  ok: boolean;
  inserted: number;
  updated: number;
  skipped: number;
  ignored: number;
}

/** 设置读写接口。密码永不通过这里返回。 */
export interface SettingsApi {
  read(): SettingsView;
  save(input: {
    username: string;
    password: string;
    fid: string | null;
  }): Promise<{ ok: true } | { ok: false; message: string }>;
}

export interface SettingsView {
  /** 凭据来源：.env / 面板设置 / 未配置 */
  source: CredentialSource;
  /** `.env` 已给账号时面板只读 */
  locked: boolean;
  configured: boolean;
  username: string | null;
  /** 脱敏账号 */
  usernameMasked: string | null;
  fid: string | null;
  /** 凭据文件路径，供排障展示 */
  path: string;
}

const MAX_LIMIT = 500;
const MAX_ERRORS = 20;

function json(status: number, body: unknown): ApiResponse {
  return { status, json: body };
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** 有副作用的接口要求 JSON：跨站表单发不出这个 Content-Type。 */
function isJsonRequest(request: ApiRequest): boolean {
  return (request.contentType ?? '').toLowerCase().startsWith('application/json');
}

function unsupportedMediaType(): ApiResponse {
  return json(415, {
    error: 'unsupported_media_type',
    message: '该接口只接受 application/json 请求',
  });
}

async function syncNow(deps: ApiDeps): Promise<ApiResponse> {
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

async function saveSettings(request: ApiRequest, deps: ApiDeps): Promise<ApiResponse> {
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
  return json(200, { ok: true, settings: deps.settings.read() });
}

const BATCH_ACTIONS = ['done', 'dismiss', 'delete'] as const;
type BatchAction = (typeof BATCH_ACTIONS)[number];

/**
 * 批量操作：逐条处理，不因一条失败中断整批。
 *
 * 删除只删本地记录，不动学习通；面板必须把这点说清楚，
 * 所以响应里单独回一句 note。
 */
function batchAssignments(request: ApiRequest, deps: ApiDeps): ApiResponse {
  if (!isRecord(request.body)) return json(400, { error: 'invalid_body' });

  const action = asString(request.body.action);
  if (action === null || !(BATCH_ACTIONS as readonly string[]).includes(action)) {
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

  const ids: number[] = [];
  for (const raw of idsRaw) {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
      return json(400, { error: 'invalid_ids', message: 'ids 只能包含正整数' });
    }
    ids.push(raw);
  }

  const succeeded: number[] = [];
  const failed: Array<{ id: number; message: string }> = [];
  for (const id of ids) {
    try {
      if (action === 'delete') {
        if (deps.store.deleteAssignment(id)) succeeded.push(id);
        else failed.push({ id, message: '作业不存在' });
        continue;
      }
      const patch = action === 'done' ? { status: 'done' as const } : { status: 'dismissed' as const };
      const updated = deps.store.updateAssignment(id, patch);
      if (updated === null) failed.push({ id, message: '作业不存在' });
      else succeeded.push(id);
    } catch (error) {
      failed.push({ id, message: error instanceof Error ? error.message : String(error) });
    }
  }

  return json(200, {
    ok: failed.length === 0,
    action: action as BatchAction,
    succeeded,
    failed,
    note:
      action === 'delete'
        ? '只删除了本地记录，学习通上的作业不受影响'
        : '只改了本地状态，学习通上的作业不受影响',
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStatus(raw: unknown): AssignmentStatus | null {
  if (typeof raw !== 'string') return null;
  return (ASSIGNMENT_STATUSES as readonly string[]).includes(raw)
    ? (raw as AssignmentStatus)
    : null;
}

function parsePriority(raw: unknown): AssignmentPriority | null {
  if (typeof raw !== 'string') return null;
  return (ASSIGNMENT_PRIORITIES as readonly string[]).includes(raw)
    ? (raw as AssignmentPriority)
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
function parseDueInput(raw: unknown, timeZone: string): string | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  const text = asString(raw);
  if (text === null) return 'invalid';
  if (text.trim() === '') return null;
  const parsed = parseIso(text, timeZone);
  if (parsed === null) return 'invalid';
  return toIsoWithOffset(parsed, timeZone);
}

/**
 * 路由入口：把请求分派到具体处理函数。
 *
 * 返回 `ApiResponse | Promise<ApiResponse>`：列表/更新/删除是同步的，
 * 学习通答题/草稿/提交需要等上游，所以这几条返回 Promise。
 */
export function handleApiRequest(
  request: ApiRequest,
  deps: ApiDeps,
): ApiResponse | Promise<ApiResponse> {
  const { path, method } = request;
  const segments = path.split('/').filter((s) => s !== '');

  // 所有 /api/* 都要求 segments[0] === 'api'
  if (segments[0] !== 'api') return json(404, { error: 'not_found' });

  const resource = segments[1];
  const idPart = segments[2];

  if (resource === 'status' && method === 'GET') {
    return json(200, deps.status());
  }

  // POST /api/sync：立即跑一轮学习通同步，不等轮询周期
  if (resource === 'sync') {
    if (segments.length > 2) return json(404, { error: 'not_found' });
    if (method !== 'POST') return json(405, { error: 'method_not_allowed' });
    if (!isJsonRequest(request)) return unsupportedMediaType();
    return syncNow(deps);
  }

  // GET/PUT /api/settings：学习通账号设置（密码永不返回）
  if (resource === 'settings') {
    if (segments.length > 2) return json(404, { error: 'not_found' });
    if (method === 'GET') {
      if (deps.settings === undefined || deps.settings === null) {
        return json(503, { error: 'settings_unavailable' });
      }
      return json(200, deps.settings.read());
    }
    if (method === 'PUT') {
      if (!isJsonRequest(request)) return unsupportedMediaType();
      return saveSettings(request, deps);
    }
    return json(405, { error: 'method_not_allowed' });
  }

  if (resource === 'assignments') {
    if (idPart === undefined) {
      if (method === 'GET') return listAssignments(request, deps);
      return json(405, { error: 'method_not_allowed' });
    }

    // POST /api/assignments/batch：批量完成/忽略/删除本地记录
    if (idPart === 'batch') {
      if (segments.length > 3) return json(404, { error: 'not_found' });
      if (method !== 'POST') return json(405, { error: 'method_not_allowed' });
      if (!isJsonRequest(request)) return unsupportedMediaType();
      return batchAssignments(request, deps);
    }

    const id = Number(idPart);
    if (!Number.isInteger(id) || id <= 0) return json(400, { error: 'invalid_id' });

    // GET /api/assignments/:id/questions：只取题目，答案由外部 agent 自己生成
    if (segments[3] === 'questions') {
      if (segments.length > 4) return json(404, { error: 'not_found' });
      if (method !== 'GET') return json(405, { error: 'method_not_allowed' });
      return questionAssignment(id, deps);
    }

    // POST /api/assignments/:id/draft：人工确认后保存到学习通草稿（tempSave=true）
    if (segments[3] === 'draft') {
      if (segments.length > 4) return json(404, { error: 'not_found' });
      if (method !== 'POST') return json(405, { error: 'method_not_allowed' });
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
      if (segments.length > 4) return json(404, { error: 'not_found' });
      if (method !== 'POST') return json(405, { error: 'method_not_allowed' });
      if (!(request.contentType ?? '').toLowerCase().startsWith('application/json')) {
        return json(415, {
          error: 'unsupported_media_type',
          message: '该接口只接受 application/json 请求',
        });
      }
      return submitAssignment(id, request, deps);
    }
    if (segments.length > 3) return json(404, { error: 'not_found' });

    if (method === 'GET') {
      const assignment = deps.store.getAssignment(id);
      return assignment === null ? json(404, { error: 'not_found' }) : json(200, assignment);
    }
    if (method === 'PATCH') return updateAssignment(id, request, deps);
    if (method === 'DELETE') {
      const removed = deps.store.deleteAssignment(id);
      return removed ? json(200, { ok: true, id }) : json(404, { error: 'not_found' });
    }
    return json(405, { error: 'method_not_allowed' });
  }

  return json(404, { error: 'not_found' });
}

async function questionAssignment(id: number, deps: ApiDeps): Promise<ApiResponse> {
  const assignment = deps.store.getAssignment(id);
  if (assignment === null) return json(404, { error: 'not_found' });

  if (deps.assignments === undefined || deps.assignments === null) {
    return json(503, {
      error: 'chaoxing_not_configured',
      message: '学习通服务未初始化，无法获取题目。',
    });
  }

  const result = await deps.assignments.questions(assignment);
  if (result.ok) return json(200, result);

  const status =
    result.code === 'busy' ? 409 : result.code === 'missing_target' ? 400 : 502;
  return json(status, { error: result.code, message: result.message });
}

async function saveDraft(
  id: number,
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> {
  const assignment = deps.store.getAssignment(id);
  if (assignment === null) return json(404, { error: 'not_found' });

  if (deps.assignmentsDraft === undefined || deps.assignmentsDraft === null) {
    return json(503, {
      error: 'chaoxing_not_configured',
      message: '学习通服务未初始化，无法保存草稿。',
    });
  }

  if (!isRecord(request.body)) return json(400, { error: 'invalid_body' });
  if (request.body.confirm !== true) {
    return json(400, {
      error: 'confirmation_required',
      message: '保存草稿需要显式确认（confirm=true）',
    });
  }

  const parsed = parseAnswersBody(request);
  if (!parsed.ok) return parsed.response;

  const result = await deps.assignmentsDraft.save(assignment, parsed.answers);
  if (result.ok) return json(200, result);

  const status =
    result.code === 'busy'
      ? 409
      : result.code === 'missing_target' ||
          result.code === 'no_answers' ||
          result.code === 'invalid_answers' ||
          result.code === 'not_savable'
        ? 400
        : 502;
  return json(status, { error: result.code, message: result.message });
}

async function submitAssignment(
  id: number,
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> {
  const assignment = deps.store.getAssignment(id);
  if (assignment === null) return json(404, { error: 'not_found' });

  if (deps.assignmentsSubmit === undefined || deps.assignmentsSubmit === null) {
    return json(503, {
      error: 'chaoxing_not_configured',
      message: '学习通服务未初始化，无法正式提交。',
    });
  }

  if (!isRecord(request.body)) return json(400, { error: 'invalid_body' });
  if (request.body.confirm !== true) {
    return json(400, {
      error: 'confirmation_required',
      message: '正式提交需要显式确认（confirm=true）',
    });
  }

  const parsed = parseAnswersBody(request);
  if (!parsed.ok) return parsed.response;

  const result = await deps.assignmentsSubmit.submit(assignment, parsed.answers);
  if (result.ok) return json(200, result);

  const status =
    result.code === 'busy'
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

type ParsedAnswers =
  | { ok: true; answers: SubmissionAnswer[] }
  | { ok: false; response: ApiResponse };

/** 草稿保存与正式提交共用同一套 answers 请求体校验。 */
function parseAnswersBody(request: ApiRequest): ParsedAnswers {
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

  const answers: SubmissionAnswer[] = [];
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

function listAssignments(request: ApiRequest, deps: ApiDeps): ApiResponse {
  const filter: AssignmentFilter = {};

  const statusParam = request.query.get('status');
  if (statusParam !== null && statusParam !== '' && statusParam !== 'all') {
    const status = parseStatus(statusParam);
    if (status === null) return json(400, { error: 'invalid_status' });
    filter.status = status;
  }

  const courseParam = request.query.get('courseId');
  if (courseParam !== null && courseParam !== '') filter.courseId = courseParam;

  const keywordParam = request.query.get('keyword');
  if (keywordParam !== null && keywordParam !== '') filter.keyword = keywordParam;

  const limitParam = request.query.get('limit');
  if (limitParam !== null && limitParam !== '') {
    const limit = Number(limitParam);
    if (!Number.isInteger(limit) || limit <= 0) return json(400, { error: 'invalid_limit' });
    filter.limit = Math.min(limit, MAX_LIMIT);
  }

  return json(200, { assignments: deps.store.listAssignments(filter) });
}

function updateAssignment(id: number, request: ApiRequest, deps: ApiDeps): ApiResponse {
  if (!isRecord(request.body)) {
    return json(400, { error: 'body_required' });
  }
  const body = request.body;

  // 先确认存在，避免 PATCH 不存在的 id 被当成「无字段变更」而静默成功。
  const existing = deps.store.getAssignment(id);
  if (existing === null) return json(404, { error: 'not_found' });

  const patch: Parameters<Store['updateAssignment']>[1] = {};

  // 校验策略统一：字段一旦出现，就必须是合法值或明确的「清空」。
  if ('title' in body) {
    const title = asString(body.title)?.trim() ?? '';
    if (title === '') return json(400, { error: 'title_required' });
    patch.title = title;
  }

  if ('detail' in body) {
    if (body.detail === null || body.detail === undefined) {
      patch.detail = null;
    } else {
      const detail = asString(body.detail);
      if (detail === null) return json(400, { error: 'invalid_detail' });
      patch.detail = detail === '' ? null : detail;
    }
  }

  if ('priority' in body) {
    if (body.priority === null) {
      patch.priority = null;
    } else {
      const priority = parsePriority(body.priority);
      if (priority === null) return json(400, { error: 'invalid_priority' });
      patch.priority = priority;
    }
  }

  if ('needsReview' in body) {
    if (typeof body.needsReview !== 'boolean') return json(400, { error: 'invalid_needs_review' });
    patch.needsReview = body.needsReview;
  }

  if ('dueAt' in body) {
    const due = parseDueInput(body.dueAt, deps.timeZone);
    if (due === 'invalid') return json(400, { error: 'invalid_due_at' });
    patch.dueAt = due;
  }

  if ('status' in body) {
    const status = parseStatus(body.status);
    if (status === null) return json(400, { error: 'invalid_status' });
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

/**
 * 运行状态收集器。
 *
 * 面板需要看到服务是否在报错，但业务模块不该反向依赖面板。
 * 用一个小对象收集事件，由 main 在接线时往里写，API 只读快照。
 */
export interface StatusTracker {
  recordError(source: string, message: string): void;
  /** 记一次登录结果；成功后清掉之前的失败状态。 */
  recordLogin(state: LoginState): void;
  /** 记一次凭据来源（env / settings / none）。 */
  setCredentialSource(source: CredentialSource): void;
  snapshot(options: { timeZone: string }): RuntimeStatus;
}

export function createStatusTracker(now: () => Date = () => new Date()): StatusTracker {
  const errors: Array<{ at: string; source: string; message: string }> = [];
  let login: LoginState = { kind: 'unknown' };
  let credentialSource: CredentialSource = 'none';

  return {
    recordError(source: string, message: string): void {
      errors.push({ at: now().toISOString(), source, message });
      // 只保留最近若干条：面板是排障入口，不是日志系统。
      if (errors.length > MAX_ERRORS) errors.splice(0, errors.length - MAX_ERRORS);
    },
    recordLogin(state: LoginState): void {
      login = state;
    },
    setCredentialSource(source: CredentialSource): void {
      credentialSource = source;
    },
    snapshot(options): RuntimeStatus {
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
export function loginStateFromError(
  kind: string,
  message: string,
  at: Date = new Date(),
): LoginState {
  const stamp = at.toISOString();
  if (kind === 'verification') return { kind: 'verification', at: stamp, message };
  if (kind === 'auth') return { kind: 'auth', at: stamp, message };
  if (kind === 'network' || kind === 'http') return { kind: 'network', at: stamp, message };
  return { kind: 'unknown' };
}
