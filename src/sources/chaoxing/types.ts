/**
 * 学习通作业同步的领域类型。
 *
 * 这一层刻意不依赖 HTTP 与 SQLite：解析器只产出 `ChaoxingAssignment`，
 * 入库策略在 sync.ts，抓取策略在 client.ts。这样解析规则可以拿真实 HTML 片段单测，
 * 不需要网络或 Cookie。
 */

export type ChaoxingStatus = 'pending' | 'submitted' | 'completed' | 'overdue' | 'unknown';

export interface ChaoxingAssignment {
  /** 学习通作业 ID（workId / taskrefId）；同一账号内稳定 */
  externalId: string;
  title: string;
  courseName: string | null;
  courseId: string | null;
  classId: string | null;
  /** 平台原始状态文案，保留给面板追溯 */
  statusLabel: string;
  status: ChaoxingStatus;
  /** 带偏移的 ISO8601；无法解析时为 null */
  dueAt: string | null;
  /** 平台原始的截止时间文案（可能是「剩余 3 小时」） */
  deadlineLabel: string | null;
  /** 作业详情页链接（只接受 chaoxing.com 的 https 地址） */
  url: string;
  unread: boolean;
}

export type ChaoxingErrorKind =
  | 'auth'
  | 'verification'
  | 'http'
  | 'network'
  | 'parse'
  /** 写操作已发出但没拿到明确结果（超时/中断/302）；必须让用户先去网页确认 */
  | 'unknown';

export interface ChaoxingError {
  kind: ChaoxingErrorKind;
  message: string;
}

export type ChaoxingParseResult =
  | { ok: true; assignments: ChaoxingAssignment[]; warnings: string[] }
  | { ok: false; error: ChaoxingError };
