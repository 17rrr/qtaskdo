// qtaskdo 面板交互逻辑。
//
// 刻意保持无构建、无框架：这个项目的约束是「零构建步骤 + 零运行时依赖」，
// 一个本地单人面板不值得为此引入几百个依赖。用原生 ES 模块 + fetch 已经够。

import { createAnswerPanel } from './answers.js';

const STATUS_LABELS = { pending: '待办', done: '已完成', dismissed: '已忽略' };
const PRIORITY_LABELS = { low: '低', normal: '普通', high: '高' };

const els = {
  status: document.getElementById('status'),
  aiState: document.getElementById('aiState'),
  chaoxingState: document.getElementById('chaoxingState'),
  serverTime: document.getElementById('serverTime'),
  errorsBox: document.getElementById('errorsBox'),
  errors: document.getElementById('errors'),
  createForm: document.getElementById('createForm'),
  filterStatus: document.getElementById('filterStatus'),
  filterKeyword: document.getElementById('filterKeyword'),
  refresh: document.getElementById('refresh'),
  list: document.getElementById('list'),
  todoCount: document.getElementById('todoCount'),
  template: document.getElementById('todoTemplate'),
};

const answerPanel = createAnswerPanel({ list: els.list, api, setStatus });

/** 内存里的上次数据，用于渲染与避免不必要的重绘 */
let todos = [];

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
    // 后端会在 message 里写人话，避免用户只看到裸错误码。
    const obj = data !== null && typeof data === 'object' ? data : {};
    const code = typeof obj.error === 'string' ? obj.error : 'unknown';
    const message = typeof obj.message === 'string' && obj.message !== '' ? obj.message : null;
    const error = new Error(
      message === null ? `请求失败（${response.status}）：${code}` : message,
    );
    // 正式提交的 incomplete 响应会带逐题原因，保留给面板展示。
    if (Array.isArray(obj.issues)) error.issues = obj.issues;
    error.code = code;
    throw error;
  }
  return data;
}

function formatTime(iso) {
  if (iso === null || iso === undefined || iso === '') return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

/** 只要时分秒。服务时间这一格很窄，完整日期会被省略号截断。 */
function formatClock(iso) {
  if (iso === null || iso === undefined || iso === '') return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

/** 截止时间是否已过（用于标红） */
function isOverdue(todo) {
  if (todo.dueAt === null || todo.status !== 'pending') return false;
  const date = new Date(todo.dueAt);
  return !Number.isNaN(date.getTime()) && date.getTime() < Date.now();
}

/** 截止时间是否在今天之内（未过期但临近，用琥珀色提示） */
function isDueToday(todo) {
  if (todo.dueAt === null || todo.status !== 'pending' || isOverdue(todo)) return false;
  const date = new Date(todo.dueAt);
  if (Number.isNaN(date.getTime())) return false;
  const now = new Date();
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

/** 相对时间，让「多久之后到期」一眼可读 */
function relativeDue(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const diffMs = date.getTime() - Date.now();
  const absMin = Math.abs(diffMs) / 60000;

  if (absMin < 1) return '刚刚';
  const unit = (n, label) => `${String(n)} ${label}`;
  let text;
  if (absMin < 60) text = unit(Math.round(absMin), '分钟');
  else if (absMin < 60 * 24) text = unit(Math.round(absMin / 60), '小时');
  else text = unit(Math.round(absMin / (60 * 24)), '天');

  return diffMs < 0 ? `已过期 ${text}` : `${text}后`;
}

function renderSkeleton() {
  els.list.textContent = '';
  els.list.classList.remove('is-empty');
  const box = document.createElement('div');
  box.className = 'skeleton';
  for (let i = 0; i < 3; i += 1) {
    const row = document.createElement('div');
    row.className = 'skeleton-row';
    box.append(row);
  }
  els.list.append(box);
}

/** 只放行 chaoxing.com 的 https 链接；作业来源 HTML 不可信。 */
function safeChaoxingUrl(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase();
    if (host !== 'chaoxing.com' && !host.endsWith('.chaoxing.com')) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function renderTodos() {
  els.list.textContent = '';
  els.list.setAttribute('aria-busy', 'false');

  // 计数徽标：让「现在有多少事」不点开也知道
  els.todoCount.textContent = String(todos.length);

  if (todos.length === 0) {
    els.list.classList.add('is-empty');
    const empty = document.createElement('div');
    empty.className = 'empty';
    const title = document.createElement('strong');
    title.textContent = '这里还没有待办';
    empty.append(title);
    empty.append('学习通同步的作业会出现在这里，也可以在右侧手动添加一条。');
    els.list.append(empty);
    return;
  }

  els.list.classList.remove('is-empty');

  const fragment = document.createDocumentFragment();
  for (const todo of todos) {
    const node = els.template.content.cloneNode(true);
    const article = node.querySelector('.todo');
    article.dataset.id = String(todo.id);

    // 左侧状态条按急迫度着色
    article.classList.toggle('is-done', todo.status === 'done');
    article.classList.toggle('is-dismissed', todo.status === 'dismissed');
    article.classList.toggle('is-overdue', isOverdue(todo));
    article.classList.toggle('is-today', isDueToday(todo));

    node.querySelector('.todo-title').textContent = todo.title;

    // 详情单独一行，不塞进元信息行
    const detailEl = node.querySelector('.todo-detail');
    if (todo.detail === null || todo.detail === '') {
      detailEl.remove();
    } else {
      detailEl.textContent = todo.detail;
    }

    // 元信息：状态、截止（含相对时间）、优先级、待确认
    const meta = node.querySelector('.todo-meta');
    const addMeta = (text, cls) => {
      const span = document.createElement('span');
      span.textContent = text;
      if (cls !== undefined) span.className = cls;
      meta.append(span);
    };

    addMeta(STATUS_LABELS[todo.status] ?? todo.status);

    if (todo.dueAt !== null) {
      const rel = relativeDue(todo.dueAt);
      const dueClass = isOverdue(todo) ? 'badge overdue' : 'badge due';
      addMeta(rel === null ? formatTime(todo.dueAt) : rel, dueClass);
      // 相对时间给「还有多久」，绝对时间给「几点」，两者互补
      addMeta(formatClock(todo.dueAt));
    }

    if (todo.priority !== null) {
      addMeta(PRIORITY_LABELS[todo.priority] ?? todo.priority, todo.priority === 'high' ? 'badge high' : 'badge');
    }

    if (todo.needsReview) addMeta('待确认', 'badge review');

    // 来源：学习通作业带课程与状态摘要；手工待办不显示来源行。
    const source = node.querySelector('.todo-source');
    const kind = todo.sourceKind;
    const bits = [];
    if (kind === 'chaoxing') {
      bits.push('学习通');
      if (todo.sourceCourseName !== null) bits.push(todo.sourceCourseName);
      if (todo.sourceSnippet !== null) bits.push(todo.sourceSnippet);
    }

    const sourceUrl = kind === 'chaoxing' ? safeChaoxingUrl(todo.sourceUrl) : null;
    if (bits.length === 0 && sourceUrl === null) {
      source.remove();
    } else {
      source.textContent = bits.join(' · ');
      if (sourceUrl !== null) {
        if (bits.length > 0) source.append(' · ');
        const link = document.createElement('a');
        link.href = sourceUrl;
        link.target = '_blank';
        link.rel = 'noreferrer noopener';
        link.textContent = '打开作业';
        source.append(link);
      }
    }

    node.querySelector('.act-done').addEventListener('click', () => patchTodo(todo.id, { status: 'done' }));
    node.querySelector('.act-dismiss').addEventListener('click', () => patchTodo(todo.id, { status: 'dismissed' }));
    node.querySelector('.act-edit').addEventListener('click', () => editTodo(todo));
    node.querySelector('.act-delete').addEventListener('click', () => deleteTodo(todo.id));

    // 学习通作业多一个「AI 答题」入口。生成草稿供人工核对，不自动提交。
    if (kind === 'chaoxing') {
      answerPanel.decorate(article, todo);
    }

    fragment.append(node);
  }
  els.list.append(fragment);
}

function currentFilter() {
  const params = new URLSearchParams();
  const status = els.filterStatus.value;
  if (status !== 'all') params.set('status', status);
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

async function loadStatus() {
  const status = await api('/api/status');

  els.aiState.textContent = status.aiEnabled ? '已启用' : '未配置';
  els.aiState.className = `value ${status.aiEnabled ? 'ok' : 'off'}`;

  els.chaoxingState.textContent = status.chaoxingEnabled ? '已启用' : '未配置';
  els.chaoxingState.className = `value ${status.chaoxingEnabled ? 'ok' : 'off'}`;

  els.serverTime.textContent = formatClock(status.now);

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
 * 编辑待办：标题、详情、截止时间、优先级四项都要能改。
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

// 搜索做防抖，避免每敲一个字都打一次请求
let keywordTimer = null;
els.filterKeyword.addEventListener('input', () => {
  if (keywordTimer !== null) clearTimeout(keywordTimer);
  keywordTimer = setTimeout(() => void loadTodos(), 250);
});

// 初始加载 + 状态轮询：发现同步/AI/HTTP 错误。
void (async () => {
  renderSkeleton();
  try {
    await refreshAll();
  } catch (error) {
    els.list.setAttribute('aria-busy', 'false');
    setStatus(error.message, true);
  }
  // 每 15 秒刷新状态与列表，随时看到新同步进来的作业。
  setInterval(() => {
    void refreshAll();
  }, 15_000);
})();
