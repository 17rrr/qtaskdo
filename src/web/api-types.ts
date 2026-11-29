import type { SyncResult } from '../sync-result.ts';
import type { DraftSubmissionService } from '../assignments/draft-service.ts';
import type { SubmissionAnswer } from '../assignments/submission-answers.ts';
import type { SubmitSubmissionService } from '../assignments/submit-service.ts';
import type { AssignmentQuestionService } from '../assignments/service.ts';
import type { AssignmentFilter, Store } from '../store/index.ts';

/** 面板 JSON API 的输入。server 层会把 UI 代理标记归一成布尔值。 */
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
  /** Host/UI 代理已验证 `x-qtaskdo-ui: 1`；正式提交必须为 true。 */
  uiConfirmed: boolean;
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

/** 登录状态。 */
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
  sync?: () => Promise<SyncResult | null>;
  /** 学习通账号设置；未接线时 settings 路由返回 503 */
  settings?: SettingsApi | null;
}

/** 设置的公开读视图与写命令分开；明文凭据只作为 save 的入参。 */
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
  /** 仅供显示；未配置或使用 Cookie 时为 null。 */
  usernameMasked: string | null;
  fid: string | null;
  /** 凭据文件路径，供排障展示 */
  path: string;
}

/** 草稿/正式提交共用的答案形状。 */
export type ParsedSubmissionAnswers =
  | { ok: true; answers: SubmissionAnswer[] }
  | { ok: false; response: ApiResponse };

