import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCookieSession } from './auth.ts';
import { createChaoxingQuestionClient } from './question-client.ts';

test('按 workId / courseId / classId 请求明文题目接口', async () => {
  let requestedUrl = '';
  let cookie = '';
  let referer = '';
  const client = createChaoxingQuestionClient({
    baseUrl: 'https://mooc1.chaoxing.com/',
    session: createCookieSession('UID=1'),
    fetchImpl: async (input, init) => {
      requestedUrl = String(input);
      const headers = new Headers(init?.headers);
      cookie = headers.get('cookie') ?? '';
      referer = headers.get('referer') ?? '';
      return new Response('<div class="TiMu">题目</div>');
    },
  });

  const result = await client.fetchQuestions({
    workId: '42',
    courseId: '7',
    classId: '8',
    referer: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?workId=42',
  });

  assert.equal(result.ok, true);
  assert.match(requestedUrl, /^https:\/\/mooc1\.chaoxing\.com\/api\/selectWorkQuestion\?/);
  const query = new URL(requestedUrl).searchParams;
  assert.equal(query.get('workId'), '42');
  assert.equal(query.get('courseId'), '7');
  assert.equal(query.get('classId'), '8');
  assert.equal(query.get('ut'), 'null');
  assert.equal(query.get('utenc'), 'null');
  assert.equal(cookie, 'UID=1');
  assert.match(referer, /workId=42/);
});

test('classId 缺失时用 0 占位', async () => {
  let requestedUrl = '';
  const client = createChaoxingQuestionClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session: createCookieSession('UID=1'),
    fetchImpl: async (input) => {
      requestedUrl = String(input);
      return new Response('<div class="TiMu">题目</div>');
    },
  });

  await client.fetchQuestions({ workId: '42', courseId: '7', classId: null, referer: null });
  assert.equal(new URL(requestedUrl).searchParams.get('classId'), '0');
});
