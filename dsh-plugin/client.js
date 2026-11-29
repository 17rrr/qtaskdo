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
    const { useEffect, useMemo, useState, useCallback, useRef } = React;
    const h = React.createElement;
    const PANEL_ID = 'qtaskdo';
    const API = '/qtaskdo-plugin/api';
    /** 唤醒 agent 的路由不在 /api 下：它由 Host 侧处理，不是 qtaskdo 的接口 */
    const AGENT_API = '/qtaskdo-plugin/agent';

    /** UI 动作都要带这个头：Host 代理据此区分「本界面」与跨站表单。 */
    const UI_HEADERS = { 'x-qtaskdo-ui': '1' };

    // 包内 locale JSON 供插件管理器展示；浏览器工厂按 rc.3 的 register(ns, { zh, en }) 注册 UI 字典。
    const copy = {
      'panel.label': ['作业', 'Homework'],
      'page.title': ['学习通作业', 'Chaoxing homework'],
      'page.subtitle': ['qtaskdo · 取题交给 agent，草稿自动，提交人工确认', 'qtaskdo · Work with an agent, save drafts and confirm submissions yourself'],
      'account.title': ['学习通账号', 'Chaoxing account'],
      'account.source': ['{account} · 来源 {source}', '{account} · Source: {source}'],
      'account.lockHint': ['.env 里已配置账号，面板不能覆盖', 'This account is set in .env and cannot be changed here.'],
      'account.locked': ['.env 已锁定', 'Managed by .env'],
      'account.edit': ['修改账号', 'Edit account'],
      'account.envNote': ['凭据来自 .env；要改请先清空 CHAOXING_USERNAME / CHAOXING_PASSWORD。', 'Credentials come from .env. To configure them here, first clear CHAOXING_USERNAME and CHAOXING_PASSWORD.'],
      'account.required': ['账号和密码都要填。', 'Enter both an account and a password.'],
      'account.saved': ['已保存，正在同步…', 'Account saved. Syncing…'],
      'account.editTitle': ['修改学习通账号', 'Edit Chaoxing account'],
      'account.connect': ['连接学习通', 'Connect to Chaoxing'],
      'account.storage': ['qtaskdo 只保存你的学习通登录态，不保存任何 AI 密钥。账号密码写在本机 data/settings.json，不进日志、不进数据库。', 'qtaskdo stores your Chaoxing credentials locally in data/settings.json, not in logs or the database. It does not store AI keys.'],
      'account.username': ['账号（手机号）', 'Account (phone number)'],
      'account.password': ['密码', 'Password'],
      'account.fid': ['学校 fid（可选，个人账号留空）', 'School fid (optional; leave blank for personal accounts)'],
      'account.save': ['保存并同步', 'Save and sync'],
      'account.refresh': ['刷新状态', 'Refresh status'],
      'common.saving': ['正在保存…', 'Saving…'],
      'common.cancel': ['取消', 'Cancel'],
      'common.refresh': ['刷新', 'Refresh'],
      'common.loading': ['加载中…', 'Loading…'],
      'common.close': ['关闭', 'Close'],
      'source.env': ['.env', '.env'],
      'source.settings': ['面板设置', 'Panel settings'],
      'source.none': ['未配置', 'Not configured'],
      'login.unconfigured': ['未配置账号', 'No account configured'],
      'login.unknown': ['未验证', 'Not verified'],
      'login.ok': ['已登录', 'Signed in'],
      'login.auth': ['账号或密码错误', 'Invalid account or password'],
      'login.verification': ['需要验证码', 'Verification required'],
      'login.network': ['网络不通', 'Network unavailable'],
      'status.login': ['学习通：{login}', 'Chaoxing: {login}'],
      'status.source': ['账号来源：{source}', 'Account source: {source}'],
      'sync.failed': ['同步失败，没有完成本次同步。', 'Sync failed; this run did not complete.'],
      'sync.cancelled': ['同步已取消：原会话已停止或已切换。', 'Sync cancelled: the session was stopped or changed.'],
      'sync.auth': ['同步失败：学习通登录已失效，请检查账号后重新登录。', 'Sync failed: sign in to Chaoxing again.'],
      'sync.verification': ['同步失败：请先到学习通网页完成验证。', 'Sync failed: complete verification on Chaoxing first.'],
      'sync.network': ['同步失败：无法连接学习通，请检查网络。', 'Sync failed: could not reach Chaoxing. Check your connection.'],
      'sync.upstream': ['同步失败：学习通未返回可用的作业列表。', 'Sync failed: Chaoxing did not return an assignment list.'],
      'sync.parse': ['同步失败：无法识别学习通的作业页面。', 'Sync failed: could not read the Chaoxing assignment page.'],
      'sync.internal': ['同步失败：无法处理或写入本地作业。', 'Sync failed: could not process or save local assignments.'],
      'sync.notConfigured': ['尚未配置同步服务或学习通账号。', 'The sync service or Chaoxing account is not configured.'],
      'actions.unavailable': ['未获得作业操作规则，请刷新或更新 qtaskdo 服务。', 'Action rules are unavailable. Refresh or update the qtaskdo service.'],
      'actions.not_savable': ['只有待办状态的作业可以保存草稿。', 'Only pending assignments can be saved as drafts.'],
      'actions.not_submittable': ['已忽略的作业不能正式提交，请先恢复为待办。', 'Restore this dismissed assignment before submitting it.'],
      'actions.missing_target': ['缺少作业标识、课程或作业链接。', 'The assignment ID, course ID, or entry link is missing.'],
      'actions.chaoxing_not_configured': ['学习通服务未初始化，请先配置账号。', 'Configure the Chaoxing account and service first.'],
      'actions.submittedHere': ['本次已正式提交，不能用草稿覆盖。', 'Already submitted in this session. A draft must not overwrite it.'],
      'actions.denied': ['{action}：{reason}', '{action}: {reason}'],
      'sync.progress': ['同步中…', 'Syncing…'],
      'sync.now': ['立即同步', 'Sync now'],
      'sync.complete': ['同步完成：新增 {inserted}，更新 {updated}，跳过 {skipped}', 'Sync complete: {inserted} added, {updated} updated, {skipped} skipped.'],
      'batch.done': ['标记完成', 'Mark as done'],
      'batch.dismiss': ['忽略', 'Dismiss'],
      'batch.delete': ['删除本地记录', 'Delete local records'],
      'batch.confirm': ['对选中的 {count} 条作业执行「{action}」？\n\n只改本程序里的状态，学习通上的作业不受影响。', 'Apply “{action}” to {count} selected assignments?\n\nOnly local records will change. Chaoxing will not be affected.'],
      'batch.complete': ['已处理 {count} 条', 'Processed: {count}.'],
      'batch.partial': ['已处理 {count} 条，失败 {failed} 条', 'Processed: {count}. Failed: {failed}.'],
      'batch.selected': ['已选 {count} 条', 'Selected: {count}'],
      'batch.clear': ['取消选择', 'Clear selection'],
      'list.scope': ['拉取范围', 'Assignment filter'],
      'list.pending': ['仅未完成', 'Unfinished only'],
      'list.all': ['全部作业', 'All assignments'],
      'list.limit': ['显示条数', 'Show'],
      'list.noLimit': ['全部', 'All'],
      'list.countOption': ['{count} 条', '{count} items'],
      'list.totalPending': ['待办共 {count} 条', 'Pending: {count}'],
      'list.totalAll': ['全部作业共 {count} 条', 'Total: {count}'],
      'list.limited': ['显示前 {limit} 条（{total}）', 'Showing the first {limit} ({total})'],
      'list.setupEmpty': ['还没有作业：先在上面填学习通账号。', 'No assignments yet. Connect your Chaoxing account above.'],
      'list.empty': ['暂无作业', 'No assignments.'],
      'list.pendingEmpty': ['暂无待处理作业', 'No pending assignments.'],
      'list.details': ['查看详情', 'View details'],
      'list.choose': ['选择作业：{title}', 'Select assignment: {title}'],
      'assignment.untitled': ['（无标题）', 'Untitled'],
      'assignment.courseUnknown': ['未知课程', 'Unknown course'],
      'assignment.due': ['{course} · 截止 {date}', '{course} · Due {date}'],
      'state.pending': ['待处理', 'Pending'],
      'state.done': ['已完成', 'Done'],
      'state.dismissed': ['已忽略', 'Dismissed'],
      'question.single_choice': ['单选题', 'Single choice'],
      'question.multiple_choice': ['多选题', 'Multiple choice'],
      'question.true_false': ['判断题', 'True or false'],
      'question.fill_blank': ['填空题', 'Fill in the blanks'],
      'question.short_answer': ['简答题', 'Short answer'],
      'question.unknown': ['其他题型', 'Other question type'],
      'detail.title': ['作业详情', 'Assignment details'],
      'detail.noQuestions': ['尚未读取题目', 'No questions loaded.'],
      'detail.review': ['题目 · {count} 道 · 请逐题核对', 'Questions: {count}. Review each answer.'],
      'detail.answerHint': ['填写答案（单选如 A，多选如 A,C，判断如 对/错）', 'Enter your answer (e.g. A, A,C, or true/false).'],
      'agent.start': ['交给 agent 作答', 'Hand to agent'],
      'agent.busy': ['正在唤醒 agent…', 'Starting agent…'],
      'agent.sent': ['已交给 agent（会话 {session}…）。可在左侧会话查看进度，完成后在这里打开或刷新草稿预览，核对已保存的答案。', 'Sent to agent (session {session}…). Follow its progress in the sidebar. When it finishes, open or refresh the draft preview here to review the saved answers.'],
      'draft.empty': ['没有可保存的答案，请先填写答案', 'Enter at least one answer before saving.'],
      'draft.confirm': ['将把 {count} 道题的答案保存到学习通草稿。\n\n只保存草稿，不会正式提交。\n\n继续？', 'Save {count} answers as a Chaoxing draft?\n\nThis saves a draft only. Nothing will be submitted.'],
      'draft.saved': ['已保存 {count} 道题到学习通草稿', 'Saved answers to draft: {count}.'],
      'draft.partial': ['已保存 {count} 道题到学习通草稿；拒绝 {rejected} 道，失败 {failed} 道', 'Draft results: {count} saved, {rejected} rejected, {failed} failed.'],
      'draft.action': ['保存到学习通草稿', 'Save Chaoxing draft'],
      'preview.open': ['预览学习通草稿', 'Preview Chaoxing draft'],
      'preview.hide': ['收起草稿预览', 'Hide draft preview'],
      'preview.title': ['学习通草稿（只读）', 'Chaoxing draft (read-only)'],
      'preview.refresh': ['刷新草稿', 'Refresh draft'],
      'preview.retry': ['重试读取草稿', 'Retry loading draft'],
      'preview.loading': ['正在逐题读取学习通草稿…', 'Reading the Chaoxing draft one question at a time…'],
      'preview.failed': ['读取学习通草稿失败。', 'Could not read the Chaoxing draft.'],
      'preview.empty': ['草稿中没有题目。', 'There are no questions in this draft.'],
      'preview.answer': ['已保存的答案', 'Saved answer'],
      'preview.unanswered': ['未作答', 'Unanswered'],
      'preview.partial': ['部分作答（已填 {filled}/{total} 空）', 'Partially answered ({filled} of {total} blanks filled)'],
      'preview.blank': ['第 {index} 空 · {answer}', 'Blank {index} · {answer}'],
      'preview.emptyBlank': ['未填', 'Empty'],
      'submit.noQuestions': ['尚未读取题目，不能提交', 'Load the questions before submitting.'],
      'submit.incomplete': ['还有 {count} 道题没有答案，不能正式提交', 'Answers missing: {count}. Complete them before submitting.'],
      'submit.done': ['已正式提交 {count} 道题', 'Submitted answers: {count}.'],
      'submit.action': ['正式提交', 'Submit assignment'],
      'submit.busy': ['正在提交…', 'Submitting…'],
      'submit.confirmTitle': ['确认正式提交？', 'Submit this assignment?'],
      'submit.confirmNote': ['正式提交后不能撤回，本程序也不能撤销。请确认已经人工核对每一题。', 'Submission cannot be undone. Confirm that you have reviewed every answer.'],
      'submit.confirm': ['确认提交', 'Confirm submission'],
      'submit.unknown': ['上次正式提交的结果未知。请先到学习通核验。本面板会话内已暂停此作业的草稿、agent 作答和再次提交，以免重复写入。', 'The previous submission outcome is unknown. Check Chaoxing before taking further action. Drafts, agent handoff and resubmission are disabled for this assignment in this panel session to prevent duplicate writes.'],
    };
    const dicts = Object.fromEntries(['zh', 'en'].map((lang, index) =>
      [lang, Object.fromEntries(Object.entries(copy).map(([key, words]) => [key, words[index]]))]
    ));

    function valueLabel(t, group, value) {
      const key = group + '.' + value;
      return Object.hasOwn(copy, key) ? t(key) : (value || '—');
    }

    // 本地提示在渲染时翻译，已显示的提示也跟随语言切换。上游诊断和题目保留原文。
    function note(key, params) { return { key, params }; }
    function messageText(t, message) { return typeof message === 'string' ? message : t(message.key, message.params); }

    const styles = {
      // DSH 主区域会裁剪溢出内容。让面板占满剩余高度并自行滚动，而不是撑开宿主。
      scrollArea: { flex: '1 1 0%', minHeight: 0, minWidth: 0, overflowY: 'auto' },
      page: { padding: '24px', maxWidth: '1180px', margin: '0 auto', color: 'var(--dsw-alias-label-primary)', fontFamily: 'system-ui, sans-serif', boxSizing: 'border-box' },
      header: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '16px', marginBottom: '16px', flexWrap: 'wrap' },
      content: { display: 'flex', alignItems: 'flex-start', gap: '16px', flexWrap: 'wrap' },
      listColumn: { flex: '1 1 420px', minWidth: '0' },
      detailColumn: { flex: '0 0 380px', width: '380px', minWidth: '0', maxWidth: '100%' },
      title: { margin: 0, fontSize: '20px', fontWeight: 650 },
      detailTitle: { margin: 0, fontSize: '17px', fontWeight: 650, lineHeight: 1.35 },
      sub: { color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' },
      meta: { color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', marginTop: '6px', lineHeight: 1.45 },
      button: { border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-card-fill)', color: 'inherit', borderRadius: '8px', padding: '7px 12px', cursor: 'pointer', font: 'inherit' },
      buttonPrimary: { border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-button-primary-fill)', color: 'var(--dsw-alias-label-on-color)', borderRadius: '8px', padding: '7px 12px', cursor: 'pointer', font: 'inherit' },
      buttonDanger: { border: '1px solid var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-interactive-bg-hover-danger)', color: 'var(--dsw-alias-state-error-primary)', borderRadius: '8px', padding: '7px 12px', cursor: 'pointer', font: 'inherit' },
      buttonDisabled: { opacity: 0.5, cursor: 'not-allowed' },
      card: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '10px', padding: '14px 16px', marginBottom: '10px', background: 'var(--dsw-alias-card-fill)' },
      selectedCard: { borderColor: 'var(--dsw-alias-border-selected)' },
      row: { display: 'flex', justifyContent: 'space-between', gap: '16px', alignItems: 'center' },
      questionCard: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '9px', padding: '12px 14px', marginBottom: '10px', background: 'var(--dsw-alias-card-fill)' },
      textarea: { width: '100%', boxSizing: 'border-box', marginTop: '8px', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '7px', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', padding: '8px 9px', font: 'inherit', fontSize: '13px', resize: 'vertical' },
      input: { width: '100%', boxSizing: 'border-box', marginTop: '4px', border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '7px', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', padding: '7px 9px', font: 'inherit', fontSize: '13px' },
      select: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '7px', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', padding: '5px 7px', font: 'inherit', fontSize: '12px', cursor: 'pointer' },
      label: { display: 'block', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', marginTop: '10px' },
      notice: { border: '1px solid var(--dsw-alias-state-success-primary)', background: 'var(--dsw-alias-state-success-tertiary)', color: 'var(--dsw-alias-label-primary)', borderRadius: '8px', padding: '9px 11px', marginBottom: '10px', fontSize: '13px' },
      error: { border: '1px solid var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-interactive-bg-hover-danger)', color: 'var(--dsw-alias-state-error-primary)', borderRadius: '8px', padding: '9px 11px', marginBottom: '10px', fontSize: '13px' },
      warning: { border: '1px solid var(--dsw-alias-state-warn-primary)', background: 'var(--dsw-alias-state-warn-tertiary)', color: 'var(--dsw-alias-state-warn-label)', borderRadius: '8px', padding: '9px 11px', marginBottom: '10px', fontSize: '13px' },
      confirmBox: { border: '1px solid var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-interactive-bg-hover-danger)', borderRadius: '9px', padding: '12px', marginBottom: '12px' },
      actions: { display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '12px', alignItems: 'center' },
      option: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', marginTop: '3px' },
      checkbox: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
    };

    /**
     * 列表显示条数。
     *
     * 只影响面板**显示**：作业照常全量入库，agent 工具与 API 都不受影响。
     * 取的是「按截止时间由近到远的前 N 条」——学习通列表页只给截止时间，
     * 没有布置时间，所以这是能拿到的最近语义。
     * 0 表示不截断，也就是改动前的行为。
     */
    const DISPLAY_LIMITS = [10, 50, 100];
    const DISPLAY_LIMIT_KEY = 'qtaskdo.displayLimit';
    const ASSIGNMENT_SCOPE_KEY = 'qtaskdo.assignmentScope';
    const ASSIGNMENT_SCOPES = ['pending', 'all'];
    /** 与 /api/assignments 的 MAX_LIMIT 一致：面板一次最多拉这么多条。 */
    const FETCH_LIMIT = 500;

    /** 读回的值一律当不可信输入校验：localStorage 可能被手改，也可能是旧版本写的。 */
    function readDisplayLimit() {
      try {
        const raw = window.localStorage.getItem(DISPLAY_LIMIT_KEY);
        const value = Number(raw);
        return DISPLAY_LIMITS.includes(value) ? value : 0;
      } catch {
        // 隐私模式等场景 localStorage 不可用，退化为「全部」
        return 0;
      }
    }

    function writeDisplayLimit(value) {
      try {
        window.localStorage.setItem(DISPLAY_LIMIT_KEY, String(value));
      } catch {
        // 存不下就只在本次会话生效，不阻断操作
      }
    }

    /** 只允许已知范围；localStorage 可能被手改或由旧版本写入。 */
    function readAssignmentScope() {
      try {
        const raw = window.localStorage.getItem(ASSIGNMENT_SCOPE_KEY);
        return ASSIGNMENT_SCOPES.includes(raw) ? raw : 'pending';
      } catch {
        return 'pending';
      }
    }

    function writeAssignmentScope(value) {
      try {
        window.localStorage.setItem(ASSIGNMENT_SCOPE_KEY, value);
      } catch {
        // 存不下就只在本次会话生效，不阻断列表加载。
      }
    }

    function createDueFormatter(language) {
      // rc.3 将宿主语言同步到 <html lang>。整页共用一个 formatter，不为每行重复创建。
      const options = { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' };
      let format;
      try { format = new Intl.DateTimeFormat(language || undefined, options); }
      catch { format = new Intl.DateTimeFormat(undefined, options); }
      return (value) => {
        if (!value) return '—';
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? value : format.format(date);
      };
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
        err.reason = data?.reason;
        throw err;
      }
      return data;
    }

    const NO_ITEMS = [];

    function readPath(path, signal) { return apiJson(path, { signal }); }

    /**
     * 只读结果属于发起它的资源与刷新轮次。失效后即使旧请求仍返回，也不能发布数据或错误。
     * reload 只使当前组件重新读，因此较早启动的写操作结束时不会用旧闭包重载上一筛选。
     */
    function usePanelRead(key, read = readPath) {
      const [revision, setRevision] = useState(0);
      const [result, setResult] = useState(null);
      const reload = useCallback(() => setRevision((n) => n + 1), []);
      useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        async function load() {
          try {
            const data = await read(key, signal);
            if (!signal.aborted) setResult({ key, revision, data, error: '' });
          } catch (e) {
            if (!signal.aborted) {
              const error = e instanceof Error ? e.message : String(e);
              setResult((old) => ({ key, revision, data: old?.key === key ? old.data : null, error }));
            }
          }
        }
        void load();
        return () => controller.abort();
      }, [key, read, revision]);

      const current = result?.key === key ? result : null;
      const loading = current?.revision !== revision;
      return { data: current?.data ?? null, error: loading ? '' : current.error, loading, reload };
    }

    async function readDetail(path, signal) {
      const assignment = await readPath(path, signal);
      signal.throwIfAborted();
      try {
        const data = await readPath(path + '/questions', signal);
        return { assignment, questions: Array.isArray(data.questions) ? data.questions : NO_ITEMS };
      } catch (e) {
        // 取题失败不丢掉本作业的元数据，但绝不能沿用上次成功的可写题单。
        return { assignment, questions: NO_ITEMS, questionError: e instanceof Error ? e.message : String(e) };
      }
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
    function SetupCard({ t, settings, onSaved, onReload }) {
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
              h('div', { style: { fontWeight: 600 } }, t('account.title')),
              h('div', { style: styles.meta },
                t('account.source', { account: settings.usernameMasked || '—', source: valueLabel(t, 'source', settings.source) })
              )
            ),
            h('button', {
              style: { ...styles.button, ...(locked ? styles.buttonDisabled : {}) },
              disabled: locked,
              onClick: () => { if (!locked) { setEditing(true); setError(''); setNotice(''); } },
              title: locked ? t('account.lockHint') : '',
            }, locked ? t('account.locked') : t('account.edit'))
          ),
          locked ? h('div', { style: styles.meta }, t('account.envNote')) : null
        );
      }

      const save = async () => {
        if (busy) return;
        if (username.trim() === '' || password.trim() === '') {
          setError(note('account.required'));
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
          setNotice(note('account.saved'));
          setEditing(false);
          onSaved();
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally { setBusy(false); }
      };

      return h('div', { style: styles.card },
        h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, configured ? t('account.editTitle') : t('account.connect')),
        h('div', { style: styles.meta },
          t('account.storage')
        ),
        h('label', { style: styles.label }, t('account.username'),
          h('input', {
            style: styles.input, type: 'text', value: username, autoComplete: 'off',
            onChange: (event) => setUsername(event.target.value),
          })
        ),
        h('label', { style: styles.label }, t('account.password'),
          h('input', {
            style: styles.input, type: 'password', value: password, autoComplete: 'off',
            onChange: (event) => setPassword(event.target.value),
          })
        ),
        h('label', { style: styles.label }, t('account.fid'),
          h('input', {
            style: styles.input, type: 'text', inputMode: 'numeric', value: fid,
            onChange: (event) => setFid(event.target.value),
          })
        ),
        error ? h('div', { style: { ...styles.error, marginTop: '10px' } }, messageText(t, error)) : null,
        notice ? h('div', { style: { ...styles.notice, marginTop: '10px' } }, messageText(t, notice)) : null,
        h('div', { style: styles.actions },
          h('button', { style: { ...styles.buttonPrimary, ...(busy ? styles.buttonDisabled : {}) }, onClick: save, disabled: busy },
            busy ? t('common.saving') : t('account.save')),
          configured ? h('button', {
            style: styles.button,
            onClick: () => { setEditing(false); setError(''); setNotice(''); },
          }, t('common.cancel')) : null,
          h('button', { style: styles.button, onClick: onReload }, t('account.refresh'))
        )
      );
    }

    function StatusStrip({ t, status }) {
      if (!status) return null;
      const login = status.login || { kind: 'unknown' };
      const bad = login.kind === 'auth' || login.kind === 'verification' || login.kind === 'network';
      return h('div', { style: { ...styles.card, padding: '10px 14px' } },
        h('div', { style: { display: 'flex', gap: '18px', flexWrap: 'wrap', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } },
          h('span', null, t('status.login', { login: valueLabel(t, 'login', login.kind) })),
          h('span', null, t('status.source', { source: valueLabel(t, 'source', status.credentialSource) }))
        ),
        bad && login.message ? h('div', { style: { ...styles.meta, color: 'var(--dsw-alias-state-warn-label)' } }, login.message) : null
      );
    }

    function useAssignmentWrites() {
      // 锁属于面板内的作业，不属于可以关闭的详情。同步更新调用侧快照，挡住 React 重绘前的双击。
      const [states, setStates] = useState(() => new Map());
      const current = useRef(states);
      const change = useCallback((id, state) => {
        const next = new Map(current.current);
        if (state === null) next.delete(id);
        else next.set(id, state);
        current.current = next;
        setStates(next);
      }, []);
      const begin = useCallback((id, kind) => {
        if (current.current.has(id)) return false;
        change(id, kind);
        return true;
      }, [change]);
      const finish = useCallback((id, unknown = false) => change(id, unknown ? 'unknown' : null), [change]);
      return { states, begin, finish };
    }

    function QtaskdoPage({ t }) {
      const language = document.documentElement.lang;
      const fmtDue = useMemo(() => createDueFormatter(language), [language]);
      const [actionError, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [selectedId, setSelectedId] = useState(null);
      const writes = useAssignmentWrites();
      const [selectedIds, setSelectedIds] = useState([]);
      const [syncing, setSyncing] = useState(false);
      const [displayLimit, setDisplayLimit] = useState(readDisplayLimit);
      const [assignmentScope, setAssignmentScope] = useState(readAssignmentScope);

      const list = usePanelRead('/assignments?status=' + assignmentScope + '&limit=' + String(FETCH_LIMIT));
      const { data: settings, reload: reloadSettings } = usePanelRead('/settings');
      const { data: status, reload: reloadStatus } = usePanelRead('/status');
      const { loading, reload: reloadList } = list;
      const items = Array.isArray(list.data?.assignments) ? list.data.assignments : NO_ITEMS;
      const error = actionError || list.error;
      const totalLabel = t(assignmentScope === 'all' ? 'list.totalAll' : 'list.totalPending', { count: items.length });

      /**
       * 面板只截断显示，不截断取数：一次拉满上限，才能在「显示前 N 条」旁边
       * 写出真实总数，也才能让用户切回「全部」时不必再请求一次。
       */
      const visibleItems = useMemo(
        () => (displayLimit === 0 ? items : items.slice(0, displayLimit)),
        [items, displayLimit],
      );

      /**
       * 勾选只允许作用于看得见的作业。
       *
       * 截断显示后，被藏起来的作业如果还留在 selectedIds 里，批量操作会改到
       * 用户根本没看到的记录——那是最容易造成「我什么时候标的完成」的那类事故。
       */
      useEffect(() => {
        const visible = new Set(visibleItems.map((item) => item.id));
        setSelectedIds((previous) => {
          const next = previous.filter((id) => visible.has(id));
          return next.length === previous.length ? previous : next;
        });
      }, [visibleItems]);

      const reloadAll = useCallback(() => {
        setError('');
        reloadList(); reloadSettings(); reloadStatus();
      }, [reloadList, reloadSettings, reloadStatus]);

      const syncNow = async () => {
        if (syncing) return;
        setSyncing(true); setError(''); setNotice('');
        try {
          const summary = await apiJson('/sync', { method: 'POST', headers: UI_HEADERS, body: '{}' });
          // 外部 sidecar 可能仍是旧版：HTTP 200 且 ok:false 绝不是「成功零新增」。
          if (summary?.ok !== true || (summary.status !== undefined && summary.status !== 'success')) {
            setError(note('sync.failed')); reloadStatus(); return;
          }
          setNotice(note('sync.complete', { inserted: summary.inserted, updated: summary.updated, skipped: summary.skipped }));
          reloadAll();
        } catch (e) {
          if (e?.code === 'sync_cancelled') setNotice(note('sync.cancelled'));
          else if (e?.code === 'sync_failed') {
            const key = 'sync.' + e.reason;
            setError(note(Object.hasOwn(copy, key) ? key : 'sync.failed'));
          } else if (e?.code === 'chaoxing_not_configured') setError(note('sync.notConfigured'));
          else setError(e instanceof Error ? e.message : String(e));
          reloadStatus();
        } finally { setSyncing(false); }
      };

      const batch = async (action) => {
        if (selectedIds.length === 0) return;
        const label = t('batch.' + action);
        if (!window.confirm(t('batch.confirm', { count: selectedIds.length, action: label }))) return;
        setError(''); setNotice('');
        try {
          const result = await apiJson('/assignments/batch', {
            method: 'POST',
            headers: UI_HEADERS,
            body: JSON.stringify({ action, ids: selectedIds }),
          });
          const failed = Array.isArray(result.failed) ? result.failed.length : 0;
          setNotice(note(failed === 0 ? 'batch.complete' : 'batch.partial', { count: result.succeeded.length, failed }));
          setSelectedIds((previous) => previous.filter((id) => !selectedIds.includes(id)));
          // 批量修改或删除了正在查看的作业时，旧详情里的确认不再有效。
          setSelectedId((id) => result.succeeded.includes(id) ? null : id);
          reloadList();
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        }
      };

      const toggle = (id) => {
        setSelectedIds((previous) => previous.includes(id) ? previous.filter((x) => x !== id) : [...previous, id]);
      };

      const needsSetup = settings !== null && settings.configured !== true;

      const page = h('div', { style: styles.page },
        h('div', { style: styles.header },
          h('div', null,
            h('h1', { style: styles.title }, t('page.title')),
            h('div', { style: styles.sub }, t('page.subtitle'))
          ),
          h('div', { style: styles.actions },
            h('button', { style: { ...styles.button, ...(syncing ? styles.buttonDisabled : {}) }, onClick: syncNow, disabled: syncing }, syncing ? t('sync.progress') : t('sync.now')),
            h('button', { style: { ...styles.button, ...(loading ? styles.buttonDisabled : {}) }, onClick: reloadAll, disabled: loading }, loading ? t('common.loading') : t('common.refresh'))
          )
        ),
        error ? h('div', { style: styles.error }, messageText(t, error)) : null,
        notice ? h('div', { style: styles.notice }, messageText(t, notice)) : null,
        h(SetupCard, { t, settings, onSaved: reloadAll, onReload: reloadAll }),
        h(StatusStrip, { t, status }),
        h('div', { style: styles.content },
          h('div', { style: styles.listColumn },
            h('div', { style: { ...styles.card, padding: '9px 12px', display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
              h('label', { style: { ...styles.meta, display: 'flex', gap: '6px', alignItems: 'center', marginTop: 0 } },
                t('list.scope'),
                h('select', {
                  style: styles.select,
                  value: assignmentScope,
                  onChange: (event) => {
                    const next = ASSIGNMENT_SCOPES.includes(event.target.value) ? event.target.value : 'pending';
                    setError('');
                    setAssignmentScope(next);
                    writeAssignmentScope(next);
                  },
                },
                  h('option', { value: 'pending' }, t('list.pending')),
                  h('option', { value: 'all' }, t('list.all'))
                )
              ),
              h('label', { style: { ...styles.meta, display: 'flex', gap: '6px', alignItems: 'center', marginTop: 0 } },
                t('list.limit'),
                h('select', {
                  style: styles.select,
                  value: String(displayLimit),
                  onChange: (event) => {
                    const next = Number(event.target.value);
                    setDisplayLimit(next);
                    writeDisplayLimit(next);
                  },
                },
                  h('option', { value: '0' }, t('list.noLimit')),
                  DISPLAY_LIMITS.map((limit) => h('option', { key: String(limit), value: String(limit) }, t('list.countOption', { count: limit })))
                )
              ),
              h('span', { style: { ...styles.meta, marginTop: 0 } },
                displayLimit !== 0 && items.length > displayLimit
                  ? t('list.limited', { limit: displayLimit, total: totalLabel })
                  : totalLabel
              )
            ),
            selectedIds.length > 0 ? h('div', { style: { ...styles.card, padding: '9px 12px', display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              h('span', { style: { fontSize: '12px', fontWeight: 600 } }, t('batch.selected', { count: selectedIds.length })),
              h('button', { style: styles.button, onClick: () => void batch('done') }, t('batch.done')),
              h('button', { style: styles.button, onClick: () => void batch('dismiss') }, t('batch.dismiss')),
              h('button', { style: styles.buttonDanger, onClick: () => void batch('delete') }, t('batch.delete')),
              h('button', { style: styles.button, onClick: () => setSelectedIds([]) }, t('batch.clear'))
            ) : null,
            loading && items.length === 0 ? h('div', { style: styles.sub }, t('common.loading')) : null,
            !loading && items.length === 0 && !error ? h('div', { style: styles.sub }, needsSetup ? t('list.setupEmpty') : assignmentScope === 'all' ? t('list.empty') : t('list.pendingEmpty')) : null,
            visibleItems.map((item) => h('div', { key: String(item.id), style: { ...styles.card, ...(selectedId === item.id ? styles.selectedCard : {}) } },
              h('div', { style: { ...styles.row, alignItems: 'flex-start' } },
                h('label', { style: { ...styles.checkbox, paddingTop: '3px' } },
                  h('input', { type: 'checkbox', 'aria-label': t('list.choose', { title: item.title || t('assignment.untitled') }), checked: selectedIds.includes(item.id), onChange: () => toggle(item.id) })
                ),
                h('div', { style: { flex: '1 1 0', minWidth: '0' } },
                  h('div', { style: { fontWeight: 600 } }, item.title || t('assignment.untitled')),
                  h('div', { style: styles.meta }, t('assignment.due', { course: item.courseName || t('assignment.courseUnknown'), date: fmtDue(item.dueAt) })),
                  h('div', { style: styles.meta }, item.summary || valueLabel(t, 'state', item.status))
                ),
                h('button', { style: styles.button, onClick: () => setSelectedId(item.id) }, t('list.details'))
              )
            ))
          ),
          selectedId !== null ? h('div', { style: styles.detailColumn },
            h(QtaskdoDetailPanel, { key: selectedId, t, fmtDue, assignmentId: selectedId, onClose: () => setSelectedId(null),
              onSubmitted: reloadList, writeState: writes.states.get(selectedId), beginWrite: writes.begin, finishWrite: writes.finish })
          ) : null
        )
      );
      return h('div', { style: styles.scrollArea }, page);
    }

    function blockedAction(t, decision) {
      if (decision?.allowed === true) return '';
      const key = 'actions.' + decision?.code;
      return Object.hasOwn(copy, key) ? t(key) : decision?.message || t('actions.unavailable');
    }

    function renderQuestionCard(t, question, answer) {
      return h('div', { key: String(question.questionId || question.externalId || question.index), style: styles.questionCard },
        h('div', { style: { fontWeight: 600, lineHeight: 1.5 } }, String(question.index) + '. ' + (question.stem || '')),
        (question.typeLabel || question.type) ? h('div', { style: styles.meta }, question.type && question.type !== 'unknown' && Object.hasOwn(copy, 'question.' + question.type)
          ? t('question.' + question.type) : (question.typeLabel || valueLabel(t, 'question', question.type))) : null,
        (question.options || []).map((option) => h('div', { key: String(option.label), style: styles.option }, String(option.label) + '. ' + String(option.text))),
        answer
      );
    }

    function renderDraftAnswers(t, answers) {
      const filled = answers.filter((answer) => answer.trim() !== '').length;
      let label = t('preview.answer');
      if (filled === 0) label = t('preview.unanswered');
      else if (filled < answers.length) label = t('preview.partial', { filled, total: answers.length });
      return h('div', { style: { marginTop: '8px' } },
        h('div', { style: styles.meta }, label),
        answers.map((answer, index) => h('div', { key: index }, answers.length === 1 && filled === 1 ? answer
          : t('preview.blank', { index: index + 1, answer: answer.trim() ? answer : t('preview.emptyBlank') })))
      );
    }

    function DraftPreview({ t, assignmentId }) {
      const { data, loading, error, reload } = usePanelRead('/assignments/' + String(assignmentId) + '/draft');
      const questions = data?.questions;
      const failed = !loading && (error || data?.ok !== true || !Array.isArray(questions));
      let body;
      if (loading) body = h('div', { style: styles.meta, role: 'status' }, t('preview.loading'));
      else if (failed) body = h('div', { style: styles.error, role: 'alert' }, t('preview.failed'), error ? ' ' + error : null);
      else if (questions.length === 0) body = h('div', { style: styles.meta }, t('preview.empty'));
      else body = questions.map((question) => renderQuestionCard(t, question, renderDraftAnswers(t, question.answers)));
      return h('section', { 'aria-label': t('preview.title'), style: { ...styles.card, margin: '8px 0 0', background: 'var(--dsw-alias-bg-layer-1)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
        h('div', { style: { ...styles.row, flexWrap: 'wrap', marginBottom: '8px' } },
          h('h3', { style: { margin: 0, fontSize: '14px' } }, t('preview.title')),
          h('button', { type: 'button', style: { ...styles.button, ...(loading ? styles.buttonDisabled : {}) }, disabled: loading, onClick: reload }, t(failed ? 'preview.retry' : 'preview.refresh'))
        ),
        body
      );
    }

    function QtaskdoDetailPanel({ t, fmtDue, assignmentId, onClose, onSubmitted, writeState, beginWrite, finishWrite }) {
      const detail = usePanelRead('/assignments/' + String(assignmentId), readDetail);
      const { loading } = detail;
      const assignment = detail.data?.assignment ?? null;
      // 同一份作业刷新失败时可以保留标题，但未经本轮核对的旧题不能用于写入。
      const questions = loading || detail.error ? NO_ITEMS : (detail.data?.questions ?? NO_ITEMS);
      const [answers, setAnswers] = useState({});
      const [previewOpen, setPreviewOpen] = useState(false);
      const [waking, setWaking] = useState(false);
      const saving = writeState === 'draft';
      const submitting = writeState === 'submit';
      const unknown = writeState === 'unknown';
      const [submittedHere, setSubmittedHere] = useState(false);
      const actions = loading || detail.error ? null : assignment?.actions;
      const draftBlock = submittedHere ? t('actions.submittedHere') : blockedAction(t, actions?.draft);
      const submitBlock = blockedAction(t, actions?.submit);
      const [confirmation, setConfirmation] = useState(null);
      const [notice, setNotice] = useState('');
      const [actionError, setError] = useState('');
      const error = actionError || detail.error || (!loading && detail.data?.questionError) || '';

      const reload = () => {
        setAnswers({}); setConfirmation(null); setSubmittedHere(false); setError(''); setNotice('');
        detail.reload();
      };

      const setAnswer = (questionId, value) => {
        setConfirmation(null);
        setAnswers((previous) => ({ ...previous, [questionId]: value }));
      };

      /**
       * 交给 agent 作答。
       *
       * 这是「一键完成」：Host 侧创建一个新会话、把题目和作业 ID 一起投给它，
       * 用户在会话列表里就能看到它边做边存草稿。正式提交仍然要人在这里确认。
       */
      const handToAgent = async () => {
        // 交给 agent 的流程也会保存草稿；未知回执不能从这条入口绕开核验。
        if (draftBlock || unknown || saving || submitting || waking) return;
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
          setNotice(note('agent.sent', { session: String(data.sessionId).slice(0, 8) }));
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally { setWaking(false); }
      };

      const saveDraft = async () => {
        if (draftBlock || unknown || saving || submitting || waking) return;
        const payload = buildAnswers(questions, answers);
        if (payload.length === 0) { setError(note('draft.empty')); return; }
        if (!window.confirm(t('draft.confirm', { count: payload.length }))) return;
        if (!beginWrite(assignmentId, 'draft')) return;
        setError(''); setNotice('');
        try {
          const result = await apiJson('/assignments/' + String(assignmentId) + '/draft', {
            method: 'POST',
            headers: UI_HEADERS,
            body: JSON.stringify({ confirm: true, answers: payload }),
          });
          const failed = result.failed?.length ?? 0;
          const rejected = result.rejected?.length ?? 0;
          setNotice(note(failed || rejected ? 'draft.partial' : 'draft.saved', { count: result.saved, failed, rejected }));
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e));
        } finally { finishWrite(assignmentId); }
      };

      const beginSubmit = () => {
        if (submitBlock || unknown || saving || submitting || waking) return;
        setError(''); setNotice('');
        if (questions.length === 0) { setError(note('submit.noQuestions')); return; }
        const payload = buildAnswers(questions, answers);
        const missing = questions.length - payload.length;
        if (missing > 0) { setError(note('submit.incomplete', { count: missing })); return; }
        setConfirmation(payload);
      };

      const confirmSubmit = async () => {
        if (submitBlock || unknown || loading || saving || submitting || waking || !confirmation || questions.length === 0) return;
        if (!beginWrite(assignmentId, 'submit')) return;
        // 只发送本次确认时的答案；编辑或刷新会撤销确认，不用后来的表单重新拼包。
        const payload = confirmation;
        let outcomeUnknown = false;
        setError(''); setNotice('');
        try {
          const result = await apiJson('/assignments/' + String(assignmentId) + '/submit', {
            method: 'POST',
            headers: UI_HEADERS,
            body: JSON.stringify({ confirm: true, answers: payload }),
          });
          setNotice(note('submit.done', { count: result.submitted }));
          setSubmittedHere(true);
          setConfirmation(null);
          onSubmitted();
        } catch (e) {
          outcomeUnknown = e?.code === 'unknown';
          setError(e instanceof Error ? e.message : String(e));
          setConfirmation(null);
        } finally { finishWrite(assignmentId, outcomeUnknown); }
      };

      const busy = waking || saving || submitting;
      const draftDisabled = busy || unknown || !!draftBlock;
      const submitDisabled = busy || unknown || !!submitBlock;
      const canPreview = assignment?.status === 'pending' && !submittedHere;

      return h('div', { style: { ...styles.card, padding: '16px' } },
        h('div', { style: styles.row },
          h('div', null,
            h('h2', { style: styles.detailTitle }, assignment ? (assignment.title || t('assignment.untitled')) : t('detail.title')),
            assignment ? h('div', { style: styles.meta }, t('assignment.due', { course: assignment.courseName || t('assignment.courseUnknown'), date: fmtDue(assignment.dueAt) })) : null,
            assignment ? h('div', { style: styles.meta }, valueLabel(t, 'state', submittedHere ? 'done' : assignment.status || 'pending') + (assignment.summary ? ' · ' + assignment.summary : '')) : null
          ),
          h('div', { style: styles.actions },
            h('button', { style: { ...styles.button, ...((loading || busy) ? styles.buttonDisabled : {}) }, onClick: reload, disabled: loading || busy }, loading ? t('common.loading') : t('common.refresh')),
            h('button', { style: styles.button, onClick: onClose }, t('common.close'))
          )
        ),
        error ? h('div', { style: { ...styles.error, marginTop: '12px' } }, messageText(t, error)) : null,
        notice ? h('div', { style: { ...styles.notice, marginTop: '12px' } }, messageText(t, notice)) : null,
        unknown ? h('div', { style: styles.warning, role: 'alert' }, t('submit.unknown')) : null,
        canPreview ? h('button', { type: 'button', style: { ...styles.button, margin: '12px 0' }, 'aria-expanded': previewOpen, onClick: () => setPreviewOpen((open) => !open) }, t(previewOpen ? 'preview.hide' : 'preview.open')) : null,
        canPreview && previewOpen ? h(DraftPreview, { t, assignmentId })
          : loading ? h('div', { style: styles.sub }, t('common.loading')) : h('div', null,
          questions.length === 0 ? h('div', { style: styles.sub }, t('detail.noQuestions'))
            : h('div', { style: { ...styles.meta, marginBottom: '8px' } }, t('detail.review', { count: questions.length })),
          h('div', { style: styles.actions },
            h('button', { style: { ...styles.buttonPrimary, ...(draftDisabled ? styles.buttonDisabled : {}) }, onClick: handToAgent, disabled: draftDisabled, title: draftBlock || undefined }, waking ? t('agent.busy') : t('agent.start')),
            h('button', { style: { ...styles.button, ...(draftDisabled ? styles.buttonDisabled : {}) }, onClick: saveDraft, disabled: draftDisabled, title: draftBlock || undefined }, saving ? t('common.saving') : t('draft.action')),
            h('button', { style: { ...styles.buttonDanger, ...(submitDisabled ? styles.buttonDisabled : {}) }, onClick: beginSubmit, disabled: submitDisabled, title: submitBlock || undefined }, submitting ? t('submit.busy') : t('submit.action'))
          ),
          draftBlock ? h('div', { style: styles.meta }, t('actions.denied', { action: t('draft.action'), reason: draftBlock })) : null,
          submitBlock ? h('div', { style: styles.meta }, t('actions.denied', { action: t('submit.action'), reason: submitBlock })) : null,
          confirmation && !unknown && !submitBlock ? h('div', { style: styles.confirmBox },
            h('div', { style: { fontWeight: 600, marginBottom: '6px' } }, t('submit.confirmTitle')),
            h('div', { style: styles.meta }, t('submit.confirmNote')),
            h('div', { style: styles.actions },
              h('button', { style: { ...styles.button, ...(submitting ? styles.buttonDisabled : {}) }, onClick: () => setConfirmation(null), disabled: submitting }, t('common.cancel')),
              h('button', { style: { ...styles.buttonDanger, ...(submitting ? styles.buttonDisabled : {}) }, onClick: confirmSubmit, disabled: submitting }, submitting ? t('submit.busy') : t('submit.confirm'))
            )
          ) : null,
          questions.map((question) => renderQuestionCard(t, question, h('textarea', {
            style: styles.textarea,
            rows: 2,
            value: answers[question.externalId] || '',
            placeholder: t('detail.answerHint'),
            onChange: (event) => setAnswer(question.externalId, event.target.value),
          })))
        )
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
          locale: 'qtaskdo',
        }, QtaskdoPage)));
        return () => { for (const dispose of disposers.splice(0)) dispose(); };
      },
    };
  },
});
