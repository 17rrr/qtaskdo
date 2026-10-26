import type { IncomingMessage } from './onebot/normalize.ts';
import type { ConnectionStatus } from './onebot/types.ts';

export interface Logger {
  message(msg: IncomingMessage): void;
  filtered(reason: string): void;
  error(message: string): void;
  status(status: ConnectionStatus): void;
  info(message: string): void;
}

/** 把文本压成单行，避免一条日志跨多行破坏日志结构 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function createLogger(write: (line: string) => void): Logger {
  return {
    message(msg: IncomingMessage): void {
      const group = msg.groupName === '' ? msg.groupId : `${oneLine(msg.groupName)}(${msg.groupId})`;
      write(`[消息] ${group} | ${msg.senderName} | ${oneLine(msg.text)}`);
    },
    filtered(reason: string): void {
      write(`[过滤] ${reason}`);
    },
    error(message: string): void {
      write(`[ERROR] ${oneLine(message)}`);
    },
    status(status: ConnectionStatus): void {
      write(`[STATUS] ${status}`);
    },
    info(message: string): void {
      write(`[INFO] ${oneLine(message)}`);
    },
  };
}
