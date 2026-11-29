import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readAssignments, startServer, waitForOutput } from './e2e-harness.ts';

/**
 * 端到端验证「人工确认后只保存草稿」：
 * 真进程 + 假学习通，面板 API 一路走到 doNormalHomeWorkSubmit。
 * 关键在于断言请求里只有 tempSave=true，绝不出现 tempSave=false。
 */
test('从学习通预览空草稿、已保存及后来更改的答案，全程只有明确保存才写入', async (t) => {
  const posts: Array<{ url: string; body: string; cookie: string | null }> = [];
  const postPaths: string[] = [];
  const paths: string[] = [];
  let fakeBase = '';

  let savedChoice = '';
  const questionPage = () => `<!doctype html><html><body>
    <input id="courseId" value="7" />
    <input id="classId" value="8" />
    <input id="workRelationId" value="42" />
    <input id="workRelationAnswerId" value="99" />
    <input id="enc" value="enc-1" />
    <input id="cpi" value="cpi-1" />
    <input id="questionId" value="q1" />
    <input id="index" value="0" />
    <input name="typeq1" value="0" />
    <div class="titType">【单选题】1 + 1 = ?</div>
    <form id="submitTest">
      <input type="radio" name="answerq1" value="A" ${savedChoice === 'A' ? 'checked' : ''} />
      <input type="radio" name="answerq1" value="B" ${savedChoice === 'B' ? 'checked' : ''} />
      <input type="hidden" name="questionId" value="q1" />
    </form>
  </body></html>`;

  const fake = createServer((request, response) => {
    const url = new URL(request.url ?? '/', fakeBase);
    paths.push(url.pathname);
    if (request.method === 'POST') postPaths.push(url.pathname);

    if (url.pathname === '/work/stu-work') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<html><body>
        <li onclick="goTask(this);" data="${fakeBase}/mooc-ans/mooc2/work/task?courseId=7&amp;classId=8&amp;workId=42&amp;answerId=0&amp;enc=x">
          <div class="right-content"><p class="overHidden2 fl">草稿保存作业</p><p class="status fl">未交</p></div>
          <span>《数据结构》</span><span class="fr">剩余7天</span>
        </li>
      </body></html>`);
      return;
    }

    if (url.pathname === '/mooc-ans/mooc2/work/task') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(
        `<html><body><a href="${fakeBase}/mooc-ans/work/phone/doHomeWork?workId=42&index=0">开始作答</a></body></html>`,
      );
      return;
    }

    if (url.pathname === '/mooc-ans/work/phone/doHomeWork') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(url.searchParams.get('index') === '0' ? questionPage() : '<html><body>没有更多题目</body></html>');
      return;
    }

    if (url.pathname === '/mooc-ans/work/phone/doNormalHomeWorkSubmit') {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        savedChoice = new URLSearchParams(body).get('answerq1') ?? '';
        posts.push({
          url: request.url ?? '',
          body,
          cookie: request.headers.cookie ?? null,
        });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: true }));
      });
      return;
    }

    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => fake.close(() => resolve())));
  const address = fake.address();
  const fakePort = typeof address === 'object' && address !== null ? address.port : 0;
  fakeBase = `http://127.0.0.1:${String(fakePort)}`;

  const server = await startServer({
    CHAOXING_COOKIE: 'UID=1; _uid=2',
    CHAOXING_BASE_URL: fakeBase,
    CHAOXING_POLL_MS: '60000',
  });
  try {
    await waitForOutput(server, (out) => out.includes('学习通：发现 1 条作业'), 8000);
    const assignment = readAssignments(server.dataDir)[0];
    assert.ok(assignment, '应先导入学习通作业');

    const draftUrl = `http://127.0.0.1:${server.port}/api/assignments/${assignment.id}/draft`;
    const readPreview = async () => {
      const response = await fetch(draftUrl);
      assert.equal(response.status, 200);
      const body = await response.json() as { questions: { questionId: string; answers: string[] }[] };
      assert.equal(body.questions[0]?.questionId, 'q1');
      return body.questions[0]?.answers;
    };
    assert.deepEqual(await readPreview(), []);
    const response = await fetch(
      draftUrl,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          confirm: true,
          answers: [{ questionId: 'q1', index: 1, answer: 'B' }],
        }),
      },
    );

    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      saved: number;
      failed: unknown[];
      rejected: unknown[];
    };
    assert.equal(body.ok, true);
    assert.equal(body.saved, 1);
    assert.deepEqual(body.failed, []);
    assert.deepEqual(body.rejected, []);
    assert.deepEqual(await readPreview(), ['B']);
    // 模拟用户在学习通另开一页改选；重新打开预览应读到平台当前值。
    savedChoice = 'A';
    assert.deepEqual(await readPreview(), ['A']);

    assert.deepEqual(postPaths, ['/mooc-ans/work/phone/doNormalHomeWorkSubmit']);
    assert.equal(posts.length, 1, `只应发出一次保存请求。实际路径：${paths.join(', ')}`);
    const post = posts[0];
    assert.ok(post);
    assert.equal(post.url, '/mooc-ans/work/phone/doNormalHomeWorkSubmit?tempSave=true');
    const form = new URLSearchParams(post.body);
    assert.equal(form.get('tempSave'), 'true');
    assert.equal(form.get('answerq1'), 'B');
    assert.equal(form.get('questionId'), 'q1');
    assert.equal(post.cookie, 'UID=1; _uid=2', '保存请求应携带登录会话 Cookie');

    for (const recorded of posts) {
      assert.doesNotMatch(recorded.url, /tempSave=false/);
      assert.doesNotMatch(recorded.body, /tempSave=false/);
    }
  } finally {
    await server.stop();
  }
});
