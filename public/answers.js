// 学习通作业题目与答案的渲染与提交。
//
// qtaskdo 不生成答案：题目从 `/questions` 取回，答案由人（或 DSH 里的 agent）
// 填进来，再通过 `/draft` 或 `/submit` 交回学习通。
//
// 仍然无构建、无框架；通过 list/api/setStatus 注入依赖，不读全局变量。

export function createAnswerPanel({ list, api, setStatus }) {
  const cache = new Map();
  const loading = new Set();
  const saving = new Set();
  const submitting = new Set();
  // 本次会话已成功正式提交的作业；列表 15 秒刷新后不能把提交按钮重新启用。
  const submitted = new Set();
  // 提交请求超时/302，结果未知；必须先到学习通网页确认，不能直接重试。
  const unknown = new Set();
  const statusById = new Map();
  // 最近一次草稿/提交结果；列表 15 秒重绘后仍要能看到成功或逐题失败原因。
  const outcomes = new Map();

  function articleFor(todoId) {
    return list.querySelector(`.todo[data-id="${String(todoId)}"]`);
  }

  function containerFor(todoId) {
    const article = articleFor(todoId);
    return article === null ? null : article.querySelector('.todo-answers');
  }

  function setButtonState(todoId) {
    const article = articleFor(todoId);
    const button = article === null ? null : article.querySelector('.act-answer');
    if (button === null) return;
    const busy = loading.has(todoId) || saving.has(todoId) || submitting.has(todoId);
    button.disabled = busy;
    button.textContent = loading.has(todoId)
      ? '取题中…'
      : submitting.has(todoId)
        ? '提交中…'
        : saving.has(todoId)
          ? '保存中…'
          : cache.has(todoId)
            ? '收起题目'
            : '取题作答';
  }

  function renderForTodo(todoId, data) {
    const container = containerFor(todoId);
    if (container === null) return;
    container.hidden = false;
    renderAnswers(container, data, saveOptions(todoId));
    applyOutcome(container, todoId);
  }

  function applyOutcome(container, todoId) {
    const outcome = outcomes.get(todoId);
    if (outcome === undefined) return;
    if (outcome.kind === 'result') {
      showSaveResult(container, outcome.result, outcome.mode);
      return;
    }
    const error = document.createElement('p');
    error.className = 'answer-warning answer-outcome-error';
    error.textContent = outcome.message;
    container.prepend(error);
  }

  function saveOptions(todoId) {
    return {
      saving: saving.has(todoId),
      submitting: submitting.has(todoId),
      submitted: submitted.has(todoId),
      // 学习通允许多次提交；只有用户明确忽略的作业才禁止。
      submittable: (statusById.get(todoId) ?? 'pending') !== 'dismissed',
      unknown: unknown.has(todoId),
      onSaveDraft: () => void saveDraft(todoId),
      onSubmit: () => void submitAll(todoId),
    };
  }

  /** 列表重绘后原按钮可能已被替换，状态要按当前 DOM 重新设置。 */
  function setSaveButtonState(todoId) {
    const container = containerFor(todoId);
    if (container === null) return;
    const busy = saving.has(todoId) || submitting.has(todoId);
    const isSubmitted = submitted.has(todoId);
    const isUnknown = unknown.has(todoId);
    const notSubmittable = (statusById.get(todoId) ?? 'pending') === 'dismissed';
    // 正式提交成功后仍可再次提交；草稿保存则会覆盖已提交的答案，继续禁用。
    const saveBlocked = busy || isSubmitted || isUnknown || notSubmittable;
    const submitBlocked = busy || isUnknown || notSubmittable;

    const saveButton = container.querySelector('.answer-save');
    if (saveButton !== null) {
      saveButton.disabled = saveBlocked;
      saveButton.textContent = saving.has(todoId)
        ? '保存中…'
        : isSubmitted
          ? '已提交'
          : notSubmittable
            ? '不可保存'
            : '保存到学习通草稿';
    }

    const submitButton = container.querySelector('.answer-submit');
    if (submitButton !== null) {
      submitButton.disabled = submitBlocked;
      submitButton.textContent = submitting.has(todoId)
        ? '提交中…'
        : isUnknown
          ? '结果未知'
          : notSubmittable
            ? '不可提交'
            : isSubmitted
              ? '再次提交'
              : '正式提交到学习通';
    }

    const submitNote = container.querySelector('.answer-submit-note');
    if (submitNote !== null) {
      submitNote.textContent = isUnknown
        ? '请先到学习通网页确认'
        : notSubmittable
          ? '作业已忽略'
          : isSubmitted
            ? '已提交过，可再次提交（会覆盖上一次）'
            : '正式提交不可撤回';
    }
  }

  function showError(todoId, message) {
    const container = containerFor(todoId);
    if (container === null) return;
    container.hidden = false;
    const error = document.createElement('p');
    error.className = 'answer-warning';
    error.textContent = message;
    container.prepend(error);
  }

  /** 取题：只读，不写学习通。缓存命中时只切换展开/收起。 */
  async function loadQuestions(todo) {
    if (loading.has(todo.id) || saving.has(todo.id) || submitting.has(todo.id)) return;
    const container = containerFor(todo.id);
    if (cache.has(todo.id)) {
      if (container !== null) container.hidden = !container.hidden;
      setButtonState(todo.id);
      return;
    }

    loading.add(todo.id);
    setButtonState(todo.id);
    if (container !== null) {
      container.hidden = false;
      container.textContent = '';
      const waiting = document.createElement('p');
      waiting.className = 'answer-missing';
      waiting.textContent = '正在从学习通获取题目…';
      container.append(waiting);
    }

    try {
      const data = await api(
        `/api/assignments/${encodeURIComponent(String(todo.id))}/questions`,
      );
      // 把题目整理成「题目 + 可编辑答案」的视图状态。
      const view = {
        questions: data.questions,
        warnings: data.warnings ?? [],
        answers: {},
      };
      cache.set(todo.id, view);
      renderForTodo(todo.id, view);
      setStatus(`已获取 ${String(view.questions.length)} 道题`);
    } catch (error) {
      if (container !== null) container.textContent = '';
      showError(todo.id, error.message);
      outcomes.set(todo.id, { kind: 'error', message: error.message });
      setStatus(error.message, true);
    } finally {
      loading.delete(todo.id);
      setButtonState(todo.id);
    }
  }

  /** 读取面板上当前填写的答案。 */
  function currentAnswers(todoId) {
    const view = cache.get(todoId);
    if (view === undefined) return [];
    const answers = [];
    for (const question of view.questions) {
      const value = (view.answers[question.externalId] ?? '').trim();
      if (value === '') continue;
      answers.push({ questionId: question.externalId, index: question.index, answer: value });
    }
    return answers;
  }

  /**
   * 只保存草稿：先让用户在原生 confirm 里确认，再调服务端。
   * 服务端还要求 confirm=true，并且只构造 tempSave=true 的请求。
   */
  async function saveDraft(todoId) {
    if (saving.has(todoId) || submitting.has(todoId) || loading.has(todoId)) return;
    if (submitted.has(todoId) || unknown.has(todoId)) {
      setStatus('这条作业已正式提交或提交结果未知，不能再写草稿', true);
      return;
    }
    if ((statusById.get(todoId) ?? 'pending') !== 'pending') {
      setStatus('作业已完成或已忽略，不能保存草稿', true);
      return;
    }
    const answers = currentAnswers(todoId);
    if (answers.length === 0) {
      setStatus('还没有填写任何答案', true);
      return;
    }

    const confirmed = window.confirm(
      `将把 ${String(answers.length)} 道题的答案保存到学习通草稿。\n\n` +
        '只保存草稿，不会正式提交。保存后请到学习通网页人工核对并手动提交。\n\n继续？',
    );
    if (!confirmed) return;

    saving.add(todoId);
    setSaveButtonState(todoId);
    try {
      const result = await api(`/api/assignments/${encodeURIComponent(String(todoId))}/draft`, {
        method: 'POST',
        body: JSON.stringify({ confirm: true, answers }),
      });
      outcomes.set(todoId, { kind: 'result', result, mode: 'draft' });
      const container = containerFor(todoId);
      if (container !== null) showSaveResult(container, result);
      setStatus(result.message ?? '已保存到学习通草稿');
    } catch (error) {
      outcomes.set(todoId, { kind: 'error', message: error.message });
      showError(todoId, error.message);
      setStatus(error.message, true);
    } finally {
      saving.delete(todoId);
      setSaveButtonState(todoId);
    }
  }

  /**
   * 正式提交：不可撤回。要求每一题都有非空答案，并由用户二次确认。
   * 服务端还会再次要求 confirm=true，且只构造 pyFlag=3 的表单。
   */
  async function submitAll(todoId) {
    if (submitting.has(todoId) || saving.has(todoId) || loading.has(todoId)) return;
    if (unknown.has(todoId)) {
      setStatus('上次提交结果未知，请先到学习通网页确认，不能直接重试', true);
      return;
    }
    if ((statusById.get(todoId) ?? 'pending') === 'dismissed') {
      setStatus('作业已忽略，不能正式提交；如需提交请先恢复为待办状态', true);
      return;
    }
    const view = cache.get(todoId);
    if (view === undefined) return;

    const answers = currentAnswers(todoId);
    if (answers.length === 0) {
      setStatus('还没有填写任何答案', true);
      return;
    }
    const missing = view.questions.length - answers.length;
    if (missing > 0) {
      setStatus(`还有 ${String(missing)} 道题没有答案，不能正式提交`, true);
      return;
    }

    const confirmed = window.confirm(
      (submitted.has(todoId)
        ? '将再次正式提交到学习通，覆盖上一次提交。\n\n'
        : `将把 ${String(answers.length)} 道题的答案正式提交到学习通。\n\n`) +
        '正式提交后不能撤回，本程序也不能撤销。\n' +
        '请确认已经人工核对每一题。\n\n继续？',
    );
    if (!confirmed) return;

    submitting.add(todoId);
    setButtonState(todoId);
    setSaveButtonState(todoId);
    try {
      const result = await api(`/api/assignments/${encodeURIComponent(String(todoId))}/submit`, {
        method: 'POST',
        body: JSON.stringify({ confirm: true, answers }),
      });
      submitted.add(todoId);
      unknown.delete(todoId);
      // 服务端已把作业标完成；本地也同步，避免下一次刷新又把按钮恢复。
      statusById.set(todoId, 'done');
      outcomes.set(todoId, { kind: 'result', result, mode: 'submit' });
      const container = containerFor(todoId);
      if (container !== null) showSaveResult(container, result, 'submit');
      setStatus(result.message ?? '已正式提交到学习通');
    } catch (error) {
      if (error.code === 'unknown') {
        unknown.add(todoId);
        submitted.delete(todoId);
      }
      const issues = Array.isArray(error.issues) ? error.issues : [];
      const detail = issues
        .slice(0, 3)
        .map((issue) => `${issue.questionId ?? '题目'}：${issue.message}`)
        .join('；');
      const message = detail === '' ? error.message : `${error.message}（${detail}）`;
      outcomes.set(todoId, { kind: 'error', message });
      showError(todoId, message);
      setStatus(error.message, true);
    } finally {
      submitting.delete(todoId);
      setButtonState(todoId);
      setSaveButtonState(todoId);
    }
  }

  return {
    /** 有请求在飞时列表不应重绘，否则会把用户正在填的输入框清空。 */
    busy() {
      return loading.size > 0 || saving.size > 0 || submitting.size > 0;
    },

    /** 给学习通作业追加题目容器和按钮；缓存命中时直接恢复上次视图。 */
    decorate(article, todo) {
      statusById.set(todo.id, todo.status);
      const answers = document.createElement('div');
      answers.className = 'todo-answers';
      answers.hidden = true;
      article.querySelector('.todo-main').append(answers);

      const cached = cache.get(todo.id);
      if (cached !== undefined) {
        answers.hidden = false;
        renderAnswers(answers, cached, saveOptions(todo.id));
        applyOutcome(answers, todo.id);
      }

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'act-answer';
      button.textContent = loading.has(todo.id)
        ? '取题中…'
        : cached === undefined
          ? '取题作答'
          : '收起题目';
      button.disabled = loading.has(todo.id);
      button.addEventListener('click', () => void loadQuestions(todo));
      article.querySelector('.todo-actions').prepend(button);
    },
  };
}

function renderAnswers(container, data, options = {}) {
  container.textContent = '';

  const header = document.createElement('div');
  header.className = 'answer-header';
  const title = document.createElement('span');
  title.textContent = `题目 · ${String(data.questions.length)} 道`;
  const disclaimer = document.createElement('span');
  disclaimer.textContent = '请人工核对 · 提交需二次确认';
  header.append(title, disclaimer);
  container.append(header);

  container.append(buildSaveBar(options));

  for (const question of data.questions) {
    const card = document.createElement('article');
    card.className = 'answer-card';

    const stem = document.createElement('div');
    stem.className = 'answer-stem';
    stem.textContent = `${String(question.index)}. ${question.stem}`;
    card.append(stem);

    if (question.typeLabel !== null && question.typeLabel !== '') {
      const type = document.createElement('div');
      type.className = 'answer-meta';
      type.textContent = question.typeLabel;
      card.append(type);
    }

    if (question.options.length > 0) {
      const optionList = document.createElement('div');
      optionList.className = 'answer-options';
      for (const option of question.options) {
        const row = document.createElement('div');
        row.textContent = `${option.label}. ${option.text}`;
        optionList.append(row);
      }
      card.append(optionList);
    }

    // 题目图片：文本 agent 读不到，但人能看到，所以直接给链接。
    if (question.images.length > 0) {
      const images = document.createElement('div');
      images.className = 'answer-meta';
      for (const src of question.images) {
        const link = document.createElement('a');
        link.href = src;
        link.target = '_blank';
        link.rel = 'noreferrer noopener';
        link.textContent = '题目图片';
        images.append(link, ' ');
      }
      card.append(images);
    }

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'answer-input';
    input.placeholder = '填写答案（单选如 A，多选如 A,C，判断如 对/错）';
    input.value = data.answers[question.externalId] ?? '';
    input.addEventListener('input', () => {
      data.answers[question.externalId] = input.value;
    });
    card.append(input);

    container.append(card);
  }

  if (data.warnings.length > 0) {
    const warnings = document.createElement('ul');
    warnings.className = 'answer-warnings';
    for (const warning of data.warnings) {
      const item = document.createElement('li');
      item.textContent = warning;
      warnings.append(item);
    }
    container.append(warnings);
  }
}

function buildSaveBar(options) {
  const bar = document.createElement('div');
  bar.className = 'answer-actions';
  const busy = options.saving === true || options.submitting === true;
  const isSubmitted = options.submitted === true;
  const isUnknown = options.unknown === true;
  const notSubmittable = options.submittable === false;

  const draftGroup = document.createElement('span');
  draftGroup.className = 'answer-action-group';

  const draftButton = document.createElement('button');
  draftButton.type = 'button';
  draftButton.className = 'answer-save';
  draftButton.disabled = busy || isSubmitted || isUnknown || notSubmittable;
  draftButton.textContent = options.saving === true
    ? '保存中…'
    : isSubmitted
      ? '已提交'
      : notSubmittable
        ? '不可保存'
        : '保存到学习通草稿';
  draftButton.addEventListener('click', () => options.onSaveDraft());

  const draftNote = document.createElement('span');
  draftNote.className = 'answer-save-note';
  draftNote.textContent = '只保存草稿，不会正式提交';
  draftGroup.append(draftButton, draftNote);

  const submitGroup = document.createElement('span');
  submitGroup.className = 'answer-action-group';

  const submitBlocked = busy || isUnknown || notSubmittable;

  const submitButton = document.createElement('button');
  submitButton.type = 'button';
  submitButton.className = 'answer-submit';
  submitButton.disabled = submitBlocked;
  submitButton.textContent =
    options.submitting === true
      ? '提交中…'
      : isUnknown
        ? '结果未知'
        : notSubmittable
          ? '不可提交'
          : isSubmitted
            ? '再次提交'
            : '正式提交到学习通';
  submitButton.addEventListener('click', () => options.onSubmit());

  const submitNote = document.createElement('span');
  submitNote.className = 'answer-save-note answer-submit-note';
  submitNote.textContent = isUnknown
    ? '请先到学习通网页确认'
    : notSubmittable
      ? '作业已忽略'
      : isSubmitted
        ? '已提交过，可再次提交（会覆盖上一次）'
        : '正式提交不可撤回';
  submitGroup.append(submitButton, submitNote);

  bar.append(draftGroup, submitGroup);
  return bar;
}

function showSaveResult(container, result, mode = 'draft') {
  // 多次操作只保留最新结果，避免结果块越堆越多。
  const previous = container.querySelector('.answer-save-result');
  if (previous !== null) previous.remove();

  const count = mode === 'submit' ? result.submitted : result.saved;
  const savedAny = typeof count === 'number' && count > 0;

  const box = document.createElement('section');
  box.className = savedAny ? 'answer-save-result' : 'answer-save-result answer-save-result-empty';

  const title = document.createElement('p');
  title.className = 'answer-save-title';
  if (mode === 'submit') {
    title.textContent = savedAny ? '已正式提交到学习通' : '没有正式提交';
  } else {
    title.textContent = savedAny
      ? '已写入学习通草稿（未正式提交）'
      : '没有写入学习通草稿';
  }
  box.append(title);

  const summary = document.createElement('p');
  summary.textContent = result.message ?? '';
  box.append(summary);

  appendIssues(box, result.rejected, '被拒绝');
  appendIssues(box, result.failed, '保存失败');
  if (result.warnings.length > 0) {
    const warnings = document.createElement('ul');
    for (const warning of result.warnings) {
      const item = document.createElement('li');
      item.textContent = warning;
      warnings.append(item);
    }
    box.append(warnings);
  }

  container.append(box);
}

function appendIssues(box, issues, label) {
  if (issues.length === 0) return;
  const list = document.createElement('ul');
  for (const issue of issues) {
    const item = document.createElement('li');
    const question = issue.questionId === null ? '题目' : `题目 ${issue.questionId}`;
    item.textContent = `${label} · ${question}：${issue.message}`;
    list.append(item);
  }
  box.append(list);
}
