/**
 * qtaskdo DSH Client plugin：左侧栏「作业」面板 + 右侧作业详情。
 *
 * 定位：qtaskdo 是 agent 与学习通之间的通信层。这个面板让人能看见作业、
 * 能填学习通账号、能把某份作业「交给 agent 作答」，最后人工确认提交。
 * 只使用 React 与 DSH slot，不引入 Harness Client 包。
 */
window.__ModuleLoader__.load({
  id: 'qtaskdo-dsh-plugin',
  factory(require) {
    const React = require('react');
    const { useEffect, useState, useCallback, useRef } = React;
    const h = React.createElement;
    const PANEL_ID = 'qtaskdo';
    const API = '/qtaskdo-plugin/api';
    /** 唤醒 agent 的路由不在 /api 下：它由 Host 侧处理，不是 qtaskdo 的接口 */
    const AGENT_API = '/qtaskdo-plugin/agent';

    /** UI 动作都要带这个头：Host 代理据此区分「本界面」与跨站表单。 */
    const UI_HEADERS = { 'x-qtaskdo-ui': '1' };

    const dicts = {
      zh: {
        'panel.label': '作业',
        'page.title': '学习通作业',
        'page.subtitle': 'qtaskdo · 取题交给 agent，草稿自动，提交人工确认',
      },
      en: {
        'panel.label': 'Homework',
        'page.title': 'Chaoxing Homework',
        'page.subtitle': 'qtaskdo · agent answers, manual submit',
      },
    };

    const styles = {
      page: { padding: '24px', maxWidth: '1180px', margin: '0 auto', color: 'var(--dsw-alias-text-primary, #e5e7eb)', fontFamily: 'system-ui, sans-serif', boxSizing: 'border-box' },
      header: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '16px', marginBottom: '16px', flexWrap: 'wrap' },
      content: { display: 'flex', alignItems: 'flex-start', gap: '16px', flexWrap: 'wrap' },
      listColumn: { flex: '1 1 420px', minWidth: '0' },
      detailColumn: { flex: '0 0 380px', width: '380px', minWidth: '0' },
      title: { margin: 0, fontSize: '20px', fontWeight: 650 },
      detailTitle: { margin: 0, fontSize: '17px', fontWeight: 650, lineHeight: 1.35 },
      sub: { color: 'var(--dsw-alias-text-secondary, #9ca3af)', fontSize: '13px' },
      meta: { color: 'var(--dsw-alias-text-secondary, #9ca3af)', fontSize: '12px', marginTop: '6px', lineHeight: 1.45 },
      button: { border: '1px solid var(--dsw-alias-border-primary, rgba(255,255,255,.18))', background: 'var(--dsw-alias-bg-secondary, rgba(255,255,255,.06))', color: 'inherit', borderRadius: '8px', padding: '7px 12px', cursor: 'pointer', font: 'inherit' },
      buttonPrimary: { border: '1px solid var(--dsw-alias-border-primary, rgba(255,255,255,.18))', background: 'var(--dsw-alias-accent, #2563eb)', color: '#fff', borderRadius: '8px', padding: '7px 12px', cursor: 'pointer', font: 'inherit' },
      buttonDanger: { border: '1px solid rgba(220,38,38,.65)', background: 'rgba(127,29,29,.35)', color: '#fecaca', borderRadius: '8px', padding: '7px 12px', cursor: 'pointer', font: 'inherit' },
      buttonDisabled: { opacity: 0.5, cursor: 'not-allowed' },
      card: { border: '1px solid var(--dsw-alias-border-primary, rgba(255,255,255,.14))', borderRadius: '10px', padding: '14px 16px', marginBottom: '10px', background: 'var(--dsw-alias-bg-secondary, rgba(255,255,255,.035))' },
      selectedCard: { borderColor: 'var(--dsw-alias-accent, #3b82f6)' },
      row: { display: 'flex', justifyContent: 'space-between', gap: '16px', alignItems: 'center' },
      questionCard: { border: '1px solid var(--dsw-alias-border-primary, rgba(255,255,255,.14))', borderRadius: '9px', padding: '12px 14px', marginBottom: '10px', background: 'var(--dsw-alias-bg-secondary, rgba(255,255,255,.025))' },
      textarea: { width: '100%', boxSizing: 'border-box', marginTop: '8px', border: '1px solid var(--dsw-alias-border-primary, rgba(255,255,255,.2))', borderRadius: '7px', background: 'var(--dsw-alias-bg-primary, rgba(0,0,0,.2))', color: 'inherit', padding: '8px 9px', font: 'inherit', fontSize: '13px', resize: 'vertical' },
      input: { width: '100%', boxSizing: 'border-box', marginTop: '4px', border: '1px solid var(--dsw-alias-border-primary, rgba(255,255,255,.2))', borderRadius: '7px', background: 'var(--dsw-alias-bg-primary, rgba(0,0,0,.2))', color: 'inherit', padding: '7px 9px', font: 'inherit', fontSize: '13px' },
      label: { display: 'block', fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #9ca3af)', marginTop: '10px' },
      notice: { border: '1px solid rgba(34,197,94,.45)', background: 'rgba(20,83,45,.35)', color: '#bbf7d0', borderRadius: '8px', padding: '9px 11px', marginBottom: '10px', fontSize: '13px' },
      error: { border: '1px solid rgba(220,38,38,.6)', background: 'rgba(127,29,29,.3)', color: '#fecaca', borderRadius: '8px', padding: '9px 11px', marginBottom: '10px', fontSize: '13px' },
      warning: { border: '1px solid rgba(245,158,11,.55)', background: 'rgba(120,53,15,.3)', color: '#fde68a', borderRadius: '8px', padding: '9px 11px', marginBottom: '10px', fontSize: '13px' },
      confirmBox: { border: '1px solid rgba(220,38,38,.7)', background: 'rgba(80,20,20,.35)', borderRadius: '9px', padding: '12px', marginBottom: '12px' },
      actions: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '12px', alignItems: 'center' },
      option: { fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #9ca3af)', marginTop: '3px' },
      checkbox: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #9ca3af)' },
    };

    const LOGIN_LABELS = {
      unconfigured: '未配置账号',
      unknown: '未验证',
      ok: '已登录',
      auth: '账号或密码错误',
      verification: '需要验证码',
      network: '网络不通',
    };
    const SOURCE_LABELS = { env: '.env', settings: '面板设置', none: '未配置' };

    function fmtDue(value) {
      if (!value) return '—';
      try {
        const d = new Date(value);
        if (Number.isNaN(d.getTime())) return value;
        return d.toLocaleString('zh-CN', { hour12: false });
      } catch { return value; }
    }

    function QtaskdoIcon({ size }) {
      return h('svg', { width: size || 16, height: size || 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M3 2.5h10v11H3z' }),
        h('path', { d: 'M5.5 5h5M5.5 8h5M5.5 11h3' })
      );
    }

    async function apiJson(path, options = {}) {
      const headers = { accept: 'application/json', ...(options.headers || {}) };
      if (options.body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(API + path, { credentials: 'same-origin', ...options, headers });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
      if (!res.ok) {
        const error = data && data.error;
        const message = (error && typeof error === 'object' && error.message)
          || (typeof error === 'string' && (data.message || error))
          || (data && data.message)
          || ('HTTP ' + String(res.status));
        const err = new Error(message);
        err.code = error && typeof error === 'object' ? error.code : error;
        throw err;
      }
      return data;
    }

    const listListeners = new Set();
    function notifyListChanged() {
      for (const listener of listListeners) listener();
    }

    function buildAnswers(questions, values) {
      const result = [];
      for (const question of questions) {
        const answer = typeof values[question.externalId] === 'string' ? values[question.externalId].trim() : '';
        if (answer === '') continue;
        result.push({ questionId: question.externalId, index: question.index, answer });
      }
      return result;
    }

    /**
     * 首次配置引导。
     *
     * 这是唯一必填项，所以放在最显眼处而不是藏进设置页。
     * `.env` 已给账号时表单只读——两个来源同时可写必然导致「改了没生效」。
     */
    function SetupCard({ settings, onSaved, onReload }) {
      const [username, setUsername] = useState('');
      const [password, setPassword] = useState('');
      const [fid, setFid] = useState('');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [editing, setEditing] = useState(false);

      const locked = settings && settings.locked === true;
      const configured = settings && settings.configured === true;
      if (configured && !editing) {
        return h('div', { style: styles.card },
          h('div', { style: styles.row },
            h('div', null,
              h('div', { style: { fontWeight: 600 } }, '学习通账号'),
              h('div', { style: styles.meta },
                (settings.usernameMasked || '—') + ' · 来源 ' + (SOURCE_LABELS[settings.source] || settings.source || '—')
              )
            ),
            h('button', {
              style: { ...styles.button, ...(locked ? styles.buttonDisabled : {}) },
              disabled: locked,
              onClick: () => { if (!locked) { setEditing(true); setError(''); setNotice(''); } },
              title: locked ? '.env 里已配置账号，面板不能覆盖' : '',
            }, locked ? '.env 已锁定' : '修改账号')
          ),
          locked ? h('div', { style: styles.meta }, '凭据来自 .env；要改请先清空 CHAOXING_USERNAME / CHAOXING_PASSWORD。') : null
        );
      }

      const save = async () => {
        if (busy) return;
        if (username.trim() === '' || password.trim() === '') {
          setError('账号和密码都要填。');
          return;
        }
        setBusy(true); setError(''); setNotice('');
        try {
          await apiJson('/settings', {
            method: 'PUT',
            headers: UI_HEADERS,
            body: JSON.stringify({ username: username.trim(), password, fid: fid.trim() === '' ? null : fid.trim() }),
          });
          setPassword('');
          setNotice('已保存，正在同步…');
          setEditing(false);
          onSaved();
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally { setBusy(false); }
      };

      return h('div', { style: styles.card },
        h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, configured ? '修改学习通账号' : '连接学习通'),
        h('div', { style: styles.meta },
          'qtaskdo 只保存你的学习通登录态，不保存任何 AI 密钥。账号密码写在本机 data/settings.json，不进日志、不进数据库。'
        ),
        h('label', { style: styles.label }, '账号（手机号）',
          h('input', {
            style: styles.input, type: 'text', value: username, autoComplete: 'off',
            onChange: (event) => setUsername(event.target.value),
          })
        ),
        h('label', { style: styles.label }, '密码',
          h('input', {
            style: styles.input, type: 'password', value: password, autoComplete: 'off',
            onChange: (event) => setPassword(event.target.value),
          })
        ),
        h('label', { style: styles.label }, '学校 fid（可选，个人账号留空）',
          h('input', {
            style: styles.input, type: 'text', inputMode: 'numeric', value: fid,
            onChange: (event) => setFid(event.target.value),
          })
        ),
        error ? h('div', { style: { ...styles.error, marginTop: '10px' } }, error) : null,
        notice ? h('div', { style: { ...styles.notice, marginTop: '10px' } }, notice) : null,
        h('div', { style: styles.actions },
          h('button', { style: { ...styles.buttonPrimary, ...(busy ? styles.buttonDisabled : {}) }, onClick: save, disabled: busy },
            busy ? '正在保存…' : '保存并同步'),
          configured ? h('button', {
            style: styles.button,
            onClick: () => { setEditing(false); setError(''); setNotice(''); },
          }, '取消') : null,
          h('button', { style: styles.button, onClick: onReload }, '刷新状态')
        )
      );
    }

    function StatusStrip({ status }) {
      if (!status) return null;
      const login = status.login || { kind: 'unknown' };
      const bad = login.kind === 'auth' || login.kind === 'verification' || login.kind === 'network';
      return h('div', { style: { ...styles.card, padding: '10px 14px' } },
        h('div', { style: { display: 'flex', gap: '18px', flexWrap: 'wrap', fontSize: '12px', color: 'var(--dsw-alias-text-secondary, #9ca3af)' } },
          h('span', null, '学习通：' + (LOGIN_LABELS[login.kind] || login.kind)),
          h('span', null, '账号来源：' + (SOURCE_LABELS[status.credentialSource] || status.credentialSource || '—'))
        ),
        bad && login.message ? h('div', { style: { ...styles.meta, color: '#fde68a' } }, login.message) : null
      );
    }

    function QtaskdoPage() {
      const [items, setItems] = useState([]);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [selectedId, setSelectedId] = useState(null);
      const [settings, setSettings] = useState(null);
      const [status, setStatus] = useState(null);
      const [selectedIds, setSelectedIds] = useState([]);
      const [syncing, setSyncing] = useState(false);

      const load = useCallback(async () => {
        setLoading(true); setError('');
        try {
          const data = await apiJson('/assignments?status=pending&limit=50');
          const next = Array.isArray(data.assignments) ? data.assignments : [];
          setItems(next);
          // 勾选集合要跟着列表走，否则批量操作会作用到已经消失的作业
          const visible = new Set(next.map((item) => item.id));
          setSelectedIds((previous) => previous.filter((id) => visible.has(id)));
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally { setLoading(false); }
      }, []);

      const loadMeta = useCallback(async () => {
        try {
          const [nextSettings, nextStatus] = await Promise.all([
            apiJson('/settings').catch(() => null),
            apiJson('/status').catch(() => null),
          ]);
          if (nextSettings) setSettings(nextSettings);
          if (nextStatus) setStatus(nextStatus);
        } catch { /* 状态读不到不影响作业列表 */ }
      }, []);

      const reloadAll = useCallback(async () => {
        await Promise.all([load(), loadMeta()]);
      }, [load, loadMeta]);

      useEffect(() => { void reloadAll(); }, [reloadAll]);
      useEffect(() => {
        const refresh = () => { void load(); };
        listListeners.add(refresh);
        return () => { listListeners.delete(refresh); };
      }, [load]);

      const syncNow = async () => {
        if (syncing) return;
        setSyncing(true); setError(''); setNotice('');
        try {
          const summary = await apiJson('/sync', { method: 'POST', headers: UI_HEADERS, body: '{}' });
          setNotice('同步完成：新增 ' + String(summary.inserted) + '，更新 ' + String(summary.updated) + '，跳过 ' + String(summary.skipped));
          await reloadAll();
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally { setSyncing(false); }
      };

      const batch = async (action) => {
        if (selectedIds.length === 0) return;
        const label = action === 'done' ? '标记完成' : action === 'dismiss' ? '忽略' : '删除本地记录';
        if (!window.confirm('对选中的 ' + String(selectedIds.length) + ' 条作业执行「' + label + '」？\n\n只改本程序里的状态，学习通上的作业不受影响。')) return;
        setError(''); setNotice('');
        try {
          const result = await apiJson('/assignments/batch', {
            method: 'POST',
            headers: UI_HEADERS,
            body: JSON.stringify({ action, ids: selectedIds }),
          });
          const failed = Array.isArray(result.failed) ? result.failed.length : 0;
          setNotice('已处理 ' + String(result.succeeded.length) + ' 条' + (failed === 0 ? '' : '，失败 ' + String(failed) + ' 条'));
          setSelectedIds([]);
          await load();
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      };

      const toggle = (id) => {
        setSelectedIds((previous) => previous.includes(id) ? previous.filter((x) => x !== id) : [...previous, id]);
      };

      const needsSetup = settings !== null && settings.configured !== true;

      return h('div', { style: styles.page },
        h('div', { style: styles.header },
          h('div', null,
            h('h1', { style: styles.title }, '学习通作业'),
            h('div', { style: styles.sub }, 'qtaskdo · 取题交给 agent，草稿自动，提交人工确认')
          ),
          h('div', { style: styles.actions },
            h('button', { style: { ...styles.button, ...(syncing ? styles.buttonDisabled : {}) }, onClick: syncNow, disabled: syncing }, syncing ? '同步中…' : '立即同步'),
            h('button', { style: { ...styles.button, ...(loading ? styles.buttonDisabled : {}) }, onClick: reloadAll, disabled: loading }, loading ? '加载中…' : '刷新')
          )
        ),
        error ? h('div', { style: styles.error }, error) : null,
        notice ? h('div', { style: styles.notice }, notice) : null,
        h(SetupCard, { settings, onSaved: reloadAll, onReload: reloadAll }),
        h(StatusStrip, { status }),
        h('div', { style: styles.content },
          h('div', { style: styles.listColumn },
            selectedIds.length > 0 ? h('div', { style: { ...styles.card, padding: '9px 12px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              h('span', { style: { fontSize: '12px', fontWeight: 600 } }, '已选 ' + String(selectedIds.length) + ' 条'),
              h('button', { style: styles.button, onClick: () => void batch('done') }, '标记完成'),
              h('button', { style: styles.button, onClick: () => void batch('dismiss') }, '忽略'),
              h('button', { style: styles.buttonDanger, onClick: () => void batch('delete') }, '删除本地记录'),
              h('button', { style: styles.button, onClick: () => setSelectedIds([]) }, '取消选择')
            ) : null,
            loading && items.length === 0 ? h('div', { style: styles.sub }, '加载中…') : null,
            !loading && items.length === 0 && !error ? h('div', { style: styles.sub }, needsSetup ? '还没有作业：先在上面填学习通账号。' : '暂无待处理作业') : null,
            items.map((item) => h('div', { key: String(item.id), style: { ...styles.card, ...(selectedId === item.id ? styles.selectedCard : {}) } },
              h('div', { style: { ...styles.row, alignItems: 'flex-start' } },
                h('label', { style: { ...styles.checkbox, paddingTop: '3px' } },
                  h('input', { type: 'checkbox', checked: selectedIds.includes(item.id), onChange: () => toggle(item.id) })
                ),
                h('div', { style: { flex: '1 1 0', minWidth: '0' } },
                  h('div', { style: { fontWeight: 600 } }, item.title || '（无标题）'),
                  h('div', { style: styles.meta }, (item.courseName || '未知课程') + ' · 截止 ' + fmtDue(item.dueAt)),
                  h('div', { style: styles.meta }, item.summary || item.status || '')
                ),
                h('button', { style: styles.button, onClick: () => setSelectedId(item.id) }, '查看详情')
              )
            ))
          ),
          selectedId !== null ? h('div', { style: styles.detailColumn },
            h(QtaskdoDetailPanel, { assignmentId: selectedId, onClose: () => setSelectedId(null) })
          ) : null
        )
      );
    }

    function QtaskdoDetailPanel({ assignmentId, onClose }) {
      const [assignment, setAssignment] = useState(null);
      const [questions, setQuestions] = useState([]);
      const [answers, setAnswers] = useState({});
      const [loading, setLoading] = useState(false);
      const [waking, setWaking] = useState(false);
      const [saving, setSaving] = useState(false);
      const [submitting, setSubmitting] = useState(false);
      const [confirming, setConfirming] = useState(false);
      const [notice, setNotice] = useState('');
      const [error, setError] = useState('');

      const load = useCallback(async () => {
        if (assignmentId === null || assignmentId === undefined) {
          setAssignment(null); setQuestions([]); setAnswers({}); setError(''); setNotice('');
          return;
        }
        setLoading(true); setError(''); setNotice(''); setConfirming(false);
        try {
          const data = await apiJson('/assignments/' + String(assignmentId));
          setAssignment(data);
          const questionData = await apiJson('/assignments/' + String(assignmentId) + '/questions');
          setQuestions(Array.isArray(questionData.questions) ? questionData.questions : []);
          setAnswers({});
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally { setLoading(false); }
      }, [assignmentId]);

      useEffect(() => { void load(); }, [load]);

      const setAnswer = (questionId, value) => {
        setAnswers((previous) => ({ ...previous, [questionId]: value }));
      };

      /**
       * 交给 agent 作答。
       *
       * 这是「一键完成」：Host 侧创建一个新会话、把题目和作业 ID 一起投给它，
       * 用户在会话列表里就能看到它边做边存草稿。正式提交仍然要人在这里确认。
       */
      const handToAgent = async () => {
        if (waking) return;
        setWaking(true); setError(''); setNotice('');
        try {
          const res = await fetch(AGENT_API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json', ...UI_HEADERS },
            body: JSON.stringify({ assignmentId }),
          });
          const text = await res.text();
          let data = null;
          try { data = text ? JSON.parse(text) : null; } catch { data = null; }
          if (!res.ok) {
            const message = (data && data.error && data.error.message) || ('HTTP ' + String(res.status));
            throw new Error(message);
          }
          setNotice('已交给 agent（会话 ' + String(data.sessionId).slice(0, 8) + '…）：到左侧会话列表看它作答，完成后回来核对。');
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally { setWaking(false); }
      };

      const saveDraft = async () => {
        if (saving || submitting) return;
        const payload = buildAnswers(questions, answers);
        if (payload.length === 0) { setError('没有可保存的答案，请先填写答案'); return; }
        if (!window.confirm('将把 ' + String(payload.length) + ' 道题的答案保存到学习通草稿。\n\n只保存草稿，不会正式提交。\n\n继续？')) return;
        setSaving(true); setError(''); setNotice('');
        try {
          const result = await apiJson('/assignments/' + String(assignmentId) + '/draft', {
            method: 'POST',
            headers: UI_HEADERS,
            body: JSON.stringify({ confirm: true, answers: payload }),
          });
          setNotice(result.message || ('已保存 ' + String(result.saved || payload.length) + ' 道题的草稿'));
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally { setSaving(false); }
      };

      const beginSubmit = () => {
        setError(''); setNotice('');
        if (questions.length === 0) { setError('尚未读取题目，不能提交'); return; }
        const payload = buildAnswers(questions, answers);
        const missing = questions.length - payload.length;
        if (missing > 0) { setError('还有 ' + String(missing) + ' 道题没有答案，不能正式提交'); return; }
        setConfirming(true);
      };

      const confirmSubmit = async () => {
        if (submitting) return;
        const payload = buildAnswers(questions, answers);
        if (payload.length !== questions.length) { setConfirming(false); setError('还有题目没有答案，不能正式提交'); return; }
        setSubmitting(true); setError(''); setNotice('');
        try {
          const result = await apiJson('/assignments/' + String(assignmentId) + '/submit', {
            method: 'POST',
            headers: UI_HEADERS,
            body: JSON.stringify({ confirm: true, answers: payload }),
          });
          setNotice(result.message || ('已正式提交 ' + String(result.submitted || payload.length) + ' 道题'));
          setAssignment((previous) => previous === null ? previous : { ...previous, status: 'done' });
          setConfirming(false);
          notifyListChanged();
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
          setConfirming(false);
        } finally { setSubmitting(false); }
      };

      const busy = waking || saving || submitting;

      return h('div', { style: { ...styles.card, padding: '16px' } },
        h('div', { style: styles.row },
          h('div', null,
            h('h2', { style: styles.detailTitle }, assignment ? (assignment.title || '（无标题）') : '作业详情'),
            assignment ? h('div', { style: styles.meta }, (assignment.courseName || '未知课程') + ' · 截止 ' + fmtDue(assignment.dueAt)) : null,
            assignment ? h('div', { style: styles.meta }, (assignment.status || 'pending') + (assignment.summary ? ' · ' + assignment.summary : '')) : null
          ),
          h('div', { style: styles.actions },
            h('button', { style: { ...styles.button, ...(loading ? styles.buttonDisabled : {}) }, onClick: load, disabled: loading }, loading ? '加载中…' : '刷新'),
            h('button', { style: styles.button, onClick: onClose }, '关闭')
          )
        ),
        error ? h('div', { style: { ...styles.error, marginTop: '12px' } }, error) : null,
        notice ? h('div', { style: { ...styles.notice, marginTop: '12px' } }, notice) : null,
        loading ? h('div', { style: styles.sub }, '加载中…') : null,
        !loading && questions.length === 0 ? h('div', { style: styles.sub }, '尚未读取题目') : null,
        !loading && questions.length > 0 ? h('div', { style: { ...styles.meta, marginBottom: '8px' } }, '题目 · ' + String(questions.length) + ' 道 · 请逐题核对') : null,
        !loading ? h('div', { style: styles.actions },
          h('button', { style: { ...styles.buttonPrimary, ...(busy ? styles.buttonDisabled : {}) }, onClick: handToAgent, disabled: busy }, waking ? '正在唤醒 agent…' : '交给 agent 作答'),
          h('button', { style: { ...styles.button, ...(busy ? styles.buttonDisabled : {}) }, onClick: saveDraft, disabled: busy }, saving ? '正在保存…' : '保存到学习通草稿'),
          h('button', { style: { ...styles.buttonDanger, ...(busy ? styles.buttonDisabled : {}) }, onClick: beginSubmit, disabled: busy }, submitting ? '正在提交…' : '正式提交')
        ) : null,
        confirming ? h('div', { style: styles.confirmBox },
          h('div', { style: { fontWeight: 600, marginBottom: '6px' } }, '确认正式提交？'),
          h('div', { style: styles.meta }, '正式提交后不能撤回，本程序也不能撤销。请确认已经人工核对每一题。'),
          h('div', { style: styles.actions },
            h('button', { style: { ...styles.button, ...(submitting ? styles.buttonDisabled : {}) }, onClick: () => setConfirming(false), disabled: submitting }, '取消'),
            h('button', { style: { ...styles.buttonDanger, ...(submitting ? styles.buttonDisabled : {}) }, onClick: confirmSubmit, disabled: submitting }, submitting ? '正在提交…' : '确认提交')
          )
        ) : null,
        !loading ? questions.map((question) => h('div', { key: String(question.externalId || question.index), style: styles.questionCard },
          h('div', { style: { fontWeight: 600, lineHeight: 1.5 } }, String(question.index) + '. ' + (question.stem || '')),
          (question.typeLabel || question.type) ? h('div', { style: styles.meta }, question.typeLabel || question.type) : null,
          (question.options || []).map((option) => h('div', { key: String(option.label), style: styles.option }, String(option.label) + '. ' + String(option.text))),
          h('textarea', {
            style: styles.textarea,
            rows: 2,
            value: answers[question.externalId] || '',
            placeholder: '填写答案（单选如 A，多选如 A,C，判断如 对/错）',
            onChange: (event) => setAnswer(question.externalId, event.target.value),
          })
        )) : null
      );
    }

    return {
      name: 'qtaskdo-dsh-plugin',
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register('qtaskdo', dicts), 'qtaskdo: dictionaries');
        const t = ctx.locale.bind('qtaskdo');
        const disposers = [];
        disposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 40,
          label: () => t('panel.label'),
        }, QtaskdoIcon)));
        disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, QtaskdoPage)));
        return () => { for (const dispose of disposers.splice(0)) dispose(); };
      },
    };
  },
});
