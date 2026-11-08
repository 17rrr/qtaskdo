import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, type Store } from '../../store/index.ts';
import { importChaoxingAssignments } from './sync.ts';
import type { ChaoxingAssignment } from './types.ts';

const NOW = new Date('2026-11-08T12:00:00+08:00');
const TZ = 'Asia/Shanghai';

function freshStore(): Store {
  const store = openStore({ dataDir: ':memory:' });
  store.migrate();
  return store;
}

function assignment(overrides: Partial<ChaoxingAssignment> = {}): ChaoxingAssignment {
  return {
    externalId: 'work-1',
    title: '实验一',
    courseName: '数据结构',
    courseId: 'course-1',
    classId: 'class-1',
    statusLabel: '未交',
    status: 'pending',
    dueAt: '2026-11-09T09:00:00+08:00',
    deadlineLabel: '剩余20小时',
    url: 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=course-1&workId=work-1',
    unread: true,
    ...overrides,
  };
}

function run(store: Store, assignments: ChaoxingAssignment[], includeOverdue = false) {
  return importChaoxingAssignments(assignments, {
    store,
    now: () => NOW,
    includeOverdue,
  });
}

test('未交作业入库为 chaoxing 来源，带课程、状态、截止与链接', () => {
  const store = freshStore();
  const result = run(store, [assignment()]);

  assert.equal(result.inserted.length, 1);
  const todo = result.inserted[0];
  assert.ok(todo);
  assert.equal(todo.title, '实验一');
  assert.equal(todo.sourceKind, 'chaoxing');
  assert.equal(todo.sourceGroupId, 'course-1');
  assert.equal(todo.sourceSenderName, '数据结构');
  assert.equal(todo.sourceMessageId, 'work-1');
  assert.equal(todo.sourceUrl, assignment().url);
  assert.match(todo.sourceSnippet ?? '', /未交/);
  assert.match(todo.detail ?? '', /课程：数据结构/);
  assert.match(todo.detail ?? '', /状态：未交/);
  assert.equal(todo.needsReview, false);
  assert.equal(todo.priority, 'high', '20 小时内到期应标 high');
  store.close();
});

test('已提交、已完成、已截止状态不导入', () => {
  const store = freshStore();
  const result = run(store, [
    assignment({ externalId: 'a', status: 'submitted', statusLabel: '待批阅' }),
    assignment({ externalId: 'b', status: 'completed', statusLabel: '已完成' }),
    assignment({ externalId: 'c', status: 'overdue', statusLabel: '已截止' }),
  ]);
  assert.equal(result.inserted.length, 0);
  assert.equal(result.ignored, 3);
  store.close();
});

test('默认跳过已过期的未交作业，includeOverdue 时导入', () => {
  const store = freshStore();
  const expired = assignment({
    externalId: 'old',
    dueAt: '2026-11-01T09:00:00+08:00',
    deadlineLabel: '已截止',
  });

  const first = run(store, [expired]);
  assert.equal(first.inserted.length, 0);
  assert.equal(first.ignored, 1);

  const second = run(store, [expired], true);
  assert.equal(second.inserted.length, 1);
  assert.equal(second.inserted[0]?.dueAt, '2026-11-01T09:00:00+08:00');
  store.close();
});

test('状态未知或截止时间解析失败时标待确认', () => {
  const store = freshStore();
  const result = run(store, [
    assignment({ externalId: 'unknown', status: 'unknown', statusLabel: '奇怪状态' }),
    assignment({
      externalId: 'bad-due',
      status: 'pending',
      dueAt: null,
      deadlineLabel: '尽快',
    }),
  ]);

  assert.equal(result.inserted.length, 2);
  assert.equal(result.inserted[0]?.needsReview, true);
  assert.equal(result.inserted[1]?.needsReview, true);
  store.close();
});

test('重复同步不重复入库；标题/截止变化会更新，但保留用户的状态', () => {
  const store = freshStore();
  const first = run(store, [assignment()]);
  const created = first.inserted[0];
  assert.ok(created);
  store.updateTodo(created.id, { status: 'done' });

  const unchanged = run(store, [assignment()]);
  assert.equal(unchanged.inserted.length, 0);
  assert.equal(unchanged.updated.length, 0);
  assert.equal(unchanged.skipped, 1);

  const changed = run(store, [
    assignment({ title: '实验一（改）', dueAt: '2026-11-10T09:00:00+08:00' }),
  ]);
  assert.equal(changed.updated.length, 1);
  const updated = store.getTodo(created.id);
  assert.equal(updated?.title, '实验一（改）');
  assert.equal(updated?.dueAt, '2026-11-10T09:00:00+08:00');
  assert.equal(updated?.status, 'done', '同步不能把用户点过的完成重新打开');
  store.close();
});

test('并发冲突（唯一索引报错）时按已存在跳过，不把错误抛给上层', () => {
  const store = freshStore();
  const existing = store.insertTodo({
    title: '已有作业',
    detail: null,
    dueAt: null,
    priority: 'normal',
    needsReview: false,
    sourceGroupId: 'course-1',
    sourceSenderId: null,
    sourceSenderName: '数据结构',
    sourceMessageId: 'work-race',
    sourceSnippet: null,
    sourceKind: 'chaoxing',
    sourceUrl: null,
    aiConfidence: null,
  });

  let lookups = 0;
  const racingStore: Store = {
    ...store,
    findBySourceMessageId(sourceKind, sourceMessageId) {
      lookups += 1;
      // 第一次查重看不到（模拟另一个同步刚好插在查重和插入之间），
      // 插入失败后第二次查重能看到。
      return lookups === 1 ? null : store.findBySourceMessageId(sourceKind, sourceMessageId);
    },
    insertTodo() {
      throw new Error('UNIQUE constraint failed: todos.source_kind, todos.source_message_id');
    },
  };

  const result = importChaoxingAssignments(
    [assignment({ externalId: 'work-race' })],
    { store: racingStore, now: () => NOW },
  );
  assert.equal(result.inserted.length, 0);
  assert.equal(result.skipped, 1);
  assert.equal(store.getTodo(existing.id)?.title, '已有作业');
  store.close();
});

test('截止时间超过 24 小时时优先级为 normal', () => {
  const store = freshStore();
  const result = run(store, [assignment({ dueAt: '2026-11-12T09:00:00+08:00' })]);
  assert.equal(result.inserted[0]?.priority, 'normal');
  store.close();
});

test('平台已提交/已完成时，把本地 pending 待办回写为 done', () => {
  const store = freshStore();
  const created = run(store, [assignment()]).inserted[0];
  assert.ok(created);

  const result = run(store, [
    assignment({ status: 'completed', statusLabel: '已完成' }),
  ]);
  assert.equal(result.updated.length, 1);
  assert.equal(result.ignored, 0, '已有待办走对账路径，不算忽略');
  assert.equal(store.getTodo(created.id)?.status, 'done');
  store.close();
});

test('截止时间变化会清空 dueNotifiedAt，让新截止时间重新提醒', () => {
  const store = freshStore();
  const created = run(store, [assignment()]).inserted[0];
  assert.ok(created);
  store.updateTodo(created.id, { dueNotifiedAt: '2026-11-08T10:00:00+08:00' });

  run(store, [assignment({ dueAt: '2026-11-10T09:00:00+08:00' })]);
  const updated = store.getTodo(created.id);
  assert.equal(updated?.dueAt, '2026-11-10T09:00:00+08:00');
  assert.equal(updated?.dueNotifiedAt, null);
  store.close();
});

test('平台不再给出截止时间时保留最后一次已知值，并标待确认', () => {
  const store = freshStore();
  const created = run(store, [assignment()]).inserted[0];
  assert.ok(created);

  run(store, [assignment({ dueAt: null, deadlineLabel: null })]);
  const updated = store.getTodo(created.id);
  assert.equal(updated?.dueAt, '2026-11-09T09:00:00+08:00', '不能把旧截止时间抹掉');
  assert.equal(updated?.needsReview, true);
  store.close();
});

test('平台更新来源链接与优先级时会同步到已有待办', () => {
  const store = freshStore();
  const created = run(store, [assignment()]).inserted[0];
  assert.ok(created);
  assert.equal(created.priority, 'high');

  const newUrl =
    'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/task?courseId=course-1&workId=work-1&enc=new';
  run(store, [
    assignment({ dueAt: '2026-11-12T09:00:00+08:00', url: newUrl }),
  ]);
  const updated = store.getTodo(created.id);
  assert.equal(updated?.sourceUrl, newUrl);
  assert.equal(updated?.priority, 'normal');
  store.close();
});

test('未交但截止文案是「已截止」且无可解析时间时默认跳过', () => {
  const store = freshStore();
  const result = run(store, [
    assignment({ externalId: 'old-no-date', dueAt: null, deadlineLabel: '已截止' }),
  ]);
  assert.equal(result.inserted.length, 0);
  assert.equal(result.ignored, 1);
  store.close();
});
