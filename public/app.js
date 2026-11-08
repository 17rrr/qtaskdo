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
  chaoxingState: document.getElementById('chaoxingState'),
  pushState: document.getElementById('pushState'),
  serverTime: document.getElementById('serverTime'),
  errorsBox: document.getElementById('errorsBox'),
  errors: document.getElementById('errors'),
  createForm: document.getElementById('createForm'),
  filterStatus: document.getElementById('filterStatus'),
  filterGroup: document.getElementById('filterGroup'),
  filterKeyword: document.getElementById('filterKeyword'),
  refresh: document.getElementById('refresh'),
  list: document.getElementById('list'),
  todoCount: document.getElementById('todoCount'),
  template: document.getElementById('todoTemplate'),
  groupList: document.getElementById('groupList'),
  groupForm: document.getElementById('groupForm'),
  groupHint: document.getElementById('groupHint'),
  loadAvailable: document.getElementById('loadAvailable'),
  napcatStage: document.getElementById('napcatStage'),
  napcatHint: document.getElementById('napcatHint'),
  napcatConfigure: document.getElementById('napcatConfigure'),
  napcatRefresh: document.getElementById('napcatRefresh'),
  napcatWebui: document.getElementById('napcatWebuiLink'),
  napcatDetail: document.getElementById('napcatDetail'),
  napcatTarget: document.getElementById('napcatTarget'),
  napcatStart: document.getElementById('napcatStart'),
  napcatStop: document.getElementById('napcatStop'),
  napcatQrcode: document.getElementById('napcatQrcode'),
  napcatQrcodeImg: document.getElementById('napcatQrcodeImg'),
  napcatQrcodeTip: document.getElementById('napcatQrcodeTip'),
  napcatLogBox: document.getElementById('napcatLogBox'),
  napcatLog: document.getElementById('napcatLog'),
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
    // 后端会在 message 里写人话（例如「无法解析配置，为避免覆盖你已有的配置，本次未做任何修改」）。
    // 只用 error 的话用户看到的是 configure_failed / EPERM 这种裸标识，等于没说。
    const obj = data !== null && typeof data === 'object' ? data : {};
    const code = typeof obj.error === 'string' ? obj.error : 'unknown';
    const message = typeof obj.message === 'string' && obj.message !== '' ? obj.message : null;
    throw new Error(message === null ? `请求失败（${response.status}）：${code}` : message);
  }
  return data;
}

function formatTime(iso) {
  if (iso === null || iso === undefined || iso === '') return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', { hour12: false });
}

/**
 * 只要时分秒。
 * 状态网格里的单元格很窄，完整日期会被 ellipsis 截成 `2026/10/27 13:28:...`，
 * 反而看不出时刻。日期对「服务时间」这一格没有意义。
 */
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
    empty.append('群消息进来后会自动出现在这里，也可以在右侧手动添加一条。');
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

    // 来源：群消息 / 学习通作业 / 手工录入。按 sourceKind 渲染，
    // 避免把学习通的课程 ID 误显示成「群」。
    const source = node.querySelector('.todo-source');
    const kind = todo.sourceKind ?? 'qq_group';
    const bits = [];
    if (kind === 'chaoxing') {
      bits.push('学习通');
      if (todo.sourceSenderName !== null) bits.push(todo.sourceSenderName);
      if (todo.sourceSnippet !== null) bits.push(todo.sourceSnippet);
    } else if (kind === 'qq_group') {
      if (todo.sourceGroupId !== null) bits.push(`群 ${todo.sourceGroupId}`);
      if (todo.sourceSenderName !== null) bits.push(todo.sourceSenderName);
      if (todo.sourceSnippet !== null) bits.push(`「${todo.sourceSnippet}」`);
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

  const connLabels = { connected: '已连接', connecting: '连接中', disconnected: '未连接' };
  els.conn.textContent = connLabels[status.connection] ?? status.connection;
  els.conn.className = `value ${status.connection === 'connected' ? 'ok' : 'off'}`;

  els.lastMsg.textContent = status.lastMessageAt === null ? '无' : formatClock(status.lastMessageAt);

  const buffers = Object.entries(status.bufferCounts);
  els.buffers.textContent =
    buffers.length === 0 ? '空闲' : buffers.map(([group, count]) => `群${group}:${count}`).join(' ');
  els.buffers.className = `value ${buffers.length === 0 ? 'off' : 'ok'}`;

  els.aiState.textContent = status.aiEnabled ? '已启用' : '规则抽取';
  els.aiState.className = `value ${status.aiEnabled ? 'ok' : 'off'}`;

  els.chaoxingState.textContent = status.chaoxingEnabled ? '已启用' : '未配置';
  els.chaoxingState.className = `value ${status.chaoxingEnabled ? 'ok' : 'off'}`;

  els.pushState.textContent = status.pushEnabled ? '已启用' : '未配置';
  els.pushState.className = `value ${status.pushEnabled ? 'ok' : 'off'}`;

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
  renderSkeleton();
  try {
    await loadGroups();
    await refreshAll();
    await loadNapCat();
    await loadNapCatProcess();
  } catch (error) {
    els.list.setAttribute('aria-busy', 'false');
    setStatus(error.message, true);
  }
  // 每 15 秒刷新状态与列表，随时看到新进来的待办。
  // NapCat 状态也一起刷新：用户可能在 NapCat 那边登录/改配置，这里要跟着变。
  setInterval(() => {
    void refreshAll();
    void loadNapCat();
    void loadNapCatProcess();
  }, 15_000);
})();

// ── NapCat 接入引导 ─────────────────────────────────────────
//
// 四种状态对应四组操作：未安装 → 给下载指引；未登录 → 提示扫码；
// 未配置 → 给「一键写入配置」；已连接 → 收起操作，只显示地址。
// 本程序不下载、不打包 NapCat，只操作它的配置文件。

const NAPCAT_STAGE_LABELS = {
  not_installed: '未检测到',
  no_account: '待登录',
  not_configured: '待配置',
  configured_offline: '待连接',
  connected: '已连接',
};

const NAPCAT_STAGE_CLASS = {
  not_installed: 'muted',
  no_account: 'warn',
  not_configured: 'warn',
  configured_offline: 'warn',
  connected: 'ok',
};

// 两个渲染函数各自只拿到一半信息：二维码兜底需要「阶段」+「登录阶段」同时成立
let napcatView = null;
let napcatProcess = null;
// qrcode.png 可能只有 0 字节或写了一半（就是它刚被创建的那一刻），
// hasQrcode 只查存在性与 mtime，拦不住。解码出来是空图，<img> 会渲染成破图框。
// 记住「哪一张坏过」而不是一个布尔：同一张坏图不该每轮轮询弹一下，
// 但换了一张新图就必须重新给它机会。
let napcatQrcodeBrokenSrc = null;

async function loadNapCat() {
  try {
    const view = await api('/api/napcat');
    renderNapCat(view);
  } catch (error) {
    els.napcatStage.textContent = '检测失败';
    els.napcatStage.className = 'stage-chip muted';
    els.napcatHint.textContent = error.message;
    els.napcatConfigure.hidden = true;
  }
}

function renderNapCat(view) {
  napcatView = view;

  els.napcatStage.textContent = NAPCAT_STAGE_LABELS[view.stage] ?? view.stage;
  els.napcatStage.className = `stage-chip ${NAPCAT_STAGE_CLASS[view.stage] ?? 'muted'}`;
  els.napcatHint.textContent = view.hint;

  // 只有「已安装 + 有账号 + 还没配」时才给一键按钮：其它状态下点了也没意义
  els.napcatConfigure.hidden = view.stage !== 'not_configured';
  els.napcatConfigure.className = 'primary';
  els.napcatConfigure.textContent =
    view.accounts.length > 1 ? `写入配置（${String(view.accounts.length)} 个账号）` : '一键写入配置';

  // 没装 NapCat 时连「启动」都不该给
  els.napcatStart.hidden = view.stage === 'not_installed';

  // 已连接后把地址收起来，减少噪音；未连接时展开，方便用户复制到 NapCat 里
  els.napcatDetail.hidden = view.stage === 'not_installed';
  els.napcatDetail.open = view.stage !== 'connected';
  els.napcatTarget.textContent = view.targetUrl;

  refreshNapcatWebuiLink();
}

async function configureNapCat() {
  els.napcatConfigure.disabled = true;
  els.napcatConfigure.textContent = '写入中…';
  try {
    const result = await api('/api/napcat/configure', { method: 'POST', body: JSON.stringify({}) });
    const failed = result.results.filter((r) => r.error !== null);
    if (failed.length > 0) {
      // 部分账号失败：把原因也说出来，别只报是哪几个号
      const detail = failed.map((r) => `${r.qq}（${r.error}）`).join('、');
      setStatus(`部分账号写入失败：${detail}`, true);
    } else {
      // 后端已经算好了提示（含「需要重启 NapCat」这句）
      setStatus(result.message);
    }
    renderNapCat(result.status);
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    els.napcatConfigure.disabled = false;
  }
}

// ── NapCat 进程控制 ────────────────────────────────────────
//
// 状态由后端从子进程与日志推断，前端只负责展示与发指令。
// 二维码由 NapCat 写到 cache/qrcode.png，后端读成 data URL 传回来。

const LOGIN_PHASE_LABELS = {
  unknown: '未登录',
  launching: '启动中',
  waiting_qrcode: '等待扫码',
  qrcode_scanned: '等待确认',
  logged_in: '已登录',
  error: '登录出错',
};

async function loadNapCatProcess() {
  try {
    const status = await api('/api/napcat/process');
    renderNapCatProcess(status);

    // 有二维码且还没登录时才去取图，避免每轮都传一遍 base64
    if (status.hasQrcode && status.loginPhase !== 'logged_in') {
      await loadNapCatQrcode();
    }
  } catch (error) {
    // 进程接口失败不该打断整个面板刷新
    els.napcatStart.disabled = false;
  }
}

function renderNapCatProcess(status) {
  napcatProcess = status;

  const running = status.state === 'running' || status.state === 'starting';

  els.napcatStart.hidden = running;
  els.napcatStop.hidden = !running;
  els.napcatStart.disabled = status.state === 'starting';

  // 日志：有内容才显示折叠区，避免空占位
  const hasLog = status.logTail.length > 0;
  els.napcatLogBox.hidden = !hasLog;
  if (hasLog) {
    els.napcatLog.textContent = status.logTail.join('\n');
  }

  // 进程没在跑时二维码没有意义：NapCat 一停，那张图就是上一轮的残影。
  // 单看 loginPhase 不够 —— 停止后它可能仍停在 waiting_qrcode。
  const showQrcode =
    running && (status.loginPhase === 'waiting_qrcode' || status.loginPhase === 'qrcode_scanned');
  // 图没落盘时只藏图、不藏整块：cache/qrcode.png 的真实路径可能因版本而异，
  // 而且有 5 分钟新鲜度门槛。但「已扫描，请在手机上确认登录」这句提示与图在不在无关，
  // 藏掉整块会把用户唯一的确认提示一起吞掉。
  els.napcatQrcode.hidden = !showQrcode;
  const brokenQrcode = isQrcodeBroken();
  els.napcatQrcodeImg.hidden = !status.hasQrcode || brokenQrcode;
  els.napcatQrcodeTip.textContent = napcatQrcodeTipText(status, brokenQrcode);

  // 提示停止会一并关掉 QQ —— NapCat 会把 QQ 拉成独立进程，
  // 不说清楚的话用户会以为「停止」只是关了面板上的按钮。
  if (running && status.spawnedAuxCount > 0) {
    els.napcatStop.title = `停止会一并关闭 NapCat 拉起的 ${String(status.spawnedAuxCount)} 个进程（含 QQ）`;
  } else {
    els.napcatStop.title = '';
  }

  refreshNapcatWebuiLink();
}

/**
 * 决定「打开 NapCat WebUI」这条兜底链接是否显示、说什么。
 *
 * 两处都要调：配好但没连上时它是用户改网络配置的入口；等扫码却读不到
 * qrcode.png 时，它是唯一一定能扫码的地方。
 */
function refreshNapcatWebuiLink() {
  const url = napcatWebuiUrl();
  const available = url !== null;

  els.napcatWebui.hidden = !available;
  if (url === null) return;

  // 没有二维码可扫的两种情况：图没找到，或者找到了但读不出来。
  // 坏图时 hasQrcode 依然是 true，所以不能只看它。
  // 还必须要求进程在跑：loginPhase 在崩溃后会保留日志里推断出来的值，
  // 此时 NapCat 的 WebUI 端口已经死了，高亮一个必然 ECONNREFUSED 的链接只会误导。
  // 二维码区域用的是同一个判断（running &&），两处必须一致。
  const processRunning =
    napcatProcess !== null &&
    (napcatProcess.state === 'running' || napcatProcess.state === 'starting');
  const fallback =
    processRunning &&
    napcatProcess.loginPhase === 'waiting_qrcode' &&
    (napcatProcess.hasQrcode === false || isQrcodeBroken());

  els.napcatWebui.href = url;
  els.napcatWebui.textContent = fallback ? '在 NapCat WebUI 里扫码登录' : '打开 NapCat WebUI';
  els.napcatWebui.className = fallback ? 'napcat-webui primary' : 'napcat-webui';
}

/**
 * 能打开的那条 WebUI 地址；没有就 null。
 *
 * 单独抽出来是因为文案也得用同一个判断：如果链接因为缺 webui.json 而隐藏，
 * 提示里就绝不能叫用户去点「上方」那条不存在的链接。
 */
function napcatWebuiUrl() {
  const webui = napcatView === null ? null : napcatView.webui;
  const usable =
    napcatView !== null &&
    napcatView.stage !== 'not_installed' &&
    webui !== null &&
    webui !== undefined &&
    webui.enabled === true &&
    typeof webui.url === 'string' &&
    webui.url !== '';
  return usable ? webui.url : null;
}

/** 二维码区域的提示语。四种情况分开写，避免嵌套三元表达式难读。 */
function napcatQrcodeTipText(status, broken) {
  if (status.loginPhase === 'qrcode_scanned') return '已扫描，请在手机上确认登录';

  const linked = napcatWebuiUrl() !== null;
  if (status.hasQrcode && !broken) return '用手机 QQ 扫描上面的二维码';
  if (broken) {
    return linked
      ? '登录二维码读不出来，请用上方「在 NapCat WebUI 里扫码登录」'
      : '登录二维码读不出来，请在 NapCat 的 WebUI 或控制台里扫码登录';
  }
  return linked
    ? '没找到登录二维码（面板只会去猜 cache/qrcode.png 的位置），请用上方「在 NapCat WebUI 里扫码登录」'
    : '没找到登录二维码，请在 NapCat 的 WebUI 或控制台里扫码登录';
}

/**
 * 当前这张图是不是坏过。
 *
 * 记 src 而不是布尔：同一个坏文件不该每轮轮询都闪一下，
 * 但换成一张新图就必须重新给它机会。
 */
function isQrcodeBroken() {
  return (
    napcatQrcodeBrokenSrc !== null && napcatQrcodeBrokenSrc === els.napcatQrcodeImg.getAttribute('src')
  );
}

async function loadNapCatQrcode() {
  try {
    const result = await api('/api/napcat/qrcode');
    // 只负责 src。整块与 <img> 的显隐一律由 renderNapCatProcess 按阶段决定：
    // 这里写 hidden 会在「停止」之后把已结束进程的二维码重新挂出来。
    els.napcatQrcodeImg.src = result.qrcode;
  } catch {
    // 还没生成二维码：清掉旧图，免得上一次的图留着误导人
    els.napcatQrcodeImg.removeAttribute('src');
  }
}

async function controlNapCat(action) {
  const button = action === 'start' ? els.napcatStart : els.napcatStop;
  button.disabled = true;
  const original = button.textContent;
  button.textContent = action === 'start' ? '启动中…' : '停止中…';
  try {
    const status = await api('/api/napcat/process', {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    renderNapCatProcess(status);
    setStatus(action === 'start' ? 'NapCat 已启动' : 'NapCat 已停止');

    // 启动后要再拉几次状态。
    //
    // 原因：start() 返回时 launcher 可能还在起（state=starting），
    // 而它拉起的 QQ 也要过一会儿才被追踪到。真实 NapCat 的 launcher
    // 是「拉起 QQ 后自己退出」，那一刻 state 会短暂变成 exited，
    // 若只渲染一次，面板就会把「停止」按钮藏起来。
    // 后续的轮询是 15 秒，等它太慢，所以这里自己补几次。
    if (action === 'start') {
      for (const delay of [800, 1500, 2500]) {
        await new Promise((r) => setTimeout(r, delay));
        try {
          const fresh = await api('/api/napcat/process');
          renderNapCatProcess(fresh);
        } catch {
          // 补拉失败不重要，轮询还会再来
        }
      }
    }
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

els.napcatRefresh.addEventListener('click', () => void loadNapCat());
els.napcatConfigure.addEventListener('click', () => void configureNapCat());
els.napcatStart.addEventListener('click', () => void controlNapCat('start'));
els.napcatStop.addEventListener('click', () => void controlNapCat('stop'));

// 空 base64 的 data URL 不会报错，只会渲染成一个破图框。
els.napcatQrcodeImg.addEventListener('error', () => {
  napcatQrcodeBrokenSrc = els.napcatQrcodeImg.getAttribute('src');
  els.napcatQrcodeImg.hidden = true;
  els.napcatQrcodeTip.textContent = napcatQrcodeTipText(
    napcatProcess === null ? { loginPhase: 'unknown', hasQrcode: false } : napcatProcess,
    true,
  );
  refreshNapcatWebuiLink();
});

// 换成一张能用的图了：清掉「坏过」的记录并立即重画。
// 不重画的话，半张图刚被写完的那一刻，面板会顶着「读不出来」和高亮的 WebUI
// 按钮一直等到下一轮 15 秒轮询 —— 而 loadNapCatProcess 是先渲染、后取图的。
els.napcatQrcodeImg.addEventListener('load', () => {
  napcatQrcodeBrokenSrc = null;
  if (napcatProcess !== null) renderNapCatProcess(napcatProcess);
});
