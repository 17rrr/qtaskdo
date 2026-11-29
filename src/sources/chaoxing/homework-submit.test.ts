import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCookieSession } from './auth.ts';
import { createChaoxingSubmitClient } from './homework-submit.ts';
import type { ChaoxingInboxClient, ChaoxingInboxResult } from './inbox.ts';

const BASE = 'http://127.0.0.1:9999';
const ENTRY_URL = `${BASE}/examApi/intoexamorwork?taskrefId=42&courseId=7`;

const PAGE_HTML = `<html><body>
  <form action="/mooc-ans/work/addStudentWorkNewWeb?_classId=8&amp;courseid=7&amp;token=t" method="post" id="submitForm">
    <input type="hidden" name="courseId" value="7" />
    <input type="hidden" name="classId" value="8" />
    <input type="hidden" name="pyFlag" value="" />
    <input type="hidden" name="answerwqbid" value="" />
    <div class="questionLi" typeName="单选题" id="questionq1" data="q1">
      <input type="hidden" name="answertypeq1" value="0" />
      <input type="hidden" id="answerq1" name="answerq1" value="" />
      <div class="answerBg" aria-label="A first" qid="q1" qtype="0">
        <span data="A" class="choiceq1">A</span><div class="answer_p">first</div>
      </div>
      <div class="answerBg" aria-label="B second" qid="q1" qtype="0">
        <span data="B" class="choiceq1">B</span><div class="answer_p">second</div>
      </div>
    </div>
    <div class="questionLi" typeName="简答题" id="questionq2" data="q2">
      <input type="hidden" name="answertypeq2" value="4" />
      <textarea id="answerq2" name="answerq2"></textarea>
    </div>
  </form>
</body></html>`;

function inbox(result: ChaoxingInboxResult): ChaoxingInboxClient {
  return {
    async findWorkEntry() {
      return result;
    },
  };
}

function okInbox(): ChaoxingInboxClient {
  return inbox({
    ok: true,
    entry: { workId: '42', title: '作业', courseName: null, url: ENTRY_URL },
  });
}

interface Call {
  url: string;
  method: string;
  body: string;
  referer: string | null;
}

function harness(
  pageHtml: string,
  submitBody: string,
): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({
      url,
      method,
      body: typeof init?.body === 'string' ? init.body : '',
      referer:
        typeof init?.headers === 'object' && init.headers !== null
          ? ((init.headers as Record<string, string>).referer ?? null)
          : null,
    });
    if (method === 'POST') return new Response(submitBody, { status: 200 });
    return new Response(pageHtml, { status: 200 });
  };
  return { calls, fetchImpl };
}

test('正式提交只 POST addStudentWorkNewWeb，并强制 pyFlag=3', async () => {
  const { calls, fetchImpl } = harness(PAGE_HTML, JSON.stringify({ status: true }));
  const client = createChaoxingSubmitClient({
    baseUrl: BASE,
    session: createCookieSession('UID=1'),
    inbox: okInbox(),
    fetchImpl,
  });

  const result = await client.submit(
    { workId: '42', courseId: '7' },
    [
      { questionId: 'questionq1', index: 1, answer: 'B' },
      { questionId: 'questionq2', index: 2, answer: 'hello' },
    ],
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.submitted, 2);

  const posts = calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 1);
  const post = posts[0];
  assert.ok(post);
  assert.match(post.url, /\/mooc-ans\/work\/addStudentWorkNewWeb\?/);
  assert.match(post.url, /ua=pc/);
  assert.match(post.url, /formType=post/);
  assert.match(post.url, /saveStatus=1/);
  assert.match(post.url, /version=1/);
  assert.equal(post.referer, ENTRY_URL);

  const form = new URLSearchParams(post.body);
  assert.equal(form.get('pyFlag'), '3');
  assert.equal(form.get('answerwqbid'), 'q1,q2,');
  assert.equal(form.get('answerq1'), 'B');
  assert.equal(form.get('answerq2'), 'hello');
  assert.equal(form.get('tempSave'), null);
});

test('收件箱没有入口时直接返回错误，不发页面请求', async () => {
  const calls: string[] = [];
  const client = createChaoxingSubmitClient({
    baseUrl: BASE,
    session: createCookieSession('UID=1'),
    inbox: inbox({
      ok: false,
      error: { kind: 'parse', message: '收件箱里没有找到作业 42 的电脑端入口' },
    }),
    fetchImpl: async (input) => {
      calls.push(String(input));
      return new Response(PAGE_HTML);
    },
  });

  const result = await client.submit(
    { workId: '42', courseId: '7' },
    [{ questionId: 'questionq1', index: 1, answer: 'B' }],
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error.message, /没有找到作业 42/);
  assert.deepEqual(calls, []);
});

test('答案不完整时不发正式提交请求', async () => {
  const { calls, fetchImpl } = harness(PAGE_HTML, JSON.stringify({ status: true }));
  const client = createChaoxingSubmitClient({
    baseUrl: BASE,
    session: createCookieSession('UID=1'),
    inbox: okInbox(),
    fetchImpl,
  });

  const result = await client.submit(
    { workId: '42', courseId: '7' },
    [{ questionId: 'questionq1', index: 1, answer: 'B' }],
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.match(result.error.message, /没有可提交的答案/);
    assert.equal(result.issues?.[0]?.questionId, 'questionq2');
  }
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
});

test('学习通返回失败状态时透出服务端消息', async () => {
  const { fetchImpl } = harness(
    PAGE_HTML,
    JSON.stringify({ status: false, msg: '作业已截止' }),
  );
  const client = createChaoxingSubmitClient({
    baseUrl: BASE,
    session: createCookieSession('UID=1'),
    inbox: okInbox(),
    fetchImpl,
  });

  const result = await client.submit(
    { workId: '42', courseId: '7' },
    [
      { questionId: 'questionq1', index: 1, answer: 'B' },
      { questionId: 'questionq2', index: 2, answer: 'hello' },
    ],
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.kind, 'http', '明确拒绝不是提交结果未知');
    assert.equal(result.error.message, '作业已截止');
  }
});

test('正式提交收到 HTTP 200 但无明确回执时结果未知，不能提示直接重试', async () => {
  const unconfirmed = ['', '<html>正在处理</html>', '{"status":', '{"stuStatus":3}', '{"status":"processing"}'];
  for (const body of unconfirmed) {
    const { calls, fetchImpl } = harness(PAGE_HTML, body);
    const client = createChaoxingSubmitClient({
      baseUrl: BASE, session: createCookieSession('UID=1'), inbox: okInbox(), fetchImpl,
    });
    const result = await client.submit(
      { workId: '42', courseId: '7' },
      [
        { questionId: 'questionq1', index: 1, answer: 'B' },
        { questionId: 'questionq2', index: 2, answer: 'hello' },
      ],
    );
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.kind, 'unknown', body);
      assert.match(result.error.message, /网页确认/);
      assert.match(result.error.message, /不要直接重试/);
    }
    assert.equal(calls.filter((call) => call.method === 'POST').length, 1);
  }
});

test('提交地址不是 addStudentWorkNewWeb 时拒绝', async () => {
  const evil = PAGE_HTML.replace(
    '/mooc-ans/work/addStudentWorkNewWeb?_classId=8&amp;courseid=7&amp;token=t',
    'https://evil.example/mooc-ans/work/addStudentWorkNewWeb?token=t',
  );
  const { calls, fetchImpl } = harness(evil, JSON.stringify({ status: true }));
  const client = createChaoxingSubmitClient({
    baseUrl: BASE,
    session: createCookieSession('UID=1'),
    inbox: okInbox(),
    fetchImpl,
  });

  const result = await client.submit(
    { workId: '42', courseId: '7' },
    [
      { questionId: 'questionq1', index: 1, answer: 'B' },
      { questionId: 'questionq2', index: 2, answer: 'hello' },
    ],
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error.message, /提交地址不受信任/);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
});

test('正式提交遇到 302 时不自动重登重发，避免重复提交', async () => {
  let posts = 0;
  let refreshes = 0;
  const session = {
    async cookieHeader() {
      return 'UID=1';
    },
    async refresh() {
      refreshes += 1;
      return 'UID=2';
    },
    update() {},
  };
  const fetchImpl: typeof fetch = async (_input, init) => {
    if (init?.method === 'POST') {
      posts += 1;
      return new Response('', { status: 302, headers: { location: '/login' } });
    }
    return new Response(PAGE_HTML);
  };
  const client = createChaoxingSubmitClient({
    baseUrl: BASE,
    session,
    inbox: okInbox(),
    fetchImpl,
  });

  const result = await client.submit(
    { workId: '42', courseId: '7' },
    [
      { questionId: 'questionq1', index: 1, answer: 'B' },
      { questionId: 'questionq2', index: 2, answer: 'hello' },
    ],
  );
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.kind, 'unknown');
    assert.match(result.error.message, /提交结果未知/);
  }
  assert.equal(posts, 1);
  assert.equal(refreshes, 0);
});

test('答题页作业 ID 与本地作业不一致时拒绝', async () => {
  const { calls, fetchImpl } = harness(PAGE_HTML, JSON.stringify({ status: true }));
  const client = createChaoxingSubmitClient({
    baseUrl: BASE,
    session: createCookieSession('UID=1'),
    inbox: okInbox(),
    fetchImpl,
  });

  const result = await client.submit(
    { workId: '99', courseId: '7' },
    [
      { questionId: 'questionq1', index: 1, answer: 'B' },
      { questionId: 'questionq2', index: 2, answer: 'hello' },
    ],
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error.message, /作业 42 与本地作业 99 不一致/);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
});

test('答题页课程与本地作业不一致时拒绝', async () => {
  const { calls, fetchImpl } = harness(PAGE_HTML, JSON.stringify({ status: true }));
  const client = createChaoxingSubmitClient({
    baseUrl: BASE,
    session: createCookieSession('UID=1'),
    inbox: okInbox(),
    fetchImpl,
  });

  const result = await client.submit(
    { workId: '42', courseId: '999' },
    [
      { questionId: 'questionq1', index: 1, answer: 'B' },
      { questionId: 'questionq2', index: 2, answer: 'hello' },
    ],
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error.message, /与本地作业 999 不一致/);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
});
