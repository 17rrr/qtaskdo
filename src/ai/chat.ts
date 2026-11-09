/**
 * OpenAI 兼容 Chat Completions 的最小客户端。
 *
 * 抽取待办和生成答案草稿是两个领域，但「POST /chat/completions、校验 HTTP、
 * 取 content、回报 token」是同一段传输逻辑。放在这里，避免第二个 AI 功能
 * 复制一份 fetch/错误处理。
 */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatUsage {
  durationMs: number;
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface ChatCompletionResult {
  content: string;
  usage: ChatUsage;
}

export interface ChatClient {
  complete(
    messages: ChatMessage[],
    options?: { temperature?: number },
  ): Promise<ChatCompletionResult>;
}

export interface ChatClientOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  onUsage?: (usage: ChatUsage) => void;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** 上游错误体会进日志；压掉控制字符，避免操纵终端标题/剪贴板。 */
function sanitizeSnippet(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function createChatClient(options: ChatClientOptions): ChatClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? ((): Date => new Date());
  const endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;

  return {
    async complete(
      messages,
      callOptions = {},
    ): Promise<ChatCompletionResult> {
      const startedAt = now().getTime();
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({
          model: options.model,
          temperature: callOptions.temperature ?? 0,
          messages,
        }),
        signal: AbortSignal.timeout(options.timeoutMs),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        const detail = sanitizeSnippet(text);
        throw new Error(
          `AI 接口返回 ${String(response.status)}${detail === '' ? '' : `：${detail}`}`,
        );
      }

      const payload = (await response.json()) as ChatCompletionResponse;
      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        throw new Error('AI 返回内容为空');
      }

      const usage: ChatUsage = {
        durationMs: now().getTime() - startedAt,
        promptTokens: payload.usage?.prompt_tokens ?? null,
        completionTokens: payload.usage?.completion_tokens ?? null,
      };
      options.onUsage?.(usage);

      return { content, usage };
    },
  };
}
