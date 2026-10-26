import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAiExtractor } from './extractor.ts';
import type { IncomingMessage } from '../onebot/normalize.ts';

const TZ = 'Asia/Shanghai';

const MESSAGES: IncomingMessage[] = [
  {
    groupId: '111',
    groupName: '测试群',
    senderId: '555',
    senderName: '张三',
    messageId: '1001',
    text: '明天下午三点前把报告交到群里',
    sentAt: '2025-10-27T01:00:00.000Z',
  },
];

interface CapturedRequest {
  url: string;
  method: string | undefined;
  headers: Headers;
  body: unknown;
}

/** 造一个假 fetch，返回给定响应并记录请求 */
function fakeFetch(
  responder: (captured: CapturedRequest) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; captured: () => CapturedRequest | null } {
  let captured: CapturedRequest | null = null;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    captured = {
      url,
      method: init?.method,
      headers: new Headers(init?.headers),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    return responder(captured);
  }) as typeof fetch;
  return { fetchImpl, captured: () => captured };
}

function completion(content: string, usage?: { prompt_tokens: number; completion_tokens: number }): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content } }], usage }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makeExtractor(fetchImpl: typeof fetch, onUsage?: (u: { durationMs: number; promptTokens: number | null; completionTokens: number | null }) => void) {
  return createAiExtractor({
    baseUrl: 'https://api.example.com/v1/',
    apiKey: 'sk-test',
    model: 'test-model',
    timeoutMs: 5000,
    timeZone: TZ,
    ownerHint: '号主',
    fetchImpl,
    onUsage,
  });
}

test('请求打到 /chat/completions 且带鉴权与模型名', async () => {
  const { fetchImpl, captured } = fakeFetch(() => completion('[]'));
  const extractor = makeExtractor(fetchImpl);
  await extractor.extract(MESSAGES);

  const request = captured();
  assert.ok(request);
  assert.equal(request.url, 'https://api.example.com/v1/chat/completions', 'baseUrl 末尾斜杠应被归一');
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.get('authorization'), 'Bearer sk-test');
  assert.equal(request.headers.get('content-type'), 'application/json');

  const body = request.body as { model: string; temperature: number; messages: Array<{ role: string; content: string }> };
  assert.equal(body.model, 'test-model');
  assert.equal(body.temperature, 0, '抽取要可复现，温度应为 0');
  assert.equal(body.messages[0]?.role, 'system');
  assert.equal(body.messages[1]?.role, 'user');
});

test('消息按 [下标] 时间 发送者 排列，供模型定位来源', async () => {
  const { fetchImpl, captured } = fakeFetch(() => completion('[]'));
  await makeExtractor(fetchImpl).extract(MESSAGES);
  const body = captured()?.body as { messages: Array<{ content: string }> };
  const userContent = body.messages[1]?.content ?? '';
  // 渲染现在走 renderBatchMessages，会把 sentAt 换算成目标时区的带偏移时间。
  // 模型看到的时刻必须与 system prompt 声称的时区一致，否则相对时间基准是错的。
  assert.match(userContent, /\[0\] 2025-10-27T09:00:00\+08:00 张三: 明天下午三点前把报告交到群里/);
  assert.match(userContent, /Asia\/Shanghai/);
  assert.match(userContent, /号主/, '应告诉模型号主标识');
});

test('重试时把错误信息反馈给模型', async () => {
  const { fetchImpl, captured } = fakeFetch(() => completion('[]'));
  const extractor = makeExtractor(fetchImpl);
  await extractor.extract(MESSAGES, '模型返回的不是合法 JSON');

  const body = captured()?.body as { messages: Array<{ role: string; content: string }> };
  const userContent = body.messages[1]?.content ?? '';
  assert.match(userContent, /上一次你的返回有错误/, '重试必须把错误信息带回给模型');
  assert.match(userContent, /不是合法 JSON/, '应包含具体错误原因');
});

test('首次调用不带错误反馈', async () => {
  const { fetchImpl, captured } = fakeFetch(() => completion('[]'));
  await makeExtractor(fetchImpl).extract(MESSAGES);
  const body = captured()?.body as { messages: Array<{ content: string }> };
  assert.ok(!(body.messages[1]?.content ?? '').includes('上一次你的返回有错误'));
});

test('返回内容被剥成 JSON 数组', async () => {
  const { fetchImpl } = fakeFetch(() =>
    completion('```json\n[{"title":"交报告"}]\n```'),
  );
  const result = await makeExtractor(fetchImpl).extract(MESSAGES);
  assert.deepEqual(result, [{ title: '交报告' }]);
});

test('HTTP 非 2xx 时抛错并带状态码', async () => {
  const { fetchImpl } = fakeFetch(
    () => new Response('rate limited', { status: 429 }),
  );
  await assert.rejects(() => makeExtractor(fetchImpl).extract(MESSAGES), /429/);
});

test('空内容时抛错（交给调用方重试）', async () => {
  const { fetchImpl } = fakeFetch(() => completion('   '));
  await assert.rejects(() => makeExtractor(fetchImpl).extract(MESSAGES), /为空/);
});

test('回报耗时与 token 用量', async () => {
  const collected: Array<{ durationMs: number; promptTokens: number | null; completionTokens: number | null }> = [];
  const { fetchImpl } = fakeFetch(() => completion('[]', { prompt_tokens: 120, completion_tokens: 30 }));
  await makeExtractor(fetchImpl, (u) => {
    collected.push(u);
  }).extract(MESSAGES);

  assert.equal(collected.length, 1, '应回报一次用量');
  const usage = collected[0];
  assert.ok(usage);
  assert.equal(usage.promptTokens, 120);
  assert.equal(usage.completionTokens, 30);
  assert.ok(usage.durationMs >= 0);
});

test('超时通过 AbortSignal 生效', async () => {
  const extractor = createAiExtractor({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'k',
    model: 'm',
    timeoutMs: 10,
    timeZone: TZ,
    // 永不 resolve 的 fetch：若超时没生效，这个测试会挂住
    fetchImpl: ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch,
  });
  await assert.rejects(() => extractor.extract(MESSAGES), /abort/i);
});
