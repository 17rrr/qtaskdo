export interface Logger {
  error(message: string): void;
  info(message: string): void;
}

/** 把文本压成单行，避免一条日志跨多行破坏日志结构 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function createLogger(write: (line: string) => void): Logger {
  return {
    error(message: string): void {
      write(`[ERROR] ${oneLine(message)}`);
    },
    info(message: string): void {
      write(`[INFO] ${oneLine(message)}`);
    },
  };
}
