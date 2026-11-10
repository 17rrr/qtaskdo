import type { DraftSubmissionService } from '../assignments/draft-service.ts';
import type { SubmissionAnswer } from '../assignments/submission-answers.ts';
import type { SubmitSubmissionService } from '../assignments/submit-service.ts';
import type { AssignmentAnswerService } from '../assignments/service.ts';
import type { Store, TodoFilter } from '../store/index.ts';
import { TODO_PRIORITIES, TODO_STATUSES, type TodoPriority, type TodoStatus } from '../domain.ts';
import { parseIso, toIsoWithOffset } from '../time.ts';

/**
 * 面板 JSON API 的路由与处理。
 *
 * 这一层只做三件事：解析请求 → 调用 store / 作业服务 → 序列化响应。
 * 业务规则（同步去重、答案校验、提交时机）都不在这里。
 *
 * 契约：
 *   GET    /api/todos               列表，支持 status / courseId / keyword / limit
 *   POST   /api/todos               新增（手工补录）
 *   GET    /api/todos/:id           读取单条
 *   PATCH  /api/todos/:id           局部更新（标题/详情/截止/优先级/状态）
 *   DELETE /api/todos/:id           删除
 *   GET    /api/todos/:id/questions 只取题目，不调用服务端 AI（模式 B）
 *   POST   /api/todos/:id/answers   学习通抓题 + AI 答案草稿（只读，不提交）
 *   POST   /api/todos/:id/draft     人工确认后保存学习通草稿（tempSave=true）
 *   POST   /api/todos/:id/submit    人工确认后正式提交学习通作业（pyFlag=3）
 *   GET    /api/status              运行状态
 *
 * 约定：所有写操作返回更新后的对象，前端不必重取。
 */

export interface ApiRequest {
  method: string;
  /** 已去掉查询串的路径，如 `/api/todos/3` */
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
  /** 最近错误（AI / 学习通 / HTTP 分类） */
  recentErrors: Array<{ at: string; source: string; message: string }>;
  /** AI 是否启用 */
  aiEnabled: boolean;
  /** 学习通作业同步是否启用 */
  chaoxingEnabled: boolean;
  /** 当前时间 */
  now: string;
}

export interface ApiDeps {
  store: Store;
  timeZone: string;
  /** 读取当前运行状态；由 main 提供，面板每轮轮询 */
  status: () => RuntimeStatus;
  /**
   * 学习通 AI 答题服务；null 表示未配置学习通账号，面板会提示先配置。
   * 可选是为了让只关心待办 CRUD 的测试不必构造整套学习通依赖。
   */
  assignments?: AssignmentAnswerService | null;
  /** 人工确认后保存到学习通草稿；null 表示未配置学习通账号 */
  assignmentsDraft?: DraftSubmissionService | null;
  /** 人工确认后正式提交到学习通；null 表示未配置学习通账号 */
  assignmentsSubmit?: SubmitSubmissionService | null;
}

const MAX_LIMIT = 500;
const MAX_ERRORS = 20;

function json(status: number, body: unknown): ApiResponse {
  return { status, json: body };
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 校验并规整状态值。 */
function parseStatus(raw: unknown): TodoStatus | null {
  if (typeof raw !== 'string') return null;
  return (TODO_STATUSES as readonly string[]).includes(raw) ? (raw as TodoStatus) : null;
}

function parsePriority(raw: unknown): TodoPriority | null {
  if (typeof raw !== 'string') return null;
  return (TODO_PRIORITIES as readonly string[]).includes(raw) ? (raw as TodoPriority) : null;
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
 * 返回 `ApiResponse | Promise<ApiResponse>`：待办 CRUD 是同步的（只碰本地 SQLite），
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

  if (resource === 'todos') {
    if (idPart === undefined) {
      if (method === 'GET') return listTodos(request, deps);
      if (method === 'POST') return createTodo(request, deps);
      return json(405, { error: 'method_not_allowed' });
    }

    const id = Number(idPart);
    if (!Number.isInteger(id) || id <= 0) return json(400, { error: 'invalid_id' });

    // GET /api/todos/:id/questions：只取题目，答案由外部 AI/agent 自己生成
    if (segments[3] === 'questions') {
      if (segments.length > 4) return json(404, { error: 'not_found' });
      if (method !== 'GET') return json(405, { error: 'method_not_allowed' });
      return questionTodo(id, deps);
    }

    // POST /api/todos/:id/answers：抓题并生成 AI 答案草稿（只读，不提交）
    if (segments[3] === 'answers') {
      if (segments.length > 4) return json(404, { error: 'not_found' });
      if (method !== 'POST') return json(405, { error: 'method_not_allowed' });
      // 有副作用的接口要求 JSON：跨站表单发不出这个 Content-Type，
      // 而跨站 fetch 会被 CORS 预检拦住，避免任意网页触发学习通/AI 调用。
      if (!(request.contentType ?? '').toLowerCase().startsWith('application/json')) {
        return json(415, {
          error: 'unsupported_media_type',
          message: '该接口只接受 application/json 请求',
        });
      }
      return answerTodo(id, deps);
    }

    // POST /api/todos/:id/draft：人工确认后保存到学习通草稿（tempSave=true）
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

    // POST /api/todos/:id/submit：人工确认后正式提交（pyFlag=3，不可撤回）
    if (segments[3] === 'submit') {
      if (segments.length > 4) return json(404, { error: 'not_found' });
      if (method !== 'POST') return json(405, { error: 'method_not_allowed' });
      if (!(request.contentType ?? '').toLowerCase().startsWith('application/json')) {
        return json(415, {
          error: 'unsupported_media_type',
          message: '该接口只接受 application/json 请求',
        });
      }
      return submitTodo(id, request, deps);
    }
    if (segments.length > 3) return json(404, { error: 'not_found' });

    if (method === 'GET') {
      const todo = deps.store.getTodo(id);
      return todo === null ? json(404, { error: 'not_found' }) : json(200, todo);
    }
    if (method === 'PATCH') return updateTodo(id, request, deps);
    if (method === 'DELETE') {
      const removed = deps.store.deleteTodo(id);
      return removed ? json(200, { ok: true, id }) : json(404, { error: 'not_found' });
    }
    return json(405, { error: 'method_not_allowed' });
  }

  return json(404, { error: 'not_found' });
}

async function questionTodo(id: number, deps: ApiDeps): Promise<ApiResponse> {
  const todo = deps.store.getTodo(id);
  if (todo === null) return json(404, { error: 'not_found' });

  if (deps.assignments === undefined || deps.assignments === null) {
    return json(503, {
      error: 'chaoxing_not_configured',
      message: '未配置学习通账号，无法获取题目；请先配置 CHAOXING_USERNAME / CHAOXING_PASSWORD。',
    });
  }

  const result = await deps.assignments.questions(todo);
  if (result.ok) return json(200, result);

  const status =
    result.code === 'busy'
      ? 409
      : result.code === 'not_chaoxing' || result.code === 'missing_target'
        ? 400
        : 502;
  return json(status, { error: result.code, message: result.message });
}

async function answerTodo(id: number, deps: ApiDeps): Promise<ApiResponse> {
  const todo = deps.store.getTodo(id);
  if (todo === null) return json(404, { error: 'not_found' });

  if (deps.assignments === undefined || deps.assignments === null) {
    return json(503, {
      error: 'chaoxing_not_configured',
      message: '未配置学习通账号，无法获取题目；请先配置 CHAOXING_USERNAME / CHAOXING_PASSWORD。',
    });
  }

  const result = await deps.assignments.answer(todo);
  if (result.ok) return json(200, result);

  const status =
    result.code === 'busy'
      ? 409
      : result.code === 'not_chaoxing' || result.code === 'missing_target'
        ? 400
        : 502;
  return json(status, { error: result.code, message: result.message });
}

async function saveDraft(
  id: number,
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> {
  const todo = deps.store.getTodo(id);
  if (todo === null) return json(404, { error: 'not_found' });

  if (deps.assignmentsDraft === undefined || deps.assignmentsDraft === null) {
    return json(503, {
      error: 'chaoxing_not_configured',
      message: '未配置学习通账号，无法保存草稿。',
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

  const result = await deps.assignmentsDraft.save(todo, parsed.answers);
  if (result.ok) return json(200, result);

  const status =
    result.code === 'busy'
      ? 409
      : result.code === 'not_chaoxing' ||
          result.code === 'missing_target' ||
          result.code === 'no_answers' ||
          result.code === 'invalid_answers' ||
          result.code === 'not_savable'
        ? 400
        : 502;
  return json(status, { error: result.code, message: result.message });
}

async function submitTodo(
  id: number,
  request: ApiRequest,
  deps: ApiDeps,
): Promise<ApiResponse> {
  const todo = deps.store.getTodo(id);
  if (todo === null) return json(404, { error: 'not_found' });

  if (deps.assignmentsSubmit === undefined || deps.assignmentsSubmit === null) {
    return json(503, {
      error: 'chaoxing_not_configured',
      message: '未配置学习通账号，无法正式提交。',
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

  const result = await deps.assignmentsSubmit.submit(todo, parsed.answers);
  if (result.ok) return json(200, result);

  const status =
    result.code === 'busy'
      ? 409
      : result.code === 'not_chaoxing' ||
          result.code === 'missing_target' ||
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

function listTodos(request: ApiRequest, deps: ApiDeps): ApiResponse {
  const filter: TodoFilter = {};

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

  return json(200, { todos: deps.store.listTodos(filter) });
}

function createTodo(request: ApiRequest, deps: ApiDeps): ApiResponse {
  if (!isRecord(request.body)) {
    return json(400, { error: 'body_required' });
  }
  const body = request.body;

  const title = asString(body.title)?.trim() ?? '';
  if (title === '') return json(400, { error: 'title_required' });

  const due = parseDueInput(body.dueAt, deps.timeZone);
  if (due === 'invalid') return json(400, { error: 'invalid_due_at' });

  // 可选字段出现即必须合法：静默把 `{}` 存成 null 会让前端以为写成功了。
  let detail: string | null = null;
  if (body.detail !== undefined && body.detail !== null) {
    const parsed = asString(body.detail);
    if (parsed === null) return json(400, { error: 'invalid_detail' });
    detail = parsed === '' ? null : parsed;
  }

  let priority: TodoPriority | null = null;
  if (body.priority !== undefined && body.priority !== null) {
    const parsed = parsePriority(body.priority);
    if (parsed === null) return json(400, { error: 'invalid_priority' });
    priority = parsed;
  }

  // 手工补录的待办没有平台来源；needsReview 恒为 false。
  const created = deps.store.insertTodo({
    title,
    detail,
    dueAt: due,
    priority,
    needsReview: false,
    sourceKind: 'manual',
    sourceExternalId: null,
    sourceCourseId: null,
    sourceCourseName: null,
    sourceSnippet: null,
    sourceUrl: null,
  });

  return json(201, created);
}

function updateTodo(id: number, request: ApiRequest, deps: ApiDeps): ApiResponse {
  if (!isRecord(request.body)) {
    return json(400, { error: 'body_required' });
  }
  const body = request.body;

  // 先确认存在，避免 PATCH 不存在的 id 被当成「无字段变更」而静默成功。
  const existing = deps.store.getTodo(id);
  if (existing === null) return json(404, { error: 'not_found' });

  const patch: Parameters<Store['updateTodo']>[1] = {};

  // 校验策略统一：字段一旦出现，就必须是合法值或明确的「清空」。
  if ('title' in body) {
    const title = asString(body.title)?.trim() ?? '';
    if (title === '') return json(400, { error: 'title_required' });
    patch.title = title;
  }

  if ('detail' in body) {
    // detail 允许 null / 空串表示清空；其余类型必须报错。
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

  const updated = deps.store.updateTodo(id, patch);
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
  snapshot(options: {
    aiEnabled: boolean;
    chaoxingEnabled?: boolean;
    timeZone: string;
  }): RuntimeStatus;
}

export function createStatusTracker(now: () => Date = () => new Date()): StatusTracker {
  const errors: Array<{ at: string; source: string; message: string }> = [];

  return {
    recordError(source: string, message: string): void {
      errors.push({ at: now().toISOString(), source, message });
      // 只保留最近若干条：面板是排障入口，不是日志系统。
      if (errors.length > MAX_ERRORS) errors.splice(0, errors.length - MAX_ERRORS);
    },
    snapshot(options): RuntimeStatus {
      return {
        recentErrors: [...errors].reverse(),
        aiEnabled: options.aiEnabled,
        chaoxingEnabled: options.chaoxingEnabled ?? false,
        now: toIsoWithOffset(now(), options.timeZone),
      };
    },
  };
}
