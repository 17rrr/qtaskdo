import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeHtmlEntities } from './html.ts';
import {
  normalizeAssignmentUrl,
  normalizeStatus,
  parseDeadlineLabel,
  parseHomeworkHtml,
} from './parse.ts';

const TZ = 'Asia/Shanghai';
const NOW = new Date('2026-11-08T12:00:00+08:00');

function item(options: {
  workId?: string;
  title?: string;
  status?: string;
  course?: string;
  deadline?: string;
  extra?: string;
}): string {
  const workId = options.workId ?? '100';
  return `<li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=${workId}&msgId=0&courseId=1&clazzId=10&enc_task=aaa">
    <span class="spanImg"><img src="task-work.png"><i class="redPoint"></i></span>
    <div role="option">
      <p>${options.title ?? '第一章作业'}</p>
      <span class="status">${options.status ?? '未提交'}</span>
      <span>《${options.course ?? '数据结构'}》</span>
      <span class="fr">${options.deadline ?? '剩余7天'}</span>
    </div>${options.extra ?? ''}
  </li>`;
}

test('解析「我的作业」条目：标题、状态、课程、相对截止、ID', () => {
  const result = parseHomeworkHtml(item({}), { now: NOW, timeZone: TZ });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.assignments.length, 1);
  const assignment = result.assignments[0];
  assert.ok(assignment);
  assert.equal(assignment.title, '第一章作业');
  assert.equal(assignment.statusLabel, '未提交');
  assert.equal(assignment.status, 'pending');
  assert.equal(assignment.courseName, '数据结构');
  assert.equal(assignment.courseId, '1');
  assert.equal(assignment.classId, '10');
  assert.equal(assignment.externalId, '100');
  assert.equal(assignment.deadlineLabel, '剩余7天');
  assert.equal(assignment.dueAt, '2026-11-15T12:00:00+08:00');
  assert.equal(assignment.unread, true);
  assert.equal(
    assignment.url,
    'https://mooc1.chaoxing.com/mooc-ans/android/mtaskmsgspecial?taskrefId=100&msgId=0&courseId=1&clazzId=10&enc_task=aaa',
  );
});

test('解析 mooc2 结构：.overHidden2 标题 + .time 截止', () => {
  const html = `<li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=2&classId=20&workId=52900698&answerId=0&enc=xxx">
    <div class="tag icon-zy"></div>
    <div class="right-content">
      <p class="overHidden2 fl">实验二</p>
      <p class="status fl">待批阅</p>
    </div>
    <div class="time notOver"><img src="//mooc1.chaoxing.com/endTime.png">剩余90小时37分钟</div>
  </li>`;

  const result = parseHomeworkHtml(html, { now: NOW, timeZone: TZ });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const assignment = result.assignments[0];
  assert.ok(assignment);
  assert.equal(assignment.title, '实验二');
  assert.equal(assignment.status, 'submitted');
  assert.equal(assignment.externalId, '52900698');
  assert.equal(assignment.dueAt, '2026-11-12T06:37:00+08:00');
});

test('状态文案映射：pending / submitted / completed / overdue / unknown', () => {
  assert.equal(normalizeStatus('未交'), 'pending');
  assert.equal(normalizeStatus('未提交'), 'pending');
  assert.equal(normalizeStatus('待重做'), 'pending');
  assert.equal(normalizeStatus('待互评'), 'pending');
  assert.equal(normalizeStatus('待批阅'), 'submitted');
  assert.equal(normalizeStatus('已提交'), 'submitted');
  assert.equal(normalizeStatus('已完成'), 'completed');
  assert.equal(normalizeStatus('已批阅'), 'completed');
  assert.equal(normalizeStatus('已互评'), 'completed');
  assert.equal(normalizeStatus('已截止'), 'overdue');
  assert.equal(normalizeStatus('发生了什么'), 'unknown');
  assert.equal(normalizeStatus(''), 'unknown');
});

test('状态没有 class 时从文本里兜底识别', () => {
  const html = item({ status: '待批阅', extra: '<span aria-hidden="true">待批阅</span>' }).replace(
    '<span class="status">待批阅</span>',
    '<span aria-hidden="true">待批阅</span>',
  );
  const result = parseHomeworkHtml(html, { now: NOW, timeZone: TZ });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.assignments[0]?.statusLabel, '待批阅');
  assert.equal(result.assignments[0]?.status, 'submitted');
});

test('绿色已完成图标在没有状态文案时兜底为 completed', () => {
  const html = item({ status: '' }).replace('class="spanImg"', 'class="spanImg icon-zy-g"');
  const result = parseHomeworkHtml(html, { now: NOW, timeZone: TZ });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  // 空 status 元素会被 textOfElement 忽略；文本里也没有状态词。
  assert.equal(result.assignments[0]?.status, 'completed');
});

test('绝对截止时间：完整日期与缺年份日期', () => {
  assert.equal(
    parseDeadlineLabel('截止时间：2026-11-10 23:59', NOW, TZ),
    '2026-11-10T23:59:00+08:00',
  );
  assert.equal(
    parseDeadlineLabel('2026年11月10日 08:30', NOW, TZ),
    '2026-11-10T08:30:00+08:00',
  );
  assert.equal(
    parseDeadlineLabel('11月10日 08:30', NOW, TZ),
    '2026-11-10T08:30:00+08:00',
  );
});

test('缺年份日期跨年时加一年，但久远的历史日期不加', () => {
  assert.equal(
    parseDeadlineLabel('01-05 09:00', new Date('2026-12-20T12:00:00+08:00'), TZ),
    '2027-01-05T09:00:00+08:00',
  );
  // 11 月看 10 月的日期：这是历史作业，不能推成明年。
  assert.equal(parseDeadlineLabel('10-05 09:00', NOW, TZ), '2026-10-05T09:00:00+08:00');
});

test('相对截止时间支持天、小时、分钟，以及「剩余时间/约」前缀', () => {
  assert.equal(parseDeadlineLabel('剩余7天', NOW, TZ), '2026-11-15T12:00:00+08:00');
  assert.equal(parseDeadlineLabel('剩余90小时37分钟', NOW, TZ), '2026-11-12T06:37:00+08:00');
  assert.equal(parseDeadlineLabel('剩余1天2小时3分钟', NOW, TZ), '2026-11-09T14:03:00+08:00');
  assert.equal(parseDeadlineLabel('剩余时间：7天', NOW, TZ), '2026-11-15T12:00:00+08:00');
  assert.equal(parseDeadlineLabel('剩余约7天', NOW, TZ), '2026-11-15T12:00:00+08:00');
});

test('已截止、非法日期与无法识别的文案返回 null', () => {
  assert.equal(parseDeadlineLabel('已截止', NOW, TZ), null);
  assert.equal(parseDeadlineLabel('已过期', NOW, TZ), null);
  assert.equal(parseDeadlineLabel('02-30 09:00', NOW, TZ), null);
  assert.equal(parseDeadlineLabel('尽快', NOW, TZ), null);
  assert.equal(parseDeadlineLabel(null, NOW, TZ), null);
});

test('HTML 实体被解码，避免把 &amp; 写进标题', () => {
  const result = parseHomeworkHtml(item({ title: '第一章 &amp; 实验' }), {
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.assignments[0]?.title, '第一章 & 实验');
  assert.equal(decodeHtmlEntities('&#39;x&#x27;'), "'x'");
});

test('只接受 chaoxing.com 或配置基址的 https 链接', () => {
  assert.ok(normalizeAssignmentUrl('https://mooc1.chaoxing.com/a'));
  assert.ok(normalizeAssignmentUrl('https://mooc-ans.chaoxing.com/a'));
  assert.equal(normalizeAssignmentUrl('http://mooc1.chaoxing.com/a'), null);
  assert.equal(normalizeAssignmentUrl('https://evil.example.com/a'), null);
  assert.equal(normalizeAssignmentUrl('javascript:alert(1)'), null);

  // 校园镜像：相对链接按基址解析，基址是 https 时不允许 http。
  assert.equal(
    normalizeAssignmentUrl('/work/task?workId=1', 'https://mirror.example'),
    'https://mirror.example/work/task?workId=1',
  );
  assert.equal(normalizeAssignmentUrl('http://mirror.example/a', 'https://mirror.example'), null);

  // 本地测试端点允许 http，但只限基址主机。
  assert.equal(
    normalizeAssignmentUrl('/work/task', 'http://127.0.0.1:9999'),
    'http://127.0.0.1:9999/work/task',
  );
});

test('空 workId 不作为外部 ID，回退到 taskrefId', () => {
  const html = `<li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=1&amp;workId=&amp;taskrefId=42">
    <div role="option"><p>作业</p><span class="status">未交</span><span>《课程》</span></div>
  </li>`;
  const result = parseHomeworkHtml(html, { now: NOW, timeZone: TZ });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.assignments[0]?.externalId, '42');
});

test('标题里的书名号不会被当成课程名', () => {
  const html = `<li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=1&amp;workId=55">
    <div role="option">
      <p>《水浒传》读后感</p>
      <span class="status">未交</span>
      <span>《大学语文》</span>
      <span class="fr">剩余2天</span>
    </div>
  </li>`;
  const result = parseHomeworkHtml(html, { now: NOW, timeZone: TZ });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.assignments[0]?.courseName, '大学语文');
});

test('状态兜底不会把标题里的「已提交」当成状态', () => {
  const html = `<li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=1&amp;workId=56">
    <div role="option">
      <p>已提交材料补充说明</p>
      <span>未交</span>
      <span>《公文写作》</span>
    </div>
  </li>`;
  const result = parseHomeworkHtml(html, { now: NOW, timeZone: TZ });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.assignments[0]?.status, 'pending');
});

test('class 按 token 匹配，from-tip 不会被当成 fr', () => {
  const html = `<li onclick="goTask(this);" data="https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=1&amp;workId=57">
    <div role="option">
      <p>作业</p>
      <span class="status">未交</span>
      <span>《课程》</span>
      <span class="from-tip">剩余9天</span>
      <span class="fr">剩余2天</span>
    </div>
  </li>`;
  const result = parseHomeworkHtml(html, { now: NOW, timeZone: TZ });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.assignments[0]?.deadlineLabel, '剩余2天');
});

test('非法链接被跳过并给出 warning，合法条目仍然保留', () => {
  const html =
    item({ workId: '1' }) +
    item({ workId: '2' }).replace('https://mooc1.chaoxing.com', 'https://evil.example.com');
  const result = parseHomeworkHtml(html, { now: NOW, timeZone: TZ });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.assignments.length, 1);
  assert.equal(result.assignments[0]?.externalId, '1');
  assert.equal(result.warnings.length, 1);
});

test('同一页重复条目按外部 ID 去重', () => {
  const result = parseHomeworkHtml(item({ workId: '7' }) + item({ workId: '7' }), {
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.assignments.length, 1);
});

test('空的作业页识别为「没有作业」，页面改版则报 parse 错误', () => {
  const empty = parseHomeworkHtml('<html><body><div>暂无作业</div></body></html>', {
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(empty.ok, true);
  if (empty.ok) assert.deepEqual(empty.assignments, []);

  const changed = parseHomeworkHtml('<html><body><div>全新的页面结构</div></body></html>', {
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.error.kind, 'parse');

  // 通用「暂无数据」不能当作「没有作业」：页面改版时它可能仍然存在。
  const genericEmpty = parseHomeworkHtml('<html><body><div>暂无数据</div></body></html>', {
    now: NOW,
    timeZone: TZ,
  });
  assert.equal(genericEmpty.ok, false);
});
