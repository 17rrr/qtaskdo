import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { OpenStoreOptions, Write } from './types.ts';
import { toStorageTime } from './rows.ts';

const WRITE_RETRY_LIMIT = 3;

/**
 * 判断这个错误是否值得重试。
 * SQLite 的「库被锁/忙」是暂时性的，等一下就过去；其余的（约束冲突、SQL 写错、
 * 类型不符）重试多少次结果都一样，立刻抛出才能让调用方看到真正原因。
 */
function isRetryable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string') {
    if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code === 'SQLITE_PROTOCOL') {
      return true;
    }
  }
  return /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(error.message);
}

export interface StoreConnection {
  db: DatabaseSync;
  write: Write;
  /** 当前时刻的库内格式；由 `OpenStoreOptions.now` 注入，便于测试。 */
  timestamp: () => string;
}

/**
 * 打开并配置数据库连接。
 *
 * 只负责连接、PRAGMA 和事务包装；建表/迁移在 `schema.ts`，
 * 具体读写 SQL 在 `assignments.ts` 与 `meta.ts`。
 */
export function openConnection(options: OpenStoreOptions): StoreConnection {
  const now = options.now ?? ((): Date => new Date());
  const retryLimit = options.retryLimit ?? WRITE_RETRY_LIMIT;

  let location: string;
  if (options.dataDir === ':memory:') {
    location = ':memory:';
  } else {
    mkdirSync(options.dataDir, { recursive: true });
    location = join(options.dataDir, 'qtaskdo.db');
  }

  const db = new DatabaseSync(location);

  // WAL 让读写并发更稳；内存库不支持 WAL，忽略失败即可。
  try {
    db.exec('PRAGMA journal_mode = WAL');
  } catch {
    // 内存库或受限文件系统：继续用默认 journal 模式。
  }
  db.exec('PRAGMA foreign_keys = ON');

  /**
   * 在事务里执行写操作，失败重试。
   * 只重试「等一下可能就好了」的错误（库被锁、磁盘忙）。
   */
  const write: Write = <T>(label: string, action: () => T): T => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= retryLimit; attempt += 1) {
      try {
        db.exec('BEGIN IMMEDIATE');
        const result = action();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // 事务可能已由 SQLite 回滚，忽略。
        }
        if (!isRetryable(error)) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`${label} 失败（不可重试）：${message}`);
        }
        lastError = error;
      }
    }
    const message = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`${label} 失败（已重试 ${retryLimit} 次）：${message}`);
  };

  const timestamp = (): string => toStorageTime(now());

  return { db, write, timestamp };
}
