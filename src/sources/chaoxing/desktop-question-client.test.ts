import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCookieSession } from './auth.ts';
import { createChaoxingDesktopQuestionClient } from './desktop-question-client.ts';
import type { ChaoxingInboxClient } from './inbox.ts';

const ENTRY_URL =
  'https://mooc1-api.chaoxing.com/examApi/intoexamorwork?taskrefId=42&courseId=7&classId=8&workOrExam=work&enc=abc';

function inbox(entryUrl: string | null): ChaoxingInboxClient {
  return {
    async findWorkEntry(workId) {
      if (entryUrl === null) {
        return { ok: false, error: { kind: 'parse', message: 'not found' } };
      }
      return {
        ok: true,
        entry: { workId, title: '作业', courseName: null, url: entryUrl },
      };
    },
  };
}

test('收件箱入口 302 到电脑端 dowork 后返回整页 HTML', async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('/examApi/intoexamorwork')) {
      return new Response(null, {
        status: 302,
        headers: { location: '/mooc-ans/mooc2/work/dowork?workId=42' },
      });
    }
    return new Response('<html><div class="questionLi">题目</div></html>', { status: 200 });
  };
  const client = createChaoxingDesktopQuestionClient({
    session: createCookieSession('UID=1'),
    inbox: inbox(ENTRY_URL),
    fetchImpl,
  });

  const result = await client.fetchWorkHtml('42');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.match(result.html, /questionLi/);
  assert.equal(calls.length, 2);
  assert.match(calls[0] ?? '', /intoexamorwork/);
  assert.match(calls[1] ?? '', /dowork/);
});

test('收件箱找不到入口时把错误交给上层', async () => {
  const client = createChaoxingDesktopQuestionClient({
    session: createCookieSession('UID=1'),
    inbox: inbox(null),
    fetchImpl: async () => new Response('', { status: 500 }),
  });
  const result = await client.fetchWorkHtml('42');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.kind, 'parse');
});
