import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCookieSession } from './auth.ts';
import { createChaoxingDraftClient } from './homework-draft.ts';

interface Call {
  url: string;
  method: string;
  cookie: string | null;
  body: string;
}

const SESSION_INPUTS = `
  <input id="courseId" value="7" />
  <input id="classId" value="8" />
  <input id="workRelationId" value="42" />
  <input id="workRelationAnswerId" value="99" />
  <input id="enc" value="enc-1" />
  <input id="cpi" value="cpi-1" />`;

function questionPage(options: {
  questionId: string;
  index: number;
  type: number;
  title: string;
  extra?: string;
}): string {
  return `<!doctype html><html><body>
    ${SESSION_INPUTS}
    <input id="questionId" value="${options.questionId}" />
    <input id="index" value="${String(options.index)}" />
    <input name="type${options.questionId}" value="${String(options.type)}" />
    <div class="titType">${options.title}</div>
    ${options.extra ?? ''}
    <form id="submitTest">
      <input type="hidden" name="questionId" value="${options.questionId}" />
    </form>
  </body></html>`;
}

const Q1 = questionPage({
  questionId: 'q1',
  index: 0,
  type: 0,
  title: '【单选题】1 + 1 = ?',
  extra: `
    <input type="radio" name="answerq1" value="A" />
    <input type="radio" name="answerq1" value="B" />`,
});

const Q2 = questionPage({
  questionId: 'q2',
  index: 1,
  type: 2,
  title: '【填空题】两个空',
  extra: `<input id="blankNumq2" value="1,2" />`,
});

const TASK_PAGE = `<html><body>
  <a href="https://mooc1-api.chaoxing.com/mooc-ans/work/phone/doHomeWork?workId=42&index=0">开始作答</a>
</body></html>`;

const REAL_SINGLE_PAGE = `<!doctype html><html><body>
  ${SESSION_INPUTS}
  <h2 class="titType">1. 单选题</h2>
  <div class="ans-cc timuStyle fontLabel workWrap">操作系统作业管理的主要功能是（ ）。</div>
  <div class="Answer workTextWrap"><span data="answerq1" class="choose check" orichoice="A">A</span></div>
  <div class="Answer workTextWrap"><span data="answerq1" class="choose check" orichoice="B">B</span></div>
  <input type="hidden" name="answerq1" id="answerq1" value="" class="answerInput"/>
  <input type="hidden" name="typeq1" value="0"/>
  <input type="hidden" name="questionId" id="questionId" value="q1"/>
  <input type="hidden" name="index" id="index" value="0"/>
  <form id="submitTest"><input type="hidden" name="questionId" value="q1"/></form>
</body></html>`;

function harness(): { calls: Call[]; fetchImpl: typeof fetch } {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ url, method, cookie: headers.get('cookie'), body });

    if (method === 'POST') {
      assert.match(url, /tempSave=true/);
      assert.match(body, /tempSave=true/);
      assert.doesNotMatch(body, /tempSave=false/);
      return new Response(JSON.stringify({ status: true }), { status: 200 });
    }
    if (url.includes('/task')) return new Response(TASK_PAGE, { status: 200 });
    if (url.includes('doHomeWork') && url.includes('index=0')) {
      return new Response(Q1, { status: 200 });
    }
    if (url.includes('doHomeWork') && url.includes('index=1')) {
      return new Response(Q2, { status: 200 });
    }
    if (url.includes('doHomeWork')) {
      return new Response('<html><body>没有题目</body></html>', { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  return { calls, fetchImpl };
}

test('保存单选与填空草稿：只 POST tempSave=true，不提交', async () => {
  const { calls, fetchImpl } = harness();
  const client = createChaoxingDraftClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session: createCookieSession('UID=1'),
    fetchImpl,
  });

  const result = await client.save(
    {
      workId: '42',
      courseId: '7',
      classId: '8',
      entryUrl: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?workId=42',
    },
    [
      { questionId: 'q1', index: 1, answer: 'B' },
      { questionId: 'q2', index: 2, answer: '甲\n乙' },
    ],
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.saved, 2);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.rejected, []);

  const posts = calls.filter((call) => call.method === 'POST');
  assert.equal(posts.length, 2);
  for (const post of posts) {
    assert.match(post.url, /doNormalHomeWorkSubmit\?tempSave=true/);
    assert.match(post.body, /tempSave=true/);
    assert.doesNotMatch(post.body, /tempSave=false/);
    assert.equal(post.cookie, 'UID=1');
  }
  const q1Post = posts.find((post) => post.body.includes('answerq1=B'));
  assert.ok(q1Post, '单选题答案应写入 answerq1');
  const q2Post = posts.find((post) => post.body.includes('answerq21='));
  assert.ok(q2Post, '填空题应写入 answerq21');
  assert.match(q2Post.body, /answerq22=/);
});

test('手机草稿预览逐页读取，题页缺失、跳号时不返回残缺的题单', async () => {
  const target = { workId: '42', courseId: '7', classId: '8', entryUrl: 'https://mooc1.chaoxing.com/task?workId=42' };
  for (const second of [Q2, '<html>页面异常</html>', Q2.replace('id="index" value="1"', 'id="index" value="3"')]) {
    const { calls, fetchImpl } = harness();
    const client = createChaoxingDraftClient({
      baseUrl: 'https://mooc1.chaoxing.com', session: createCookieSession('UID=1'),
      async fetchImpl(input, init) {
        const response = await fetchImpl(input, init);
        return new URL(String(input)).searchParams.get('index') === '1' ? new Response(second) : response;
      },
    });
    const result = await client.preview(target);
    assert.ok(calls.every((call) => call.method === 'GET'));
    if (second === Q2) {
      assert.ok(result.ok);
      assert.deepEqual(result.questions.map(({ index, answers }) => [index, answers]), [[1, []], [2, ['', '']]]);
      assert.doesNotMatch(JSON.stringify(result), /enc-1|cpi-1|workRelationAnswerId/);
    } else {
      assert.equal(result.ok, false);
    }
  }
});

test('简答题拒绝草稿保存，不发出 POST', async () => {
  const calls: Call[] = [];
  const q4 = questionPage({
    questionId: 'q4',
    index: 0,
    type: 4,
    title: '【简答题】请说明',
  });
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      cookie: new Headers(init?.headers).get('cookie'),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    if (url.includes('/task')) return new Response(TASK_PAGE, { status: 200 });
    if (url.includes('doHomeWork') && url.includes('index=0')) return new Response(q4);
    if (url.includes('doHomeWork')) return new Response('<html></html>');
    return new Response('', { status: 404 });
  };
  const client = createChaoxingDraftClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session: createCookieSession('UID=1'),
    fetchImpl,
  });

  const result = await client.save(
    {
      workId: '42',
      courseId: '7',
      classId: '8',
      entryUrl: 'https://mooc1.chaoxing.com/task?workId=42',
    },
    [{ questionId: 'q4', index: 1, answer: '不会' }],
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.saved, 0);
  assert.equal(result.rejected.length, 1);
  assert.match(result.rejected[0]?.message ?? '', /富文本|不支持/);
  assert.equal(calls.filter((call) => call.method === 'POST').length, 0);
});

test('优先选择 workId 匹配的入口，并强制从 index=0 开始走题', async () => {
  const calls: string[] = [];
  const taskPage = `<html><body>
    <a href="https://mooc1-api.chaoxing.com/mooc-ans/work/phone/doHomeWork?workId=43&index=2">另一份作业</a>
    <a href="https://mooc1-api.chaoxing.com/mooc-ans/work/phone/doHomeWork?workId=42&index=3">继续作答</a>
  </body></html>`;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (init?.method === 'POST') return new Response('{"status":true}');
    if (url.includes('/task')) return new Response(taskPage);
    if (url.includes('doHomeWork') && url.includes('workId=42') && url.includes('index=0')) {
      return new Response(Q1);
    }
    if (url.includes('doHomeWork')) return new Response('<html></html>');
    return new Response('', { status: 404 });
  };
  const client = createChaoxingDraftClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session: createCookieSession('UID=1'),
    fetchImpl,
  });

  const result = await client.save(
    {
      workId: '42',
      courseId: '7',
      classId: '8',
      entryUrl: 'https://mooc1.chaoxing.com/task?workId=42',
    },
    [{ questionId: 'q1', index: 1, answer: 'B' }],
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.saved, 1);
  assert.ok(
    calls.some((url) => url.includes('workId=42') && url.includes('index=0')),
    `应从 index=0 开始：${calls.join(', ')}`,
  );
  assert.ok(!calls.some((url) => url.includes('workId=43')), '不应打开另一份作业');
  assert.ok(!calls.some((url) => url.includes('index=3')), '不应从续答 index 开始');
});

test('workRelationId 与 workId 不同时不误判为作业不一致', async () => {
  const page = Q1.replace('id="workRelationId" value="42"', 'id="workRelationId" value="99"');
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') return new Response('{"status":true}');
    if (url.includes('/task')) return new Response(TASK_PAGE);
    if (url.includes('doHomeWork') && url.includes('index=0')) return new Response(page);
    return new Response('<html></html>');
  };
  const client = createChaoxingDraftClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session: createCookieSession('UID=1'),
    fetchImpl,
  });

  const result = await client.save(
    {
      workId: '42',
      courseId: '7',
      classId: '8',
      entryUrl: 'https://mooc1.chaoxing.com/task?workId=42',
    },
    [{ questionId: 'q1', index: 1, answer: 'B' }],
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.saved, 1);
});

test('入口本身是答题页时也强制从 index=0 开始', async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (init?.method === 'POST') return new Response('{"status":true}');
    if (url.includes('index=0')) return new Response(Q1);
    if (url.includes('index=3')) return new Response(Q1);
    return new Response('<html></html>');
  };
  const client = createChaoxingDraftClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session: createCookieSession('UID=1'),
    fetchImpl,
  });

  const result = await client.save(
    {
      workId: '42',
      courseId: '7',
      classId: '8',
      entryUrl:
        'https://mooc1.chaoxing.com/mooc-ans/work/phone/doHomeWork?workId=42&index=3',
    },
    [{ questionId: 'q1', index: 1, answer: 'B' }],
  );
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.saved, 1);
  assert.ok(
    calls.some((url) => url.includes('index=0')),
    `应重新请求 index=0：${calls.join(', ')}`,
  );
});

test('保存响应没有明确成功状态时按失败处理', async () => {
  const bodies = ['', '<html>系统繁忙</html>', '{"status":"false","msg":"作业已截止"}', '{"status":0}'];
  for (const body of bodies) {
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (init?.method === 'POST') return new Response(body);
      if (url.includes('/task')) return new Response(TASK_PAGE);
      if (url.includes('doHomeWork') && url.includes('index=0')) return new Response(Q1);
      return new Response('<html></html>');
    };
    const client = createChaoxingDraftClient({
      baseUrl: 'https://mooc1.chaoxing.com',
      session: createCookieSession('UID=1'),
      fetchImpl,
    });

    const result = await client.save(
      {
        workId: '42',
        courseId: '7',
        classId: '8',
        entryUrl: 'https://mooc1.chaoxing.com/task?workId=42',
      },
      [{ questionId: 'q1', index: 1, answer: 'B' }],
    );
    assert.equal(result.ok, true);
    if (!result.ok) continue;
    assert.equal(result.saved, 0, `响应 ${body} 不应算保存成功`);
    assert.equal(result.failed.length, 1);
  }
});

test('taskrefId 入口 302 到 task-work 后仍能保存手机端草稿', async () => {
  const posts: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') {
      posts.push(String(init.body));
      return new Response('{"status":true}');
    }
    if (url.includes('/android/mtaskmsgspecial')) {
      return new Response(null, {
        status: 302,
        headers: {
          location: '/mooc-ans/work/phone/task-work?taskrefId=42&courseId=7&classId=8',
        },
      });
    }
    if (url.includes('task-work')) {
      return new Response(
        `<html><body><a href="https://mooc1-api.chaoxing.com/work/phone/doHomeWork?workId=42&index=0">开始</a></body></html>`,
      );
    }
    if (url.includes('doHomeWork') && url.includes('index=0')) return new Response(REAL_SINGLE_PAGE);
    return new Response('<html></html>');
  };
  const client = createChaoxingDraftClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session: createCookieSession('UID=1'),
    fetchImpl,
  });

  const result = await client.save(
    {
      workId: '42',
      courseId: '7',
      classId: '8',
      entryUrl:
        'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=42&courseId=7',
    },
    [{ questionId: 'q1', index: 1, answer: 'B' }],
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.saved, 1);
  assert.equal(posts.length, 1);
  const form = new URLSearchParams(posts[0] ?? '');
  assert.equal(form.get('tempSave'), 'true');
  assert.equal(form.get('answerq1'), 'B');
});

test('找不到作业入口时返回明确错误', async () => {
  const client = createChaoxingDraftClient({
    baseUrl: 'https://mooc1.chaoxing.com',
    session: createCookieSession('UID=1'),
    fetchImpl: async () => new Response('<html>没有链接</html>', { status: 200 }),
  });

  const result = await client.save(
    {
      workId: '42',
      courseId: '7',
      classId: null,
      entryUrl: 'https://mooc1.chaoxing.com/task?workId=42',
    },
    [{ questionId: 'q1', index: 1, answer: 'B' }],
  );
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error.message, /doHomeWork/);
});
