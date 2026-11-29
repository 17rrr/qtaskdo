import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dataDirOf } from './paths.js';

/** sidecar 日志滚动上限；超过就换成 .1 再写新的。 */
const LOG_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 追加写 sidecar 日志。
 *
 * 为什么自己写而不是 pipe 到 console：DSH 的宿主进程输出会被吞掉，
 * 用户出问题时根本没有线索。写到文件里，面板和用户都能直接看。
 */
export function createLogSink(cfg) {
  const path = join(dataDirOf(cfg), 'sidecar.log');
  let disabled = false;

  function rollIfNeeded() {
    try {
      if (statSync(path).size > LOG_MAX_BYTES) {
        renameSync(path, path + '.1');
      }
    } catch {
      // 文件还不存在，无需滚动
    }
  }

  return {
    path: () => path,
    write(line) {
      if (disabled) return;
      try {
        mkdirSync(dirname(path), { recursive: true });
        rollIfNeeded();
        appendFileSync(path, `[${new Date().toISOString()}] ${line}\n`);
      } catch {
        // 写日志失败不能影响 sidecar 本身：一次就够了，之后静默。
        disabled = true;
      }
    },
    /** 读回最近 N 行，供面板/工具排障 */
    tail(maxLines = 40) {
      try {
        const text = readFileSync(path, 'utf8');
        const lines = text.trimEnd().split('\n');
        return lines.slice(Math.max(0, lines.length - maxLines));
      } catch {
        return [];
      }
    },
  };
}
