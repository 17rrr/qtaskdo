import type { DraftSubmissionService } from '../assignments/draft-service.ts';
import type { SubmissionAnswer } from '../assignments/submission-answers.ts';
import type { SubmitSubmissionService } from '../assignments/submit-service.ts';
import type { AssignmentAnswerService } from '../assignments/service.ts';
import type { Store, TodoFilter } from '../store/index.ts';
import { TODO_PRIORITIES, TODO_STATUSES, type TodoPriority, type TodoStatus } from '../domain.ts';
import { parseIso, toIsoWithOffset } from '../time.ts';
import type { NapCatApi } from '../onebot/api.ts';
import type {
  ConfigureResult,
  EndpointAdapter,
  EndpointStatusView,
  ProcessView,
} from '../endpoint/types.ts';

/**
 * 面板 JSON API 的路由与处理。
 *
 * 这一层只做三件事：解析请求 → 调用 store → 序列化响应。
 * 业务规则（去重、推送时机、AI 抽取）都不在这里，避免和管道逻辑重复实现。
 *
 * 契约（spec §7.5「API 契约」）：
 *   GET    /api/todos            列表，支持 status / groupId / keyword / limit
 *   POST   /api/todos            新增（手工补录，用户故事 59）
 *   GET    /api/todos/:id        读取单条
 *   PATCH  /api/todos/:id        局部更新（标题/详情/截止/优先级/状态）
 *   DELETE /api/todos/:id        删除
 *   GET    /api/todos/:id/questions 只取题目，不调用服务端 AI（模式 B）
 *   POST   /api/todos/:id/answers 学习通抓题 + AI 答案草稿（只读，不提交）
 *   POST   /api/todos/:id/draft   人工确认后保存学习通草稿（tempSave=true，不正式提交）
 *   POST   /api/todos/:id/submit  人工确认后正式提交学习通作业（pyFlag=3，不可撤回）
 *   GET    /api/groups           关注群列表
 *   GET    /api/status           运行状态
 *
 * 约定：所有写操作返回更新后的对象，前端不必重取（spec 明确要求）。
 */

export interface ApiRequest {
  method: string;
  /** 已去掉查询串的路径，如 `/api/todos/3` */
  path: string;
  /** 查询参数（已解码） */
  query: URLSearchParams;
  /** 已解析的 JSON 体；无体或解析失败为 undefined */
  body: unknown;
  /** 原始 Content-Type；AI 答题等有副作用的接口要求 application/json */
  contentType: string | null;
}

export interface ApiResponse {
  status: number;
  /** JSON 响应体；静态资源走 null 由上层处理 */
  json: unknown;
}

/** 运行状态快照，供面板展示「管道是不是还活着」。 */
export interface RuntimeStatus {
  /** NapCat 连接状态 */
  connection: 'connecting' | 'connected' | 'disconnected';
  /** 最近一次收到群消息的时间（ISO8601），没有则 null */
  lastMessageAt: string | null;
  /** 每个群当前缓冲区条数 */
  bufferCounts: Record<string, number>;
  /** 最近错误（推送 / AI / WS 分类） */
  recentErrors: Array<{ at: string; source: string; message: string }>;
  /** AI 是否启用 */
  aiEnabled: boolean;
  /** 推送是否启用 */
  pushEnabled: boolean;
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
   * NapCat 群列表拉取（用户故事 9：从列表勾选而不是手抄群号）。
   * null 表示未配置 NapCat HTTP API，面板退化为手工输入群号。
   */
  napcat: NapCatApi | null;
  /**
   * NapCat 安装引导，由 main 提供实现（EndpointAdapter）。
   *
   * 拿的是接缝的通用形状，API 层不再认识 NapCat 的字段名；
   * 面板改造完成前，下面的「临时兼容层」把它翻译成面板现在读的旧 JSON。
   */
  napcatSetup: EndpointAdapter;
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
  // POST 未提供该字段时是 undefined，与「显式清空」同义，都表示无截止。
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
 * 返回 `ApiResponse | Promise<ApiResponse>`：绝大多数路由是同步的（只碰本地 SQLite），
 * 只有「拉取 NapCat 群列表」需要等 HTTP，所以只让那一条返回 Promise，
 * 不把整层都改成异步、也不因此给每个调用方加 await 负担。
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

  // /api/napcat：NapCat 引导（检测 / 写入配置 / 进程控制）。只操作配置与进程，不下载不打包。
  if (resource === 'napcat') {
    if (idPart === undefined || idPart === 'status') {
      if (method === 'GET') return json(200, legacyStatusView(deps.napcatSetup.detect()));
      return json(405, { error: 'method_not_allowed' });
    }
    if (idPart === 'configure') {
      if (method !== 'POST') return json(405, { error: 'method_not_allowed' });
      return configureNapCat(request, deps);
    }
    // /api/napcat/process：GET 查进程状态，POST 启动/停止
    if (idPart === 'process') {
      if (method === 'GET') return json(200, legacyProcessView(deps.napcatSetup.process()));
      if (method === 'POST') return controlProcess(request, deps);
      return json(405, { error: 'method_not_allowed' });
    }
    // /api/napcat/qrcode：登录取二维码（data URL）
    if (idPart === 'qrcode') {
      if (method !== 'GET') return json(405, { error: 'method_not_allowed' });
      const qrcode = deps.napcatSetup.qrcode();
      return qrcode === null
        ? json(404, { error: 'no_qrcode', message: '还没有生成二维码，请先启动 NapCat' })
        : json(200, { qrcode });
    }
    return json(404, { error: 'not_found' });
  }

  if (resource === 'groups') {
    // 关注群集合：列表 / 拉取 NapCat 群列表 / 增删关注（spec「API 契约」）
    if (idPart === undefined) {
      if (method === 'GET') return json(200, { groups: deps.store.listWatchedGroups() });
      if (method === 'POST') return addGroup(request, deps);
      return json(405, { error: 'method_not_allowed' });
    }

    // /api/groups/available：从 NapCat 拉取可勾选的群列表（用户故事 9）
    if (idPart === 'available' && method === 'GET') {
      if (deps.napcat === null) {
        return json(503, {
          error: 'napcat_not_configured',
          message: '未配置 NAPCAT_HTTP_URL，无法拉取群列表；可以手工输入群号。',
        });
      }
      return availableGroups(deps);
    }

    // /api/groups/:groupId：取消关注（用户故事 10）
    if (method === 'DELETE') {
      const existing = deps.store.setGroupWatched(idPart, false);
      return existing === null ? json(404, { error: 'not_found' }) : json(200, existing);
    }
    return json(405, { error: 'method_not_allowed' });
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

// ── 临时兼容层（Task 5 删除）────────────────────────────────
//
// 接缝已经改成通用形状：stage 是 { key, label, severity }、账号键叫 id、
// loginPhase 是 { key, label }。但面板（public/app.js）还按旧的 NapCat JSON
// 渲染：stage 是字符串、账号键叫 qq、loginPhase 是字符串、startedAt 是 ISO 字符串。
//
// 本任务不动面板，于是在这里把新形状翻译回旧形状，保证应用每一步都能跑。
// Task 5 把面板改成按 capabilities + stage 渲染后，这一段（三个函数）整体删掉，
// 路由直接返回 adapter 的视图。

/** 新状态视图 → 面板现在读的旧 JSON。 */
function legacyStatusView(view: EndpointStatusView) {
  return {
    stage: view.stage.key,
    installDir: view.installDir,
    configDir: view.configDir,
    accounts: view.accounts.map((a) => ({ qq: a.id, configPath: a.configPath })),
    hint: view.hint,
    targetUrl: view.targetUrl,
    webui: view.webui,
  };
}

/**
 * 新进程视图 → 旧 JSON。
 *
 * loginPhase 回退成 'unknown'：NapCat 总给得出阶段，但接缝允许 null
 * （SnowLuma 没有登录阶段这个概念），而面板只认识那六个字符串。
 */
function legacyProcessView(view: ProcessView) {
  return {
    state: view.state,
    pid: view.pid,
    startedAt: view.startedAt === null ? null : new Date(view.startedAt).toISOString(),
    exitCode: view.exitCode,
    loginPhase: view.loginPhase?.key ?? 'unknown',
    logTail: view.logTail,
    hasQrcode: view.hasQrcode,
    spawnedAuxCount: view.spawnedAuxCount,
  };
}

/** 写入结果里的 account → qq。面板用 qq 拼「哪个号失败」的提示。 */
function legacyConfigureResults(results: ConfigureResult[]) {
  return results.map((r) => ({
    qq: r.account,
    configPath: r.configPath,
    changed: r.changed,
    backupPath: r.backupPath,
    error: r.error,
  }));
}

/** 把 NapCat 的 WS 配置写成指向本程序。 */
function configureNapCat(request: ApiRequest, deps: ApiDeps): ApiResponse {
  // qq 可选：不传则作用于所有已发现账号（多数人只有一个号）
  let qq: string | null = null;
  if (typeof request.body === 'object' && request.body !== null) {
    const body = request.body as Record<string, unknown>;
    if (body.qq !== undefined && body.qq !== null) {
      const parsed = asString(body.qq)?.trim() ?? '';
      if (parsed === '') return json(400, { error: 'invalid_qq' });
      if (!/^\d+$/.test(parsed)) return json(400, { error: 'invalid_qq' });
      qq = parsed;
    }
  }

  const view = deps.napcatSetup.detect();
  if (view.stage.key === 'not_installed') {
    return json(409, {
      error: 'napcat_not_installed',
      message: view.hint,
    });
  }
  if (view.stage.key === 'no_account') {
    return json(409, {
      error: 'no_account',
      message: view.hint,
    });
  }

  let configured: ConfigureResult[];
  try {
    configured = deps.napcatSetup.configure(qq);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return json(500, { error: 'configure_failed', message });
  }

  if (configured.length === 0) {
    return json(404, { error: 'account_not_found', message: '没有找到匹配的账号配置' });
  }

  const failed = configured.filter((r) => r.error !== null);
  const results = legacyConfigureResults(configured);
  if (failed.length === configured.length) {
    return json(500, { error: 'configure_failed', results });
  }

  // NapCat 不会热加载配置文件。写完配置如果它正在跑，用户看到的状态仍然是
  // 「未连接」，会以为没写成功。明确告诉他要重启。
  const processState = deps.napcatSetup.process().state;
  const running = processState === 'running' || processState === 'starting';
  const changedCount = configured.filter((r) => r.changed).length;

  return json(200, {
    results,
    status: legacyStatusView(deps.napcatSetup.detect()),
    // changed 表示配置确实变了，需要 NapCat 重启才生效
    changed: changedCount > 0,
    // napcatRunning 表示它此刻正在运行
    napcatRunning: running,
    // 给前端一句现成的提示，省得各写各的
    message: running
      ? '配置已写入。NapCat 正在运行，需要重启它才会生效（先点「停止」，再点「启动」）。'
      : changedCount > 0
        ? '配置已写入。启动 NapCat 后即可连上。'
        : '配置已是最新，无需改动。',
  });
}

/** 启动 / 停止 NapCat 进程。 */
async function controlProcess(request: ApiRequest, deps: ApiDeps): Promise<ApiResponse> {
  const body = typeof request.body === 'object' && request.body !== null ? (request.body as Record<string, unknown>) : {};
  const action = asString(body.action)?.trim() ?? '';

  if (action !== 'start' && action !== 'stop') {
    return json(400, { error: 'invalid_action', accepted: ['start', 'stop'] });
  }

  // 启动前先确认装好了：没装就给出可执行的提示，而不是抛一个 spawn 错误
  // 守卫只拦「启动」：没装 NapCat 时当然启动不了。
  //
  // 但**停止不能拦**。安装目录可能在 NapCat 运行期间被移动/重命名（升级、手工整理），
  // 此时 detect() 报 not_installed，可进程还在跑。若这里也拦，
  // 用户就再也停不掉它了 —— 面板显示 409，任务管理器里进程还在。
  // 实测过这条死路：GET /api/napcat/process 报 running，POST 停止却 409。
  if (action === 'start') {
    const view = deps.napcatSetup.detect();
    if (view.stage.key === 'not_installed') {
      return json(409, { error: 'napcat_not_installed', message: view.hint });
    }
  }

  try {
    const view = await deps.napcatSetup.control(action);
    return json(200, legacyProcessView(view));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return json(500, { error: 'process_control_failed', message });
  }
}

/** 新增关注群（用户故事 10）。群号必须是纯数字，与配置校验口径一致。 */
function addGroup(request: ApiRequest, deps: ApiDeps): ApiResponse {
  if (typeof request.body !== 'object' || request.body === null) {
    return json(400, { error: 'body_required' });
  }
  const body = request.body as Record<string, unknown>;

  const groupId = asString(body.groupId)?.trim() ?? '';
  if (groupId === '') return json(400, { error: 'group_id_required' });
  if (!/^\d+$/.test(groupId)) return json(400, { error: 'invalid_group_id' });

  // name 与 detail 同构：可以不传，或传字符串；传对象/数字等一律 400。
  // 不能静默存成 null —— 那样调用方会以为群名写进去了。
  let name: string | null = null;
  if (body.name !== undefined && body.name !== null) {
    const parsed = asString(body.name);
    if (parsed === null) return json(400, { error: 'invalid_group_name' });
    name = parsed.trim() === '' ? null : parsed.trim();
  }

  const group = deps.store.setGroupWatched(groupId, true, name);
  return group === null ? json(500, { error: 'write_failed' }) : json(201, group);
}

/** 拉取 NapCat 群列表供勾选（用户故事 9），并标出哪些已在关注中。 */
async function availableGroups(deps: ApiDeps): Promise<ApiResponse> {
  if (deps.napcat === null) return json(503, { error: 'napcat_not_configured' });

  const result = await deps.napcat.listGroups();
  if (!result.ok) {
    // 503 而不是 500：这是「上游没连上」，不是本服务的缺陷，面板据此提示检查 NapCat。
    return json(503, { error: 'napcat_unavailable', message: result.reason });
  }

  const watched = new Set(deps.store.listWatchedGroups().map((g) => g.groupId));
  return json(200, {
    groups: result.groups.map((g) => ({
      groupId: g.groupId,
      groupName: g.groupName,
      watched: watched.has(g.groupId),
    })),
  });
}

function listTodos(request: ApiRequest, deps: ApiDeps): ApiResponse {
  const filter: TodoFilter = {};

  const statusParam = request.query.get('status');
  if (statusParam !== null && statusParam !== '' && statusParam !== 'all') {
    const status = parseStatus(statusParam);
    if (status === null) return json(400, { error: 'invalid_status' });
    filter.status = status;
  }

  const groupParam = request.query.get('groupId');
  if (groupParam !== null && groupParam !== '') filter.groupId = groupParam;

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
  if (typeof request.body !== 'object' || request.body === null) {
    return json(400, { error: 'body_required' });
  }
  const body = request.body as Record<string, unknown>;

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

  // 手工补录的待办没有来源群与 AI 置信度；needsReview 恒为 false
  // —— 是号主自己填的，不需要再让号主自己核对。
  const created = deps.store.insertTodo({
    title,
    detail,
    dueAt: due,
    priority,
    needsReview: false,
    sourceGroupId: null,
    sourceSenderId: null,
    sourceSenderName: null,
    sourceMessageId: null,
    sourceSnippet: null,
    sourceKind: 'manual',
    sourceUrl: null,
    aiConfidence: null,
  });

  return json(201, created);
}

function updateTodo(id: number, request: ApiRequest, deps: ApiDeps): ApiResponse {
  if (typeof request.body !== 'object' || request.body === null) {
    return json(400, { error: 'body_required' });
  }
  const body = request.body as Record<string, unknown>;

  // 先确认存在，避免 PATCH 不存在的 id 被当成「无字段变更」而静默成功。
  const existing = deps.store.getTodo(id);
  if (existing === null) return json(404, { error: 'not_found' });

  const patch: Parameters<Store['updateTodo']>[1] = {};

  // 校验策略统一：字段一旦出现，就必须是合法值或明确的「清空」。
  // 三种字段三种做法（status 报错、priority 静默 null、needsReview 静默 false）
  // 会让调用方无法判断「我这个值到底生效了没有」。
  if ('title' in body) {
    const title = asString(body.title)?.trim() ?? '';
    if (title === '') return json(400, { error: 'title_required' });
    patch.title = title;
  }

  if ('detail' in body) {
    // detail 允许 null / 空串表示清空；其余类型必须报错，不能把对象静默存成 null。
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
  // 否则调用方把 dueAt 写成 due_at 时会拿到「成功」，却什么也没改。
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
 * 面板需要看到「管道是不是还活着」（用户故事 63/64），但管道各模块不该反向依赖面板。
 * 用一个小对象收集事件，由 main 在接线时往里写，API 只读快照。
 */
export interface StatusTracker {
  setConnection(connection: RuntimeStatus['connection']): void;
  /** 当前是否已连接（供 NapCat 引导判断「配置好了但没连上」） */
  isConnected(): boolean;
  recordMessage(at: string): void;
  setBufferCounts(counts: Record<string, number>): void;
  recordError(source: string, message: string): void;
  snapshot(options: {
    aiEnabled: boolean;
    pushEnabled: boolean;
    chaoxingEnabled?: boolean;
    timeZone: string;
  }): RuntimeStatus;
}

export function createStatusTracker(now: () => Date = () => new Date()): StatusTracker {
  let connection: RuntimeStatus['connection'] = 'connecting';
  let lastMessageAt: string | null = null;
  let bufferCounts: Record<string, number> = {};
  const errors: Array<{ at: string; source: string; message: string }> = [];

  return {
    setConnection(next): void {
      connection = next;
    },
    isConnected(): boolean {
      return connection === 'connected';
    },
    recordMessage(at: string): void {
      lastMessageAt = at;
    },
    setBufferCounts(counts: Record<string, number>): void {
      bufferCounts = counts;
    },
    recordError(source: string, message: string): void {
      errors.push({ at: now().toISOString(), source, message });
      // 只保留最近若干条：面板是排障入口，不是日志系统。
      if (errors.length > MAX_ERRORS) errors.splice(0, errors.length - MAX_ERRORS);
    },
    snapshot(options): RuntimeStatus {
      return {
        connection,
        lastMessageAt,
        bufferCounts,
        recentErrors: [...errors].reverse(),
        aiEnabled: options.aiEnabled,
        pushEnabled: options.pushEnabled,
        chaoxingEnabled: options.chaoxingEnabled ?? false,
        now: toIsoWithOffset(now(), options.timeZone),
      };
    },
  };
}
