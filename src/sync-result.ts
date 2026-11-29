/** 只有完成抓取、解析和入库的轮次才有可解释的计数。 */
export interface SyncSuccess {
  status: 'success';
  inserted: number;
  updated: number;
  skipped: number;
  ignored: number;
}

export type SyncFailureReason = 'auth' | 'verification' | 'network' | 'upstream' | 'parse' | 'internal';

export type SyncResult =
  | SyncSuccess
  | { status: 'failed'; reason: SyncFailureReason }
  | { status: 'cancelled' };
