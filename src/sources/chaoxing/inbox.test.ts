import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCookieSession } from './auth.ts';
import { createChaoxingInboxClient } from './inbox.ts';

const SPACE_HTML = `<html><body>
  <div dataurl="https://notice.chaoxing.com/pc/notice/myNotice?s=token">收件箱</div>
</body></html>`;

const INBOX_HTML = `<script>
  window.type = '2';
  window.nowYear = '2026';
</script>`;

const ENTRY_URL =
  'https://mooc1-api.chaoxing.com/examApi/intoexamorwork?taskrefId=58216071&courseId=266353966&classId=152664560&workOrExam=work&enc=abc';

function noticeBody(options: {
  workId: number | string;
  url: string;
  lastPage?: number;
  lastGetId?: string;
  listEmpty?: boolean;
}): string {
  const list =
    options.listEmpty === true
      ? []
      : [
          {
            attachment: JSON.stringify([
              {
                attachmentType: 25,
                att_web: {
                  examOrWorkId: options.workId,
                  title: '第3章处理机调度与死锁-课后作业',
                  url: options.url,
                },
              },
            ]),
          },
        ];
  return JSON.stringify({
    status: true,
    notices: {
      lastPage: options.lastPage ?? 1,
      lastGetId: options.lastGetId ?? 'last-1',
      list,
    },
  });
}

function harness(pages: string[]): {
  calls: Array<{ url: string; method: string; body: string }>;
  fetchImpl: typeof fetch;
} {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  let noticePage = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({
      url,
      method,
      body: typeof init?.body === 'string' ? init.body : '',
    });
    if (url.includes('i.chaoxing.com/base')) return new Response(SPACE_HTML);
    if (url.includes('/pc/notice/myNotice')) return new Response(INBOX_HTML);
    if (url.includes('/pc/notice/getNoticeList')) {
      const body = pages[noticePage] ?? pages[pages.length - 1] ?? '';
      noticePage += 1;
      return new Response(body);
    }
    return new Response('', { status: 404 });
  };
  return { calls, fetchImpl };
}

test('从收件箱附件里找到 taskrefId 的电脑端入口', async () => {
  const { calls, fetchImpl } = harness([noticeBody({ workId: 58216071, url: ENTRY_URL })]);
  const client = createChaoxingInboxClient({
    session: createCookieSession('UID=1'),
    fetchImpl,
  });

  const result = await client.findWorkEntry('58216071');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.entry.workId, '58216071');
  assert.equal(result.entry.url, ENTRY_URL);
  assert.equal(result.entry.title, '第3章处理机调度与死锁-课后作业');

  const listCall = calls.find((call) => call.url.includes('/pc/notice/getNoticeList'));
  assert.ok(listCall);
  const body = new URLSearchParams(listCall.body);
  assert.equal(body.get('type'), '2');
  assert.equal(body.get('year'), '2026');
  assert.equal(body.get('lastValue'), '');
});

test('收件箱列表分页后找到入口', async () => {
  const { calls, fetchImpl } = harness([
    noticeBody({ workId: 1, url: 'https://mooc1-api.chaoxing.com/x', listEmpty: true, lastPage: 0, lastGetId: 'next-page' }),
    noticeBody({ workId: 58216071, url: ENTRY_URL }),
  ]);
  const client = createChaoxingInboxClient({
    session: createCookieSession('UID=1'),
    fetchImpl,
  });

  const result = await client.findWorkEntry('58216071');
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.entry.url, ENTRY_URL);

  const listCalls = calls.filter((call) => call.url.includes('/pc/notice/getNoticeList'));
  assert.equal(listCalls.length, 2);
  assert.equal(new URLSearchParams(listCalls[1]?.body ?? '').get('lastValue'), 'next-page');
});

test('不信任附件里的非 chaoxing 链接，也不会误匹配其他作业', async () => {
  const { fetchImpl } = harness([
    noticeBody({ workId: 58216071, url: 'http://evil.example/work?taskrefId=58216071' }),
  ]);
  const client = createChaoxingInboxClient({
    session: createCookieSession('UID=1'),
    fetchImpl,
  });

  const result = await client.findWorkEntry('58216071');
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error.message, /没有找到/);
});

test('附件入口必须是默认端口的 examApi/intoexamorwork', async () => {
  const badUrls = [
    'https://mooc1-api.chaoxing.com:8443/examApi/intoexamorwork?taskrefId=58216071',
    'https://mooc1-api.chaoxing.com/other/path?taskrefId=58216071',
  ];
  for (const url of badUrls) {
    const { fetchImpl } = harness([noticeBody({ workId: 58216071, url })]);
    const client = createChaoxingInboxClient({
      session: createCookieSession('UID=1'),
      fetchImpl,
    });
    const result = await client.findWorkEntry('58216071');
    assert.equal(result.ok, false, `不应接受 ${url}`);
  }
});

test('只匹配目标作业，其他作业的有效入口会被跳过', async () => {
  const { fetchImpl } = harness([noticeBody({ workId: 1, url: ENTRY_URL })]);
  const client = createChaoxingInboxClient({
    session: createCookieSession('UID=1'),
    fetchImpl,
  });
  const result = await client.findWorkEntry('58216071');
  assert.equal(result.ok, false);
});

test('个人空间里没有收件箱入口时返回 parse 错误', async () => {
  const client = createChaoxingInboxClient({
    session: createCookieSession('UID=1'),
    fetchImpl: async () => new Response('<html>no inbox</html>'),
  });
  const result = await client.findWorkEntry('58216071');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.kind, 'parse');
});
