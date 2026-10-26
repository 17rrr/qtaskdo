// qtaskdo 面板交互逻辑。
//
// 刻意保持无构建、无框架：这个项目的约束是「零构建步骤 + 运行时依赖只有 ws」，
// 一个本地单人面板不值得为此引入几百个依赖。用原生 ES 模块 + fetch 已经够。

const STATUS_LABELS = { pending: '待办', done: '已完成', dismissed: '已忽略' };
const PRIORITY_LABELS = { low: '低', normal: '普通', high: '高' };

const els = {
  status: document.getElementById('status'),
  conn: document.getElementById('conn'),
  lastMsg: document.getElementById('lastMsg'),
  buffers: document.getElementById('buffers'),
  aiState: document.getElementById('aiState'),
  pushState: document.getElementById('pushState'),
  errorsBox: document.getElementById('errorsBox'),
  errors: document.getElementById('errors'),
  createForm: document.getElementById('createForm'),
  filterStatus: document.getElementById('filterStatus'),
  filterGroup: document.getElementById('filterGroup'),
  filterKeyword: document.getElementById('filterKeyword'),
  refresh: document.getElementById('refresh'),
  list: document.getElementById('list'),
  template: document.getElementById('todoTemplate'),
  groupList: document.getElementById('groupList'),
  groupForm: document.getElementById('groupForm'),
  groupHint: document.getElementById('groupHint'),
  loadAvailable: document.getElementById('loadAvailable'),
};

/** 内存里的上次数据，用于渲染与避免不必要的重绘 */
let todos = [];
let groups = [];

function setStatus(text, isError) {
  els.status.textContent = text;
  els.status.classList.toggle('error', isError === true);
}

// 访问口令：存在 sessionStorage 里（关掉标签页就忘，不落磁盘持久化）。
// 只有配置了 HTTP_PASSWORD 的部署才需要；回环地址的默认部署不需要。
const PASSWORD_KEY = 'qtaskdo.password';

function getPassword() {
  try {
    return sessionStorage.getItem(PASSWORD_KEY) ?? '';
  } catch {
    // 隐私模式等场景 sessionStorage 可能不可用，退化为无口令
    return '';
  }
}

function setPassword(value) {
  try {
    if (value === '') sessionStorage.removeItem(PASSWORD_KEY);
    else sessionStorage.setItem(PASSWORD_KEY, value);
  } catch {
    // 存不下就只在本次请求里用，不阻断操作
  }
}

/**
 * 调 API。
 * `retried` 只允许一次 401 重试：用户输错口令时不能无限弹窗递归下去。
 */
async function api(path, options = {}, retried = false) {
  const password = getPassword();
  const response = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      // 服务端对 /api/* 统一校验 Bearer；没配口令时服务端不检查，空值无影响。
      ...(password === '' ? {} : { authorization: `Bearer ${password}` }),
      ...(options.headers ?? {}),
    },
  });

  if (response.status === 401) {
    if (retried) {
      // 已经重试过一次仍然 401：口令确实是错的，清掉并停止递归。
      setPassword('');
      throw new Error('口令错误，请刷新页面重新输入');
    }
    // 口令缺失或错误：提示输入并重试一次。
    // 这条路径是「配置了 HTTP_PASSWORD 的部署」的唯一入口，不能只报错不给入口。
    const entered = window.prompt('请输入面板访问口令（HTTP_PASSWORD）');
    if (entered !== null && entered !== '') {
      setPassword(entered);
      return api(path, options, true);
    }
    throw new Error('需要访问口令，但未提供');
  }

  const text = await response.text();
  const data = text === '' ? null : JSON.parse(text);
  if (!response.ok) {
    const reason = data !== null && typeof data === 'object' && 'error' in data ? data.error : 'unknown';
    throw new Error(`请求失败（${response.status}）：${reason}`);
  }
  return data;
}

function formatTime(iso) {
  if (iso === null || iso === undefined || iso === '') return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

/** 截止时间是否已过（用于标红） */
function isOverdue(todo) {
  if (todo.dueAt === null || todo.status !== 'pending') return false;
  const date = new Date(todo.dueAt);
  return !Number.isNaN(date.getTime()) && date.getTime() < Date.now();
}

function renderTodos() {
  els.list.textContent = '';
  if (todos.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '这里还没有待办';
    els.list.append(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const todo of todos) {
    const node = els.template.content.cloneNode(true);
    const article = node.querySelector('.todo');
    article.classList.toggle('done', todo.status === 'done');
    article.dataset.id = String(todo.id);

    node.querySelector('.todo-title').textContent = todo.title;

    // 元信息：状态、截止、优先级、待确认
    const meta = node.querySelector('.todo-meta');
    const addMeta = (text, cls) => {
      const span = document.createElement('span');
      span.textContent = text;
      if (cls !== undefined) span.className = cls;
      meta.append(span);
    };
    addMeta(STATUS_LABELS[todo.status] ?? todo.status);
    if (todo.dueAt !== null) {
      addMeta(`截止 ${formatTime(todo.dueAt)}`, isOverdue(todo) ? 'badge overdue' : undefined);
    }
    if (todo.priority !== null) {
      addMeta(PRIORITY_LABELS[todo.priority] ?? todo.priority, todo.priority === 'high' ? 'badge high' : 'badge');
    }
    if (todo.needsReview) addMeta('待确认', 'badge review');

    // 来源（用户故事 61）：群号、发送者、原话片段
    const source = node.querySelector('.todo-source');
    const bits = [];
    if (todo.sourceGroupId !== null) bits.push(`群 ${todo.sourceGroupId}`);
    if (todo.sourceSenderName !== null) bits.push(todo.sourceSenderName);
    if (todo.sourceSnippet !== null) bits.push(`「${todo.sourceSnippet}」`);
    source.textContent = bits.join(' · ');

    node.querySelector('.act-done').addEventListener('click', () => patchTodo(todo.id, { status: 'done' }));
    node.querySelector('.act-dismiss').addEventListener('click', () => patchTodo(todo.id, { status: 'dismissed' }));
    node.querySelector('.act-edit').addEventListener('click', () => editTodo(todo));
    node.querySelector('.act-delete').addEventListener('click', () => deleteTodo(todo.id));

    fragment.append(node);
  }
  els.list.append(fragment);
}

function currentFilter() {
  const params = new URLSearchParams();
  const status = els.filterStatus.value;
  if (status !== 'all') params.set('status', status);
  const group = els.filterGroup.value;
  if (group !== '') params.set('groupId', group);
  const keyword = els.filterKeyword.value.trim();
  if (keyword !== '') params.set('keyword', keyword);
  return params;
}

async function loadTodos() {
  const params = currentFilter();
  const data = await api(`/api/todos?${params.toString()}`);
  todos = data.todos;
  renderTodos();
}

async function loadGroups() {
  const data = await api('/api/groups');
  groups = data.groups;
  const previous = els.filterGroup.value;
  els.filterGroup.textContent = '';
  const all = document.createElement('option');
  all.value = '';
  all.textContent = '全部群';
  els.filterGroup.append(all);
  for (const group of groups) {
    const option = document.createElement('option');
    option.value = group.groupId;
    option.textContent = group.name === null ? `群 ${group.groupId}` : group.name;
    els.filterGroup.append(option);
  }
  els.filterGroup.value = previous;
  renderGroupList();
}

/** 关注群列表：每个群一个「取消关注」按钮（用户故事 10） */
function renderGroupList() {
  els.groupList.textContent = '';
  if (groups.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '还没有关注任何群';
    els.groupList.append(empty);
    return;
  }
  for (const group of groups) {
    const item = document.createElement('span');
    item.className = 'chip';
    const label = document.createElement('span');
    label.textContent = group.name === null ? `群 ${group.groupId}` : `${group.name}（${group.groupId}）`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = '取消关注';
    remove.addEventListener('click', () => void unwatchGroup(group.groupId));
    item.append(label, remove);
    els.groupList.append(item);
  }
}

async function watchGroup(groupId, name) {
  try {
    await api('/api/groups', {
      method: 'POST',
      body: JSON.stringify(name === undefined ? { groupId } : { groupId, name }),
    });
    await loadGroups();
    setStatus('已关注');
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function unwatchGroup(groupId) {
  try {
    await api(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
    await loadGroups();
    setStatus('已取消关注');
  } catch (error) {
    setStatus(error.message, true);
  }
}

/** 从 NapCat 拉取群列表供勾选（用户故事 9） */
async function loadAvailableGroups() {
  els.groupHint.hidden = false;
  els.groupHint.textContent = '正在从 NapCat 拉取群列表…';
  try {
    const data = await api('/api/groups/available');
    els.groupList.textContent = '';

    // 把可勾选的群列出来，已关注的不重复显示
    const unwatched = data.groups.filter((g) => !g.watched);
    if (unwatched.length === 0) {
      els.groupHint.textContent = 'NapCat 返回的群都已关注。';
      return;
    }
    els.groupHint.textContent = '点击群名即可关注：';
    for (const group of unwatched) {
      const item = document.createElement('span');
      item.className = 'chip clickable';
      item.textContent = group.groupName;
      item.addEventListener('click', () => void watchGroup(group.groupId, group.groupName));
      els.groupList.append(item);
    }
  } catch (error) {
    // 未配置 NapCat 时后端返回 503，这里给出可执行提示而不是空白
    els.groupHint.textContent = `${error.message}。可以手工输入群号。`;
  }
}

async function loadStatus() {
  const status = await api('/api/status');
  els.conn.textContent = { connected: '已连接', connecting: '连接中', disconnected: '未连接' }[status.connection] ?? status.connection;
  els.lastMsg.textContent = formatTime(status.lastMessageAt);
  const buffers = Object.entries(status.bufferCounts);
  els.buffers.textContent =
    buffers.length === 0 ? '空闲' : buffers.map(([group, count]) => `群${group}:${count}`).join(' ');
  els.aiState.textContent = status.aiEnabled ? '已启用' : '规则抽取';
  els.pushState.textContent = status.pushEnabled ? '已启用' : '未配置';

  const hasErrors = status.recentErrors.length > 0;
  els.errorsBox.hidden = !hasErrors;
  els.errors.textContent = '';
  for (const error of status.recentErrors) {
    const item = document.createElement('li');
    item.textContent = `[${formatTime(error.at)}] ${error.source}: ${error.message}`;
    els.errors.append(item);
  }
}

async function patchTodo(id, patch) {
  try {
    await api(`/api/todos/${String(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    await loadTodos();
    setStatus('已保存');
  } catch (error) {
    setStatus(error.message, true);
  }
}

/**
 * 编辑待办（用户故事 58：标题、详情、截止时间、优先级四项都要能改）。
 *
 * 用 prompt 串联四次输入而不是做一个编辑弹窗：这一版优先保证「四项都能改」，
 * 交互形态后续可以换成表单。取消任意一步即放弃本次编辑，不做部分保存。
 */
async function editTodo(todo) {
  const title = window.prompt('标题', todo.title);
  if (title === null || title.trim() === '') return;

  const detail = window.prompt('详情（留空表示清除）', todo.detail ?? '');
  if (detail === null) return;

  // datetime-local 需要 yyyy-MM-ddTHH:mm，把 ISO 转成本地时间显示
  let dueDefault = '';
  if (todo.dueAt !== null) {
    const date = new Date(todo.dueAt);
    if (!Number.isNaN(date.getTime())) {
      const pad = (n) => String(n).padStart(2, '0');
      dueDefault = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
  }
  const dueInput = window.prompt('截止时间（留空表示无截止，格式 2025-10-28T15:00）', dueDefault);
  if (dueInput === null) return;

  const priorityInput = window.prompt('优先级（low / normal / high，留空表示不设）', todo.priority ?? '');
  if (priorityInput === null) return;
  const priority = priorityInput.trim().toLowerCase();

  try {
    await api(`/api/todos/${String(todo.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        title: title.trim(),
        detail: detail.trim() === '' ? null : detail.trim(),
        dueAt: dueInput.trim() === '' ? null : dueInput.trim(),
        priority: priority === '' ? null : priority,
      }),
    });
    await loadTodos();
    setStatus('已保存');
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function deleteTodo(id) {
  if (!window.confirm('删除这条待办？此操作不可撤销。')) return;
  try {
    await api(`/api/todos/${String(id)}`, { method: 'DELETE' });
    await loadTodos();
    setStatus('已删除');
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function createTodo(event) {
  event.preventDefault();
  const form = new FormData(els.createForm);
  const title = String(form.get('title') ?? '').trim();
  if (title === '') return;

  const payload = { title };
  const detail = String(form.get('detail') ?? '').trim();
  if (detail !== '') payload.detail = detail;
  const dueRaw = String(form.get('dueAt') ?? '').trim();
  if (dueRaw !== '') payload.dueAt = dueRaw;
  const priority = String(form.get('priority') ?? '').trim();
  if (priority !== '') payload.priority = priority;

  try {
    await api('/api/todos', { method: 'POST', body: JSON.stringify(payload) });
    els.createForm.reset();
    await loadTodos();
    setStatus('已添加');
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function refreshAll() {
  try {
    await Promise.all([loadStatus(), loadTodos()]);
    setStatus(`已更新 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);
  } catch (error) {
    setStatus(error.message, true);
  }
}

els.createForm.addEventListener('submit', createTodo);
els.refresh.addEventListener('click', refreshAll);
els.filterStatus.addEventListener('change', () => void loadTodos());
els.filterGroup.addEventListener('change', () => void loadTodos());
els.loadAvailable.addEventListener('click', () => void loadAvailableGroups());
els.groupForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = new FormData(els.groupForm);
  const groupId = String(form.get('groupId') ?? '').trim();
  if (groupId === '') return;
  void watchGroup(groupId).then(() => els.groupForm.reset());
});

// 搜索做防抖，避免每敲一个字都打一次请求
let keywordTimer = null;
els.filterKeyword.addEventListener('input', () => {
  if (keywordTimer !== null) clearTimeout(keywordTimer);
  keywordTimer = setTimeout(() => void loadTodos(), 250);
});

// 初始加载 + 状态轮询（用户故事 63：发现管道静默）
void (async () => {
  try {
    await loadGroups();
    await refreshAll();
  } catch (error) {
    setStatus(error.message, true);
  }
  // 每 15 秒刷新状态与列表，随时看到新进来的待办
  setInterval(() => {
    void refreshAll();
  }, 15_000);
})();
