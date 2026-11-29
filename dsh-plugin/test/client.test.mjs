/** 作业面板的筛选、请求归属、人工确认和滚动容器回归；测试只使用内存 fixture。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const API = '/qtaskdo-plugin/api';

/** 只执行测试显式挂载的组件；独立实例持有各自的 hooks 与 effect 清理。 */
function createReactShim() {
  let runtime;

  function createElement(type, props, ...children) {
    const merged = { ...(props || {}) };
    if (children.length === 1) merged.children = children[0];
    else if (children.length > 1) merged.children = children;
    return { type, props: merged };
  }

  function depsChanged(previous, next) {
    if (previous === undefined || next === undefined) return true;
    if (previous.length !== next.length) return true;
    return previous.some((value, index) => !Object.is(value, next[index]));
  }

  function useState(initial) {
    const index = runtime.index;
    runtime.index += 1;
    if (runtime.hooks[index] === undefined) {
      runtime.hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
    }
    const owner = runtime;
    const slot = owner.hooks[index];
    const set = (next) => {
      const value = typeof next === 'function' ? next(slot.value) : next;
      if (Object.is(value, slot.value)) return;
      slot.value = value;
      owner.dirty = true;
    };
    return [slot.value, set];
  }

  function useMemo(factory, deps) {
    const index = runtime.index;
    runtime.index += 1;
    const slot = runtime.hooks[index];
    if (slot === undefined || depsChanged(slot.deps, deps)) {
      runtime.hooks[index] = { deps, value: factory() };
    }
    return runtime.hooks[index].value;
  }

  function useCallback(fn, deps) {
    return useMemo(() => fn, deps);
  }

  function useRef(initial) {
    const index = runtime.index;
    runtime.index += 1;
    if (runtime.hooks[index] === undefined) runtime.hooks[index] = { current: initial };
    return runtime.hooks[index];
  }

  function useEffect(fn, deps) {
    const index = runtime.index;
    runtime.index += 1;
    const slot = runtime.hooks[index];
    if (slot === undefined || depsChanged(slot.deps, deps)) {
      const next = { deps };
      runtime.hooks[index] = next;
      runtime.effects.push(() => { slot?.cleanup?.(); next.cleanup = fn(); });
    }
  }

  return {
    createElement,
    useState,
    useMemo,
    useCallback,
    useRef,
    useEffect,
    useInstance(instance) { runtime = instance; },
  };
}

/** 让 fetch / 状态更新这类微任务跑完。 */
async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function instance() { return { hooks: [], index: 0, effects: [], dirty: false }; }

async function settle(shim, component, props, runtime) {
  for (let pass = 0; pass < 20; pass += 1) {
    runtime.index = 0;
    runtime.effects = [];
    runtime.dirty = false;
    shim.useInstance(runtime);
    const tree = component(props);
    for (const effect of runtime.effects) effect();
    await flush();
    if (!runtime.dirty) return tree;
  }
  throw new Error('组件在 20 次渲染内没有稳定下来');
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node !== 'object') return;
  visit(node);
  // 子组件（SetupCard 等）不展开：它们的 hook 顺序不该混进本组件的渲染。
  if (typeof node.type === 'function') return;
  walk(node.props === undefined ? undefined : node.props.children, visit);
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node.type === 'function') return '';
  return textOf(node.props === undefined ? undefined : node.props.children);
}

function findAll(node, predicate) {
  const found = [];
  walk(node, (element) => {
    if (predicate(element)) found.push(element);
  });
  return found;
}

function fakeResponse(body) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(body),
  };
}

function makeAssignments(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    title: '作业 ' + String(index + 1),
    actions: { draft: { allowed: true }, submit: { allowed: true } },
    courseName: '数据结构',
    dueAt: new Date(Date.UTC(2026, 10, 15 + index, 4, 0, 0)).toISOString(),
    status: 'pending',
    summary: '未提交',
  }));
}

/**
 * 装好浏览器环境并取出列表页组件。
 *
 * 返回值里的 `requests` 记录面板真正发出的 URL——用来断言「取数不截断」。
 */
async function mountPage(t, options = {}) {
  const assignments = options.assignments ?? makeAssignments(47);
  const requests = [];
  const storage = new Map(options.storage ?? []);
  const dictionaries = new Map();
  let language = options.language ?? 'zh';
  const originalDocument = globalThis.document;
  globalThis.document = { documentElement: { lang: language } };
  let loaderCall = null;

  const originalWindow = globalThis.window;
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });
  globalThis.window = {
    // client.js 在模块顶层调用 load；这里接住它，稍后手动执行 factory。
    __ModuleLoader__: { load: (definition) => { loaderCall = definition; } },
    localStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null; },
      setItem(key, value) { storage.set(key, value); },
    },
    confirm: () => true,
  };
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    requests.push(String(url));
    const stub = options.fetch?.(String(url), init);
    if (stub !== undefined) return stub;
    if (String(url).startsWith(API + '/assignments')) return fakeResponse({ assignments });
    if (String(url) === API + '/status') {
      return fakeResponse({ login: { kind: 'ok' }, credentialSource: 'settings', recentErrors: [] });
    }
    if (String(url) === API + '/settings') {
      return fakeResponse({
        configured: true,
        locked: false,
        source: 'settings',
        usernameMasked: '138****123',
        path: 'data/settings.json',
      });
    }
    return fakeResponse({});
  });

  const shim = createReactShim();
  // 每次带不同 query 导入，让模块重新执行，模块级状态不会在用例之间串味。
  await import('../client.js?' + randomUUID());
  assert.ok(loaderCall !== null, 'client.js 应通过 window.__ModuleLoader__ 注册');

  const registered = {};
  const ctx = {
    effect(callback) { return callback(); },
    locale: {
      register(ns, dicts) { dictionaries.set(ns, dicts); return () => dictionaries.delete(ns); },
      bind(ns) {
        return (key, params = {}) => {
          const template = dictionaries.get(ns)?.[language]?.[key];
          assert.equal(typeof template, 'string', '缺少 ' + language + ' 文案：' + key);
          return template.replace(/\{(\w+)\}/g, (_, name) => {
            assert.ok(Object.hasOwn(params, name), '缺少插值参数：' + name);
            return String(params[name]);
          });
        };
      },
    },
    slots: {
      inject(_name, callback) { return callback(); },
      register(definition, component) {
        registered[definition.name + ':' + String(definition.key ?? definition.id ?? '')] = { definition, component };
        return () => {};
      },
    },
  };
  loaderCall.factory((name) => {
    if (name === 'react') return shim;
    throw new Error('unexpected require: ' + name);
  }).apply(ctx);

  const entry = registered['main:qtaskdo'];
  assert.ok(entry, '列表页应注册到 main slot 的 qtaskdo key');
  assert.equal(entry.definition.locale, 'qtaskdo');
  const translate = ctx.locale.bind(entry.definition.locale);

  const root = instance();
  let detail = null;
  function unmount(owner) { for (const slot of owner?.hooks ?? []) slot?.cleanup?.(); }
  function unmountDetail() { unmount(detail?.preview); unmount(detail?.runtime); detail = null; }
  t.after(() => { unmountDetail(); unmount(root); });
  const children = new Map();
  t.after(() => { for (const owner of children.values()) unmount(owner); });
  const render = () => settle(shim, entry.component, { t: translate }, root);
  async function renderChild(name) {
    const element = findAll(await render(), (node) => typeof node.type === 'function' && node.type.name === name)[0];
    assert.ok(element);
    if (!children.has(name)) children.set(name, instance());
    return settle(shim, element.type, element.props, children.get(name));
  }
  async function renderDetail() {
    const tree = await render();
    const entry = findAll(tree, (node) => typeof node.type === 'function' && node.props.assignmentId != null)[0];
    if (!entry || (detail && detail.key !== entry.props.key)) unmountDetail();
    if (!entry) return null;
    detail ??= { key: entry.props.key, runtime: instance() };
    const panel = await settle(shim, entry.type, entry.props, detail.runtime);
    const preview = findAll(panel, (node) => node.type.name === 'DraftPreview')[0];
    if (preview) {
      // 把实际挂载的子组件展开到测试树，保留它自己的 hooks 和卸载时机。
      detail.preview ??= instance();
      Object.assign(preview, await settle(shim, preview.type, preview.props, detail.preview));
    } else {
      unmount(detail.preview);
      detail.preview = null;
    }
    return panel;
  }
  return { render, renderDetail, renderChild, requests, storage, dictionaries,
    sidebarLabel: registered['sidebar.panellist:qtaskdo'].definition.label,
    setLocale: (id) => { language = id; document.documentElement.lang = id; },
  };
}

test('默认仅未完成：47 条作业全部显示，取数不截断', async (t) => {
  const { render, requests } = await mountPage(t);
  const tree = await render();

  const selects = findAll(tree, (element) => element.type === 'select');
  assert.equal(selects.length, 2, '应有「拉取范围」和「显示条数」两个下拉');
  assert.equal(selects[0].props.value, 'pending');
  assert.equal(selects[1].props.value, '0');
  assert.ok(requests.some((url) => url.includes('status=pending')), '默认只拉取未完成作业');
  assert.match(textOf(tree), /待办共 47 条/);

  const rows = findAll(tree, (element) => element.type === 'button' && textOf(element) === '查看详情');
  assert.equal(rows.length, 47);

  assert.ok(
    requests.some((url) => url.includes('limit=500')),
    '面板应一次拉满上限，才能在截断时显示真实总数',
  );
});

test('面板在高度受限的主 slot 中提供独立的纵向滚动容器', async (t) => {
  const { render } = await mountPage(t);
  const tree = await render();

  assert.equal(tree.props.style.flex, '1 1 0%');
  assert.equal(tree.props.style.minHeight, 0);
  assert.equal(tree.props.style.overflowY, 'auto');
  assert.match(textOf(tree), /学习通作业/);
  assert.match(textOf(tree), /作业 47/);
});

test('切换到「全部作业」后拉取全部状态并持久化选择', async (t) => {
  const { render, requests, storage } = await mountPage(t);
  let tree = await render();

  const scope = findAll(tree, (element) => element.type === 'select')[0];
  scope.props.onChange({ target: { value: 'all' } });
  tree = await render();

  const selects = findAll(tree, (element) => element.type === 'select');
  assert.equal(selects[0].props.value, 'all');
  assert.ok(requests.some((url) => url.includes('status=all')), '切换后请求必须拉取全部状态');
  assert.equal(storage.get('qtaskdo.assignmentScope'), 'all');
  assert.match(textOf(tree), /全部作业共 47 条/);
});

test('保存过的拉取范围在下次打开面板时生效', async (t) => {
  const { render, requests, storage } = await mountPage(t, {
    storage: [['qtaskdo.assignmentScope', 'all']],
  });
  const tree = await render();
  const scope = findAll(tree, (element) => element.type === 'select')[0];

  assert.equal(scope.props.value, 'all');
  assert.ok(requests.some((url) => url.includes('status=all')));
  assert.equal(storage.get('qtaskdo.assignmentScope'), 'all');
});

test('选 10 条后只渲染 10 行，并显示真实总数', async (t) => {
  const { render, storage } = await mountPage(t);
  let tree = await render();

  const select = findAll(tree, (element) => element.type === 'select')[1];
  select.props.onChange({ target: { value: '10' } });
  tree = await render();

  assert.equal(
    findAll(tree, (element) => element.type === 'button' && textOf(element) === '查看详情').length,
    10,
  );
  assert.match(textOf(tree), /显示前 10 条（待办共 47 条）/);
  assert.equal(storage.get('qtaskdo.displayLimit'), '10', '选择应写进 localStorage');
});

test('保存过的条数在下次打开面板时生效', async (t) => {
  const { render } = await mountPage(t, { storage: [['qtaskdo.displayLimit', '10']] });
  const tree = await render();

  const select = findAll(tree, (element) => element.type === 'select')[1];
  assert.equal(select.props.value, '10');
  assert.equal(
    findAll(tree, (element) => element.type === 'button' && textOf(element) === '查看详情').length,
    10,
  );
});

test('被截断藏起来的作业不会留在勾选里', async (t) => {
  const { render } = await mountPage(t);
  let tree = await render();

  // 勾第 30 条（截断到 10 条后它就看不见了）。
  const checkboxes = findAll(tree, (element) => element.type === 'input' && element.props.type === 'checkbox');
  checkboxes[29].props.onChange();
  tree = await render();
  assert.match(textOf(tree), /已选 1 条/);

  const select = findAll(tree, (element) => element.type === 'select')[1];
  select.props.onChange({ target: { value: '10' } });
  tree = await render();

  assert.doesNotMatch(
    textOf(tree),
    /已选 1 条/,
    '看不见的作业不能还留在勾选里，否则批量操作会改到用户没看见的记录',
  );
});

function button(tree, label, index = 0) {
  const buttons = findAll(tree, (node) => node.type === 'button' && textOf(node) === label);
  assert.ok(buttons[index], '缺少按钮：' + label);
  return buttons[index].props;
}

function scope(tree, value) {
  findAll(tree, (node) => node.type === 'select')[0].props.onChange({ target: { value } });
}

function textarea(tree) { return findAll(tree, (node) => node.type === 'textarea')[0]; }

for (const outcome of ['success', 'error']) {
  test('过期的列表响应不能覆盖新筛选：' + outcome, async (t) => {
    const old = Promise.withResolvers();
    let signal;
    const page = await mountPage(t, {
      fetch(url, init) {
        if (url.includes('status=pending')) { signal = init.signal; return old.promise; }
        if (url.includes('status=all')) return fakeResponse({ assignments: [{ id: 2, title: '新范围作业' }] });
      },
    });
    scope(await page.render(), 'all');
    assert.match(textOf(await page.render()), /新范围作业/);
    // 故意无视 abort 并交付旧结果，验证迟到响应本身也失去发布权。
    if (outcome === 'success') old.resolve(fakeResponse({ assignments: [{ id: 1, title: '旧范围作业' }] }));
    else old.reject(new Error('旧读取失败'));
    await flush();
    const final = textOf(await page.render());
    assert.match(final, /新范围作业/);
    assert.doesNotMatch(final, /旧范围作业|旧读取失败/);
    assert.equal(signal?.aborted, true);
  });
}

for (const action of ['sync', 'batch']) {
  test('筛选切换后进行中的写操作仍刷新当前列表：' + action, async (t) => {
    const reply = Promise.withResolvers();
    const page = await mountPage(t, {
      assignments: makeAssignments(2),
      fetch: (url) => (url === API + '/sync' || url === API + '/assignments/batch') ? reply.promise : undefined,
    });
    let tree = await page.render();
    if (action === 'sync') {
      void button(tree, '立即同步').onClick();
    } else {
      findAll(tree, (node) => node.props.type === 'checkbox')[0].props.onChange();
      tree = await page.render();
      button(tree, '标记完成').onClick();
    }
    scope(tree, 'all');
    await page.render();
    const count = page.requests.length;
    reply.resolve(fakeResponse(action === 'sync'
      ? { ok: true, status: 'success', inserted: 0, updated: 0, skipped: 0, ignored: 0 }
      : { succeeded: [1], failed: [] }));
    await flush();
    await page.render();
    const refreshed = page.requests.slice(count).filter((url) => url.includes('/assignments?'));
    assert.equal(refreshed.length, 1);
    assert.match(refreshed[0], /status=all/);
  });
}

for (const [label, status, body, expected] of [
  ['成功无新增', 200, { ok: true, status: 'success', inserted: 0, updated: 0, skipped: 0, ignored: 0 }, /同步完成：新增 0/],
  ['上游失败', 502, { ok: false, status: 'failed', error: 'sync_failed', reason: 'auth', message: 'test' }, /登录.*失效/],
  ['运行时作废', 409, { ok: false, status: 'cancelled', error: 'sync_cancelled', message: 'test' }, /同步已取消/],
  ['旧版全零失败', 200, { ok: false, inserted: 0, updated: 0, skipped: 0, ignored: 0 }, /同步失败/],
]) {
  test('同步反馈区分：' + label, async (t) => {
    const page = await mountPage(t, {
      fetch: (url) => url === API + '/sync' ? new Response(JSON.stringify(body), { status }) : undefined,
    });
    await button(await page.render(), '立即同步').onClick();
    const content = textOf(await page.render());
    assert.match(content, expected);
    if (!body.ok) assert.doesNotMatch(content, /同步完成/);
  });
}

function detailFixture(t, override) {
  const assignments = makeAssignments(2);
  return mountPage(t, {
    assignments,
    fetch(url, init) {
      const match = /^\/qtaskdo-plugin\/api\/assignments\/(\d+)(?:\/(\w+))?$/.exec(url);
      if (!match) return;
      const id = Number(match[1]);
      const endpoint = match[2] || 'detail';
      const stub = override?.(id, endpoint, init);
      if (stub !== undefined) return stub;
      if (endpoint === 'detail') return fakeResponse(assignments[id - 1]);
      if (endpoint === 'questions') return fakeResponse({ questions: [{ externalId: 'q' + id, index: 1, stem: '题目' + id }] });
      throw new Error('未设置测试响应：' + url);
    },
  });
}

for (const [label, status, actions, canDraft, canSubmit, reason] of [
  ['已完成可以再提交，但不能写草稿', 'done', { draft: { allowed: false, code: 'not_savable' }, submit: { allowed: true } }, false, true, /只有待办/],
  ['未配置的待办以服务端为准', 'pending', { draft: { allowed: false, code: 'chaoxing_not_configured' }, submit: { allowed: false, code: 'chaoxing_not_configured' } }, false, false, /配置账号/],
  ['规则缺失保留只读', 'pending', undefined, false, false, /未获得作业操作规则/],
  ['独立展示新服务端的禁用原因', 'pending', { draft: { allowed: true }, submit: { allowed: false, code: 'future_rule', message: '服务端的具体原因' } }, true, false, /服务端的具体原因/],
]) {
  test('详情使用服务端操作规则：' + label, async (t) => {
    let writes = 0;
    const page = await detailFixture(t, (id, endpoint, init) => {
      if (endpoint === 'detail') return fakeResponse({ id, title: '规则验证', status, actions });
      if (init.method === 'POST') writes++;
    });
    button(await page.render(), '查看详情').onClick();
    const detail = await page.renderDetail();
    assert.match(textOf(detail), /题目1/);
    assert.match(textOf(detail), reason);
    assert.equal(findAll(detail, (node) => node.type === 'button' && textOf(node) === '预览学习通草稿').length, status === 'pending' ? 1 : 0);
    const draft = button(detail, '保存到学习通草稿');
    const submit = button(detail, '正式提交');
    const agent = button(detail, '交给 agent 作答');
    assert.equal(draft.disabled, !canDraft);
    assert.equal(agent.disabled, !canDraft);
    assert.equal(submit.disabled, !canSubmit);
    if (!canDraft) { await draft.onClick(); await agent.onClick(); }
    if (!canSubmit) { submit.onClick(); assert.doesNotMatch(textOf(await page.renderDetail()), /确认正式提交？/); }
    assert.equal(writes, 0);
    assert.ok(!page.requests.some((url) => url.endsWith('/agent')));
  });
}

test('打开和刷新预览只 GET 草稿，保留填空位置、本地编辑和人工确认', async (t) => {
  const questions = [
    { questionId: 'q1', index: 1, stem: '选择排序方法', options: [{ label: 'A', text: '归并' }, { label: 'B', text: '快排' }], answers: ['A · 归并'] },
    { questionId: 'blanks', index: 2, stem: '填写三个空', options: [], answers: ['甲', '', '丙'] },
    { questionId: 'essay', index: 3, stem: '给出证明', options: [], answers: [] },
    { questionId: 'empty', index: 4, stem: '填写两个空', options: [], answers: ['', ''] },
  ];
  const reads = [];
  const page = await detailFixture(t, (_id, endpoint, init) => {
    if (endpoint === 'draft') { reads.push(init); return fakeResponse({ ok: true, questions }); }
  });
  const confirm = t.mock.method(window, 'confirm', () => true);
  button(await page.render(), '查看详情').onClick();
  textarea(await page.renderDetail()).props.onChange({ target: { value: '尚未保存的本地答案' } });
  button(await page.renderDetail(), '正式提交').onClick();
  let detail = await page.renderDetail();
  assert.equal(reads.length, 0);
  assert.equal(button(detail, '预览学习通草稿')['aria-expanded'], false);
  const before = page.requests.length;
  button(detail, '预览学习通草稿').onClick();
  detail = await page.renderDetail();
  const preview = findAll(detail, (node) => node.type === 'section' && node.props['aria-label'] === '学习通草稿（只读）')[0];
  assert.ok(preview);
  assert.equal(textarea(preview), undefined);
  assert.deepEqual(findAll(preview, (node) => node.type === 'button').map(textOf), ['刷新草稿']);
  assert.match(textOf(preview), /1\. 选择排序方法A\. 归并B\. 快排已保存的答案A · 归并/);
  assert.match(textOf(preview), /部分作答（已填 2\/3 空）第 1 空 · 甲第 2 空 · 未填第 3 空 · 丙/);
  assert.match(textOf(preview), /3\. 给出证明未作答/);
  assert.match(textOf(preview), /4\. 填写两个空未作答第 1 空 · 未填第 2 空 · 未填/);

  page.setLocale('en');
  detail = await page.renderDetail();
  assert.match(textOf(detail), /Partially answered \(2 of 3 blanks filled\).*Blank 2 · Empty/);
  questions[1].answers[1] = 'agent 后来保存的答案';
  button(detail, 'Refresh draft').onClick();
  detail = await page.renderDetail();
  assert.match(textOf(detail), /Blank 2 · agent 后来保存的答案/);
  assert.doesNotMatch(textOf(detail), /Partially answered/);
  assert.doesNotMatch(textOf(detail), /Submit this assignment\?/);
  assert.equal(textarea(detail), undefined);
  button(detail, 'Hide draft preview').onClick();
  detail = await page.renderDetail();
  assert.match(textOf(detail), /Submit this assignment\?/);
  assert.doesNotMatch(textOf(detail), /agent 后来保存的答案/);
  assert.equal(textarea(detail).props.value, '尚未保存的本地答案');
  assert.deepEqual(page.requests.slice(before), [API + '/assignments/1/draft', API + '/assignments/1/draft']);
  assert.deepEqual(reads.map((init) => [init.method ?? 'GET', init.body]), [['GET', undefined], ['GET', undefined]]);
  assert.equal(confirm.mock.callCount(), 0);
});

test('切换作业取消在途的草稿刷新，新作业按需打开并可重试读取', async (t) => {
  const late = Promise.withResolvers();
  const reads = [];
  let refreshSignal;
  const page = await detailFixture(t, (id, endpoint, init) => {
    if (endpoint !== 'draft') return;
    reads.push([id, init.method ?? 'GET']);
    const attempt = reads.filter(([requestedId]) => requestedId === id).length;
    if (id === 1 && attempt === 2) { refreshSignal = init.signal; return late.promise; }
    if (id === 2 && attempt === 1) return new Response(JSON.stringify({ error: 'unavailable', message: '测试读取超时' }), { status: 502 });
    return fakeResponse({ ok: true, questions: [{ questionId: 'same-id', index: 1, stem: '远端题目' + id, options: [], answers: ['草稿答案' + id] }] });
  });
  const list = await page.render();
  button(list, '查看详情', 0).onClick();
  button(await page.renderDetail(), '预览学习通草稿').onClick();
  let detail = await page.renderDetail();
  assert.match(textOf(detail), /草稿答案1/);
  button(detail, '刷新草稿').onClick();
  assert.match(textOf(await page.renderDetail()), /正在逐题读取学习通草稿/);
  button(list, '查看详情', 1).onClick();
  detail = await page.renderDetail();
  assert.equal(refreshSignal.aborted, true);
  assert.doesNotMatch(textOf(detail), /远端题目1|草稿答案1/);
  assert.deepEqual(reads, [[1, 'GET'], [1, 'GET']]);
  button(detail, '预览学习通草稿').onClick();
  detail = await page.renderDetail();
  assert.match(textOf(detail), /读取学习通草稿失败。 测试读取超时/);
  button(detail, '重试读取草稿').onClick();
  assert.match(textOf(await page.renderDetail()), /草稿答案2/);

  late.resolve(fakeResponse({ ok: true, questions: [{ questionId: 'same-id', index: 1, stem: '迟到的旧题', options: [], answers: ['迟到的旧答案'] }] }));
  await flush();
  detail = await page.renderDetail();
  assert.match(textOf(detail), /草稿答案2/);
  assert.doesNotMatch(textOf(detail), /远端题目1|草稿答案1|迟到的旧|测试读取超时/);
  assert.deepEqual(reads, [[1, 'GET'], [1, 'GET'], [2, 'GET'], [2, 'GET']]);
});

test('切换详情隔离题目、答案和确认；新作业取题失败时也不能提交旧作业答案', async (t) => {
  const bQuestions = Promise.withResolvers();
  let recovered = false;
  const writes = [];
  const page = await detailFixture(t, (id, endpoint, init) => {
    if (id === 2 && endpoint === 'questions' && !recovered) return bQuestions.promise;
    if (endpoint === 'submit') {
      writes.push({ id, body: JSON.parse(init.body) });
      return fakeResponse({ submitted: 1 });
    }
  });
  let tree = await page.render();
  button(tree, '查看详情', 0).onClick();
  let detail = await page.renderDetail();
  textarea(detail).props.onChange({ target: { value: 'A 答案' } });
  button(await page.renderDetail(), '正式提交').onClick();
  assert.match(textOf(await page.renderDetail()), /确认正式提交/);
  button(tree, '查看详情', 1).onClick();
  detail = await page.renderDetail();
  assert.doesNotMatch(textOf(detail), /确认正式提交|题目1/);
  bQuestions.reject(new Error('B 取题失败'));
  await flush();
  detail = await page.renderDetail();
  assert.match(textOf(detail), /B 取题失败/);
  assert.match(textOf(detail), /作业 2/, '已读到的本作业标题仍可见');
  assert.equal(textarea(detail), undefined, '失败不能重新显示旧题及可写表单');
  assert.deepEqual(writes, []);

  recovered = true;
  button(detail, '刷新').onClick();
  detail = await page.renderDetail();
  assert.equal(textarea(detail).props.value, '');
  textarea(detail).props.onChange({ target: { value: 'B 答案' } });
  button(await page.renderDetail(), '正式提交').onClick();
  await button(await page.renderDetail(), '确认提交').onClick();
  assert.deepEqual(writes, [{ id: 2, body: { confirm: true, answers: [{ questionId: 'q2', index: 1, answer: 'B 答案' }] } }]);
});

test('已发出的写入归原作业；切换后完成不改新详情，只刷新当前筛选', async (t) => {
  const reply = Promise.withResolvers();
  let request;
  const page = await detailFixture(t, (id, endpoint, init) => {
    if (endpoint === 'submit') { request = { id, init }; return reply.promise; }
  });
  let tree = await page.render();
  button(tree, '查看详情').onClick();
  textarea(await page.renderDetail()).props.onChange({ target: { value: 'A' } });
  button(await page.renderDetail(), '正式提交').onClick();
  const sent = button(await page.renderDetail(), '确认提交').onClick();
  scope(tree, 'all');
  tree = await page.render();
  button(tree, '查看详情', 1).onClick();
  textarea(await page.renderDetail()).props.onChange({ target: { value: 'B' } });
  const before = page.requests.length;
  reply.resolve(fakeResponse({ message: 'A 的提交完成' }));
  await sent;
  const b = await page.renderDetail();
  assert.equal(request.id, 1);
  assert.equal(request.init.signal?.aborted ?? false, false);
  assert.equal(textarea(b).props.value, 'B');
  assert.doesNotMatch(textOf(b), /A 的提交完成|done/);
  assert.ok(page.requests.slice(before).some((url) => url.includes('status=all')));
});

for (const outcome of ['success', 'error']) {
  test('切换详情后原作业的取题不再影响已打开的作业：' + outcome, async (t) => {
    const aQuestions = Promise.withResolvers();
    let signal;
    const page = await detailFixture(t, (id, endpoint, init) => {
      if (id === 1 && endpoint === 'questions') { signal = init.signal; return aQuestions.promise; }
    });
    const tree = await page.render();
    button(tree, '查看详情', 0).onClick();
    await page.renderDetail();
    button(tree, '查看详情', 1).onClick();
    assert.match(textOf(await page.renderDetail()), /题目2/);

    if (outcome === 'success') aQuestions.resolve(fakeResponse({ questions: [{ externalId: 'q1', stem: '旧题目' }] }));
    else aQuestions.reject(new Error('旧作业读取失败'));
    await flush();
    const b = textOf(await page.renderDetail());
    assert.match(b, /题目2/);
    assert.doesNotMatch(b, /旧题目|旧作业读取失败/);
    assert.equal(signal?.aborted, true);
  });
}

test('确认后修改答案必须重新确认，正式提交只会发送重新核对的快照', async (t) => {
  const sent = [];
  const page = await detailFixture(t, (id, endpoint, init) => {
    if (endpoint === 'submit') {
      sent.push({ id, payload: JSON.parse(init.body) });
      return fakeResponse({ submitted: 1 });
    }
  });
  button(await page.render(), '查看详情').onClick();
  textarea(await page.renderDetail()).props.onChange({ target: { value: 'A' } });
  button(await page.renderDetail(), '正式提交').onClick();
  let detail = await page.renderDetail();
  assert.match(textOf(detail), /确认正式提交/);
  textarea(detail).props.onChange({ target: { value: '修正' } });
  detail = await page.renderDetail();
  assert.doesNotMatch(textOf(detail), /确认正式提交/);
  assert.deepEqual(sent, []);

  button(detail, '正式提交').onClick();
  const confirm = button(await page.renderDetail(), '确认提交').onClick;
  await Promise.all([confirm(), confirm()]);
  assert.deepEqual(sent, [{ id: 1, payload: { confirm: true, answers: [{ questionId: 'q1', index: 1, answer: '修正' }] } }]);
});

test('中英文使用宿主 locale：切换不丢答案、已显示提示重译、日期随语言而变，作业原文保留', async (t) => {
  const assignments = makeAssignments(1);
  const page = await mountPage(t, {
    assignments,
    fetch(url) {
      if (url === API + '/assignments/1') return fakeResponse(assignments[0]);
      if (url === API + '/assignments/1/questions') return fakeResponse({ questions: [{
        externalId: 'q1', index: 1, stem: '请阅读以下原文', options: [{ label: 'A', text: '原始选项' }],
        type: 'single_choice', typeLabel: '单选题',
      }] });
    },
  });
  const tree = await page.render();
  button(tree, '查看详情').onClick();
  const zh = await page.renderDetail();
  button(zh, '正式提交').onClick();
  assert.match(textOf(await page.renderDetail()), /还有 1 道题没有答案/);

  page.setLocale('en');
  assert.equal(page.sidebarLabel(), 'Homework');
  const enList = textOf(await page.render());
  const format = (lang) => new Intl.DateTimeFormat(lang, {
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
  }).format(new Date(assignments[0].dueAt));
  assert.ok(textOf(tree).includes(format('zh')));
  assert.ok(enList.includes(format('en')));
  assert.match(enList, /View details/);
  assert.match(enList, /作业 1/);
  assert.match(enList, /数据结构/);
  assert.doesNotMatch(enList, /查看详情|拉取范围|显示条数|学习通账号/);
  assert.match(textOf(await page.renderChild('StatusStrip')), /Chaoxing: Signed in/);
  assert.match(textOf(await page.renderChild('SetupCard')), /Chaoxing account/);

  const en = await page.renderDetail();
  assert.match(textOf(en), /Answers missing: 1/);
  assert.match(textOf(en), /Single choice/);
  assert.match(textOf(en), /请阅读以下原文/);
  assert.match(textOf(en), /原始选项/);
  assert.match(textarea(en).props.placeholder, /Enter your answer/);
  textarea(en).props.onChange({ target: { value: '未改写的答案' } });
  button(await page.renderDetail(), 'Submit assignment').onClick();
  assert.match(textOf(await page.renderDetail()), /Submit this assignment\?/);
  page.setLocale('zh');
  const switched = await page.renderDetail();
  assert.equal(textarea(switched).props.value, '未改写的答案');
  assert.match(textOf(switched), /确认正式提交/);

  const { en: english, zh: chinese } = page.dictionaries.get('qtaskdo');
  const placeholders = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
  assert.deepEqual(Object.keys(english).sort(), Object.keys(chinese).sort());
  for (const [key, value] of Object.entries(english)) {
    assert.equal(typeof value, 'string', key);
    assert.ok(value.trim() && chinese[key].trim(), key);
    assert.deepEqual(placeholders(value), placeholders(chinese[key]), key);
  }
});

test('插件样式仅使用主题别名；危险、警告和成功状态能随宿主切换', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /#(?:[a-f\d]{3}){1,2}\b|\brgba?\s*\(/i);
  const references = [...source.matchAll(/var\(([^)]+)\)/g)].map((match) => match[1]);
  assert.ok(references.length > 0);
  for (const ref of references) assert.match(ref, /^--dsw-alias-[a-z\d-]+$/);
  for (const token of ['button-primary-fill', 'label-on-color', 'state-error-primary', 'state-warn-primary', 'state-success-primary']) {
    assert.ok(references.includes('--dsw-alias-' + token), token);
  }
});

test('正式提交回执未知：不打断已发请求，跨关闭重开仍保护对应作业，其他作业正常', async (t) => {
  const reply = Promise.withResolvers();
  let writes = 0;
  const page = await detailFixture(t, (id, endpoint) => {
    if (endpoint === 'submit' || endpoint === 'draft') { writes++; return reply.promise; }
  });
  let list = await page.render();
  button(list, '查看详情', 0).onClick();
  textarea(await page.renderDetail()).props.onChange({ target: { value: 'A' } });
  button(await page.renderDetail(), '正式提交').onClick();
  const inFlight = button(await page.renderDetail(), '确认提交').onClick();

  button(list, '查看详情', 1).onClick();
  await page.renderDetail();
  reply.resolve(new Response(JSON.stringify({ error: 'unknown', message: '上游回执未抵达' }), { status: 502 }));
  await inFlight;
  const other = await page.renderDetail();
  assert.equal(button(other, '保存到学习通草稿').disabled, false);
  assert.equal(button(other, '正式提交').disabled, false);
  assert.doesNotMatch(textOf(other), /结果未知/);
  button(other, '关闭').onClick();
  assert.equal(await page.renderDetail(), null);

  list = await page.render();
  button(list, '查看详情', 0).onClick();
  const guarded = await page.renderDetail();
  assert.match(textOf(guarded), /结果未知.*学习通核验/);
  for (const label of ['保存到学习通草稿', '正式提交', '交给 agent 作答']) {
    assert.equal(button(guarded, label).disabled, true);
    await button(guarded, label).onClick();
  }
  assert.equal(writes, 1);
  assert.equal(page.requests.includes('/qtaskdo-plugin/agent'), false);
  assert.doesNotMatch(textOf(await page.renderDetail()), /确认正式提交/);
  page.setLocale('en');
  assert.match(textOf(await page.renderDetail()), /previous submission outcome is unknown/);
});

test('明确拒绝完整性校验不会把作业误锁为未知：可以改正答案再确认', async (t) => {
  const writes = [];
  const page = await detailFixture(t, (_id, endpoint, init) => {
    if (endpoint !== 'submit') return;
    writes.push(JSON.parse(init.body));
    if (writes.length === 1) {
      return new Response(JSON.stringify({ error: 'incomplete', message: '平台要求补全' }), { status: 400 });
    }
    return fakeResponse({ submitted: 1 });
  });
  button(await page.render(), '查看详情').onClick();
  textarea(await page.renderDetail()).props.onChange({ target: { value: 'A' } });
  button(await page.renderDetail(), '正式提交').onClick();
  await button(await page.renderDetail(), '确认提交').onClick();
  let detail = await page.renderDetail();
  assert.match(textOf(detail), /平台要求补全/);
  assert.equal(button(detail, '保存到学习通草稿').disabled, false);
  assert.equal(button(detail, '正式提交').disabled, false);
  textarea(detail).props.onChange({ target: { value: '修改后' } });
  button(await page.renderDetail(), '正式提交').onClick();
  await button(await page.renderDetail(), '确认提交').onClick();
  detail = await page.renderDetail();
  assert.match(textOf(detail), /已正式提交 1 道题/);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].answers[0].answer, '修改后');
});

for (const operation of ['draft', 'submit']) {
  test('写操作在途时跨关闭重开仍互斥，成功或确定失败后释放：' + operation, async (t) => {
    const delayed = Promise.withResolvers();
    let hits = 0;
    const page = await detailFixture(t, (_id, endpoint) => {
      if (endpoint === 'draft' || endpoint === 'submit') { hits++; return delayed.promise; }
    });
    button(await page.render(), '查看详情', 0).onClick();
    textarea(await page.renderDetail()).props.onChange({ target: { value: 'A' } });
    let detail = await page.renderDetail();
    let sent;
    if (operation === 'draft') sent = button(detail, '保存到学习通草稿').onClick();
    else {
      button(detail, '正式提交').onClick();
      detail = await page.renderDetail();
      sent = button(detail, '确认提交').onClick();
    }

    button(detail, '关闭').onClick();
    assert.equal(await page.renderDetail(), null);
    button(await page.render(), '查看详情', 1).onClick();
    const other = await page.renderDetail();
    assert.equal(button(other, '保存到学习通草稿').disabled, false);
    assert.equal(button(other, '正式提交').disabled, false);
    button(await page.render(), '查看详情', 0).onClick();
    const same = await page.renderDetail();
    const save = button(same, operation === 'draft' ? '正在保存…' : '保存到学习通草稿');
    const submit = button(same, operation === 'submit' ? '正在提交…' : '正式提交');
    assert.equal(save.disabled, true);
    assert.equal(submit.disabled, true);
    assert.equal(button(same, '交给 agent 作答').disabled, true);
    assert.equal(hits, 1);

    delayed.resolve(operation === 'draft' ? fakeResponse({ saved: 1 }) :
      new Response(JSON.stringify({ error: 'incomplete', message: '平台拒绝了提交' }), { status: 400 }));
    await sent;
    const next = await page.renderDetail();
    assert.equal(button(next, '保存到学习通草稿').disabled, false);
    assert.equal(button(next, '正式提交').disabled, false);
    assert.doesNotMatch(textOf(next), /结果未知/);
  });
}
