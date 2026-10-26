/**
 * OneBot v11 事件类型（仅本程序需要的字段）。
 * 参考：https://github.com/botuniverse/onebot-11/blob/master/event/README.md
 */

export interface OneBotSender {
  user_id?: number | string;
  nickname?: string;
  /** 群名片，可能为空 */
  card?: string;
}

export interface OneBotMessageSegment {
  type: string;
  data?: Record<string, unknown>;
}

/** 收到的原始事件。字段一律可选，因为来源不可信，一律在 normalize 里校验。 */
export interface OneBotRawEvent {
  post_type?: string;
  message_type?: string;
  self_id?: number | string;
  group_id?: number | string;
  user_id?: number | string;
  message_id?: number | string;
  time?: number;
  raw_message?: string;
  message?: OneBotMessageSegment[] | string;
  sender?: OneBotSender;
  [key: string]: unknown;
}

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';
