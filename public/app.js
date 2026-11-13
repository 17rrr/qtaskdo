// qtaskdo 面板交互逻辑。
//
// 刻意保持无构建、无框架：这个项目的约束是「零构建步骤 + 零运行时依赖」，
// 一个本地单人面板不值得为此引入几百个依赖。用原生 ES 模块 + fetch 已经够。

import { createAnswerPanel } from './answers.js';

const STATUS_LABELS = { pending: '待办', done: '已完成', dismissed: '已忽略' };
const PRIORITY_LABELS = { low: '低', normal: '普通', high: '高' };

/** 登录状态文案：面板据此告诉用户「为什么没有作业」。 */
const LOGIN_LABELS = {
  unconfigured: '未配置账号',
  unknown: '未知',
  ok: '已登录',
  auth: '账号或密码错误',
  verification: '需要验证码',
  network: '网络不通',
};

const CREDENTIAL_LABELS = { env: '.env', settings: '面板设置', none: '未配置' };

const els = {
  status: document.getElementById('status'),
  loginState: document.getElementById('loginState'),
  credentialSource: document.getElementById('credentialSource'),
  serverTime: document.getElementById('serverTime'),
  errorsBox: document.getElementById('errorsBox'),
  errors: document.getElementById('errors'),
  filterStatus: document.getElementById('filterStatus'),
  filterKeyword: document.getElementById('filterKeyword'),
  refresh: document.getElementById('refresh'),
  list: document.getElementById('list'),
  assignmentCount: document.getElementById('assignmentCount'),
  template: document.getElementById('todoTemplate'),
};

const answerPanel = createAnswerPanel({ list: els.list, api, setStatus });

/** 内存里的上次数据，用于渲染与避免不必要的重绘 */
let assignments = [];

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
      setPassword('');
      throw new Error('口令错误，请刷新页面重新输入');
    }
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
    const obj = data !== null && typeof data === 'object' ? data : {};
    const code = typeof obj.error === 'string' ? obj.error : 'unknown';
    const message = typeof obj.message === 'string' && obj.message !== '' ? obj.message : null;
    const error = new Error(
      message === null ? `请求失败（${response.status}）：${code}` : message,
    );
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

function isOverdue(assignment) {
  if (assignment.dueAt === null || assignment.status !== 'pending') return false;
  const date = new Date(assignment.dueAt);
  return !Number.isNaN(date.getTime()) && date.getTime() < Date.now();
}

function isDueToday(assignment) {
  if (assignment.dueAt === null || assignment.status !== 'pending' || isOverdue(assignment)) {
    return false;
  }
  const date = new Date(assignment.dueAt);
  if (Number.isNaN(date.getTime())) return false;
  const now = new Date();
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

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

function renderAssignments() {
  els.list.textContent = '';
  els.list.setAttribute('aria-busy', 'false');
  els.assignmentCount.textContent = String(assignments.length);

  if (assignments.length === 0) {
    els.list.classList.add('is-empty');
    const empty = document.createElement('div');
    empty.className = 'empty';
    const title = document.createElement('strong');
    title.textContent = '这里还没有作业';
    empty.append(title);
    empty.append('学习通同步到未交作业后会出现在这里。');
    els.list.append(empty);
    return;
  }

  els.list.classList.remove('is-empty');

  const fragment = document.createDocumentFragment();
  for (const assignment of assignments) {
    const node = els.template.content.cloneNode(true);
    const article = node.querySelector('.todo');
    article.dataset.id = String(assignment.id);

    article.classList.toggle('is-done', assignment.status === 'done');
    article.classList.toggle('is-dismissed', assignment.status === 'dismissed');
    article.classList.toggle('is-overdue', isOverdue(assignment));
    article.classList.toggle('is-today', isDueToday(assignment));

    node.querySelector('.todo-title').textContent = assignment.title;

    const detailEl = node.querySelector('.todo-detail');
    if (assignment.detail === null || assignment.detail === '') {
      detailEl.remove();
    } else {
      detailEl.textContent = assignment.detail;
    }

    const meta = node.querySelector('.todo-meta');
    const addMeta = (text, cls) => {
      const span = document.createElement('span');
      span.textContent = text;
      if (cls !== undefined) span.className = cls;
      meta.append(span);
    };

    addMeta(STATUS_LABELS[assignment.status] ?? assignment.status);

    if (assignment.dueAt !== null) {
      const rel = relativeDue(assignment.dueAt);
      const dueClass = isOverdue(assignment) ? 'badge overdue' : 'badge due';
      addMeta(rel === null ? formatTime(assignment.dueAt) : rel, dueClass);
      addMeta(formatClock(assignment.dueAt));
    }

    if (assignment.priority !== null) {
      addMeta(
        PRIORITY_LABELS[assignment.priority] ?? assignment.priority,
        assignment.priority === 'high' ? 'badge high' : 'badge',
      );
    }

    if (assignment.needsReview) addMeta('待确认', 'badge review');

    // 来源：学习通课程与平台状态摘要。
    const source = node.querySelector('.todo-source');
    const bits = ['学习通'];
    if (assignment.courseName !== null) bits.push(assignment.courseName);
    if (assignment.summary !== null) bits.push(assignment.summary);

    const sourceUrl = safeChaoxingUrl(assignment.url);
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

    node.querySelector('.act-done').addEventListener('click', () => patchAssignment(assignment.id, { status: 'done' }));
    node.querySelector('.act-dismiss').addEventListener('click', () => patchAssignment(assignment.id, { status: 'dismissed' }));
    node.querySelector('.act-edit').addEventListener('click', () => editAssignment(assignment));
    node.querySelector('.act-delete').addEventListener('click', () => deleteAssignment(assignment.id));

    // 学习通作业都带「AI 答题」入口。生成草稿供人工核对，不自动提交。
    answerPanel.decorate(article, assignment);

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

async function loadAssignments() {
  const params = currentFilter();
  const data = await api(`/api/assignments?${params.toString()}`);
  assignments = data.assignments;
  renderAssignments();
}

async function loadStatus() {
  const status = await api('/api/status');

  els.loginState.textContent = LOGIN_LABELS[status.login.kind] ?? status.login.kind;
  els.loginState.className = `value ${status.login.kind === 'ok' ? 'ok' : 'off'}`;
  els.credentialSource.textContent =
    CREDENTIAL_LABELS[status.credentialSource] ?? status.credentialSource;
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

async function patchAssignment(id, patch) {
  try {
    await api(`/api/assignments/${String(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    await loadAssignments();
    setStatus('已保存');
  } catch (error) {
    setStatus(error.message, true);
  }
}

/**
 * 编辑作业：标题、详情、截止时间、优先级四项都要能改。
 * 取消任意一步即放弃本次编辑，不做部分保存。
 */
async function editAssignment(assignment) {
  const title = window.prompt('标题', assignment.title);
  if (title === null || title.trim() === '') return;

  const detail = window.prompt('详情（留空表示清除）', assignment.detail ?? '');
  if (detail === null) return;

  let dueDefault = '';
  if (assignment.dueAt !== null) {
    const date = new Date(assignment.dueAt);
    if (!Number.isNaN(date.getTime())) {
      const pad = (n) => String(n).padStart(2, '0');
      dueDefault = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
  }
  const dueInput = window.prompt('截止时间（留空表示无截止，格式 2025-10-28T15:00）', dueDefault);
  if (dueInput === null) return;

  const priorityInput = window.prompt('优先级（low / normal / high，留空表示不设）', assignment.priority ?? '');
  if (priorityInput === null) return;
  const priority = priorityInput.trim().toLowerCase();

  try {
    await api(`/api/assignments/${String(assignment.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        title: title.trim(),
        detail: detail.trim() === '' ? null : detail.trim(),
        dueAt: dueInput.trim() === '' ? null : dueInput.trim(),
        priority: priority === '' ? null : priority,
      }),
    });
    await loadAssignments();
    setStatus('已保存');
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function deleteAssignment(id) {
  if (!window.confirm('删除这条作业？此操作不可撤销。')) return;
  try {
    await api(`/api/assignments/${String(id)}`, { method: 'DELETE' });
    await loadAssignments();
    setStatus('已删除');
  } catch (error) {
    setStatus(error.message, true);
  }
}

async function refreshAll() {
  try {
    await Promise.all([loadStatus(), loadAssignments()]);
    setStatus(`已更新 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);
  } catch (error) {
    setStatus(error.message, true);
  }
}

els.refresh.addEventListener('click', refreshAll);
els.filterStatus.addEventListener('change', () => void loadAssignments());

let keywordTimer = null;
els.filterKeyword.addEventListener('input', () => {
  if (keywordTimer !== null) clearTimeout(keywordTimer);
  keywordTimer = setTimeout(() => void loadAssignments(), 250);
});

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
