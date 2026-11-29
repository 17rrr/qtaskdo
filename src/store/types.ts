import type {
  Assignment,
  AssignmentPriority,
  AssignmentStatus,
  NewAssignment,
} from '../domain.ts';

/**
 * SQLite 存储层的公共契约。
 *
 * 这些类型是 `store` 对外的稳定面；`index.ts` 只负责组装实现，
 * 具体 SQL 在 `assignments.ts` / `schema.ts`，行映射在 `rows.ts`。
 */

export interface Store {
  /** 建表与迁移，启动时调用一次 */
  migrate(): void;
  /** 作业写入。命中去重由调用方在写入前查询判断，本方法总是返回新建的行。 */
  insertAssignment(assignment: NewAssignment): Assignment;
  getAssignment(id: number): Assignment | null;
  listAssignments(filter?: AssignmentFilter): Assignment[];
  updateAssignment(id: number, patch: AssignmentPatch): Assignment | null;
  deleteAssignment(id: number): boolean;
  /**
   * 按学习通作业 ID 查重。重跑同步不会重复入库。
   * 同一外部 ID 理论上只会有一条；真出现多条时取最新一条。
   */
  findByExternalId(externalId: string): Assignment | null;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  close(): void;
}

export interface AssignmentFilter {
  status?: AssignmentStatus;
  courseId?: string;
  keyword?: string;
  limit?: number;
}

export interface AssignmentPatch {
  title?: string;
  detail?: string | null;
  dueAt?: string | null;
  status?: AssignmentStatus;
  priority?: AssignmentPriority | null;
  needsReview?: boolean;
  /** 平台内容变化时由同步器更新；externalId 是身份，不可改。 */
  courseName?: string | null;
  summary?: string | null;
  url?: string | null;
}

export interface OpenStoreOptions {
  /** 目录（落 dataDir/qtaskdo.db）或 `:memory:` */
  dataDir: string;
  /** 当前时间来源，便于测试注入 */
  now?: () => Date;
  /** 写失败重试次数上限，测试可调小 */
  retryLimit?: number;
}

/** 事务 + 重试的统一入口；实现只关心「做什么」，不关心提交/回滚。 */
export type Write = <T>(label: string, action: () => T) => T;
