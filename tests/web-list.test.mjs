import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAssignmentList } from '../public/assignment-list.js';

function fixture() {
  let filter = 'pending';
  const requests = [];
  const renders = [];
  const list = createAssignmentList({
    readQuery: () => filter,
    readRows(key, signal) {
      const { promise, resolve, reject } = Promise.withResolvers();
      requests.push({ key, signal, resolve, reject });
      return promise;
    },
    onQueryChange: () => renders.push('loading'),
    onRows: (rows) => renders.push(rows.map((row) => row.id)),
  });
  return { list, requests, renders, setFilter(value) { filter = value; } };
}

test('慢的旧筛选不能覆盖新列表；旧响应即使忽略 abort 也不会写界面', async () => {
  const { list, requests, renders, setFilter } = fixture();
  const past = list.load();
  setFilter('all');
  const current = list.load();
  requests[1].resolve([{ id: 2 }]);
  await current;
  requests[0].resolve([{ id: 1 }]);
  await past;
  assert.equal(requests[0].signal.aborted, true);
  assert.deepEqual(renders, ['loading', 'loading', [2]]);
});

test('不显示的作业不能批量操作，结果为空或切换筛选时也会清理勾选', async () => {
  const { list, requests, setFilter } = fixture();
  const first = list.load();
  requests[0].resolve([{ id: 1 }, { id: 2 }]);
  await first;
  list.setSelected(1, true);
  list.setSelected(99, true);
  assert.deepEqual(list.selectedIds(), [1]);

  const visible = list.load();
  requests[1].resolve([]);
  await visible;
  assert.deepEqual(list.selectedIds(), []);

  const next = list.load();
  requests[2].resolve([{ id: 3 }]);
  await next;
  list.setSelected(3, true);
  setFilter('done');
  const pending = list.load();
  assert.deepEqual(list.selectedIds(), []);
  list.setSelected(3, true);
  assert.equal(list.isSelected(3), false);
  requests[3].resolve([]);
  await pending;
});

test('输入防抖期间丢弃旧错误；当前筛选的真实错误仍传给界面', async () => {
  const { list, requests, renders, setFilter } = fixture();
  const previous = list.load();
  setFilter('keyword=new');
  requests[0].reject(new Error('stale'));
  await previous;
  const current = list.load();
  requests[1].reject(new Error('current'));
  await assert.rejects(current, /current/);
  assert.deepEqual(renders, ['loading', 'loading', []]);
});
