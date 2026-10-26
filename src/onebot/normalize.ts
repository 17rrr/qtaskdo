import type { OneBotRawEvent } from './types.ts';

export interface IncomingMessage {
  groupId: string;
  /** 里程碑 1 无从得知群名，留空；里程碑 2 由 NapCat API 与本地库补全 */
  groupName: string;
  senderId: string;
  senderName: string;
  messageId: string;
  text: string;
  /** ISO8601，由事件里的秒级时间戳换算 */
  sentAt: string;
}

export type NormalizeResult =
  | { ok: true; message: IncomingMessage }
  | { ok: false; reason: string };

/**
 * 把一条原始 OneBot 事件转成内部消息，并执行入口过滤。
 * 任一过滤规则不满足即返回 ok: false 与机器可读的 reason。
 */
export function normalizeGroupMessage(
  event: OneBotRawEvent,
  watchedGroupIds: Set<string>,
): NormalizeResult {
  if (event.post_type !== 'message') {
    return { ok: false, reason: 'not_message' };
  }
  if (event.message_type !== 'group') {
    return { ok: false, reason: 'not_group' };
  }

  const groupId = String(event.group_id ?? '');
  if (groupId === '' || !watchedGroupIds.has(groupId)) {
    return { ok: false, reason: 'group_not_watched' };
  }

  const text = extractText(event);
  if (text === '') {
    return { ok: false, reason: 'no_text' };
  }

  const senderId = String(event.sender?.user_id ?? event.user_id ?? '');
  if (senderId === '') {
    return { ok: false, reason: 'no_sender' };
  }
  if (senderId === String(event.self_id ?? '')) {
    return { ok: false, reason: 'self_message' };
  }

  const card = event.sender?.card?.trim();
  const nickname = event.sender?.nickname?.trim();

  return {
    ok: true,
    message: {
      groupId,
      groupName: '',
      senderId,
      senderName:
        card !== undefined && card !== ''
          ? card
          : nickname !== undefined && nickname !== ''
            ? nickname
            : senderId,
      messageId: String(event.message_id ?? ''),
      text,
      sentAt: new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    },
  };
}

/** 提取消息中的纯文本。图片、表情、文件等非文本段一律忽略。 */
function extractText(event: OneBotRawEvent): string {
  if (typeof event.message === 'string') {
    return event.message.trim();
  }
  if (Array.isArray(event.message)) {
    return event.message
      .filter((seg) => seg.type === 'text')
      .map((seg) => (typeof seg.data?.text === 'string' ? seg.data.text : ''))
      .join('')
      .trim();
  }
  return (event.raw_message ?? '').trim();
}
