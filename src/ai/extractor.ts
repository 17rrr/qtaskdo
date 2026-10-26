import { extractJsonArray } from './validate.ts';
import type { IncomingMessage } from '../onebot/normalize.ts';

/**
 * 抽取器接口。
 *
 * 返回值刻意声明为 `unknown`：抽取器只负责「拿到模型给的原始结构」，
 * 校验与规整统一由 `ai/validate` 负责。这样生产实现与测试假实现共用同一条闸门，
 * 也不会有「接口说已经校验过」的假承诺。
 */
export interface Extractor {
  extract(messages: IncomingMessage[]): Promise<unknown>;
}

export interface AiUsage {
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface AiExtractorOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  timeZone: string;
  /** 号主在群里的标识，供模型判断「这条是否与号主有关」 */
  ownerHint?: string;
  /** 注入 fetch，测试用假端点 */
  fetchImpl?: typeof fetch;
  /** 当前时间来源 */
  now?: () => Date;
  /** 每次调用后回报健康度（面板展示耗时与 token） */
  onUsage?: (usage: AiUsage) => void;
}

const SYSTEM_PROMPT = `你是一个待办识别助手。用户会给你一批 QQ 群聊天消息（每行以 [下标] 时间 发送者: 内容 开头）。

请判断哪些消息是「与号主有关、号主需要行动」的待办，并抽取为 JSON 数组。

规则：
- 只输出 JSON 数组，不要任何解释文字或 markdown 围栏。
- 每条字段：title（简短中文标题，≤100 字，从原句提炼而不是照抄）、detail（补充说明或 null）、due_at（ISO8601 字符串或 null）、priority（"low" | "normal" | "high"）、confidence（0 到 1 的小数）、source_message_index（该待办来自哪条消息的下标，整数）、is_for_owner（布尔）。
- due_at 必须**以该条消息的发送时间为基准**换算相对时间（如「明天下午三点」）。说不清就填 null，绝不猜测。
- 别人之间互相交代、与号主无关的任务，is_for_owner 填 false。
- 同一人分几句说完的一件事，合并成一条待办，source_message_index 取首句下标。
- 没有待办时输出 []。`;

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export function createAiExtractor(options: AiExtractorOptions): Extractor {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? ((): Date => new Date());
  const endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;

  return {
    async extract(messages: IncomingMessage[]): Promise<unknown> {
      const startedAt = now().getTime();
      const body = {
        model: options.model,
        temperature: 0,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: renderMessages(messages, options.timeZone, options.ownerHint) },
        ],
      };

      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(
          `AI 接口返回 ${response.status}${text === '' ? '' : `：${text.slice(0, 200)}`}`,
        );
      }

      const payload = (await response.json()) as ChatCompletionResponse;
      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        throw new Error('AI 返回内容为空');
      }

      options.onUsage?.({
        durationMs: now().getTime() - startedAt,
        promptTokens: payload.usage?.prompt_tokens ?? null,
        completionTokens: payload.usage?.completion_tokens ?? null,
      });

      // 这里只做「剥出 JSON」，结构校验交给编排层的 validateExtractedTodos。
      return extractJsonArray(content);
    },
  };
}

function renderMessages(
  messages: IncomingMessage[],
  timeZone: string,
  ownerHint: string | undefined,
): string {
  const lines = messages.map((message, index) => {
    return `[${index}] ${message.sentAt} ${message.senderName}: ${message.text}`;
  });
  const header =
    ownerHint === undefined
      ? `以下是一批群消息（时区 ${timeZone}）：`
      : `号主的标识是「${ownerHint}」。以下是一批群消息（时区 ${timeZone}）：`;
  return `${header}\n${lines.join('\n')}`;
}
