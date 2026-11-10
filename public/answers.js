// 学习通 AI 答案草稿的请求状态与渲染。
//
// 从 app.js 抽出来，原因有两个：
// - app.js 已经接近单文件可维护上限；
// - 答案草稿有自己的缓存/请求状态，和「作业列表怎么渲染」不是同一件事。
//
// 仍然无构建、无框架；通过 list/api/setStatus 注入依赖，不读全局变量。

export function createAnswerPanel({ list, api, setStatus }) {
  const cache = new Map();
  const answering = new Set();
  const saving = new Set();
  const submitting = new Set();
  // 本次会话已成功正式提交的作业；列表 15 秒刷新后不能把提交按钮重新启用。
  const submitted = new Set();
  // 提交请求超时/302，结果未知；必须先到学习通网页确认，不能直接重试。
  const unknown = new Set();
  const statusById = new Map();
  // 最近一次草稿/提交结果；列表 15 秒重绘后仍要能看到成功或逐题失败原因。
  const outcomes = new Map();

  function containerFor(todoId) {
    const article = list.querySelector(`.todo[data-id="${String(todoId)}"]`);
    return article === null ? null : article.querySelector('.todo-answers');
  }

  function setButtonState(todoId) {
    const article = list.querySelector(`.todo[data-id="${String(todoId)}"]`);
    const button = article === null ? null : article.querySelector('.act-answer');
    if (button === null) return;
    const busy = answering.has(todoId) || saving.has(todoId) || submitting.has(todoId);
    button.disabled = busy;
    button.textContent = answering.has(todoId)
      ? '抓题中…'
      : submitting.has(todoId)
        ? '提交中…'
        : saving.has(todoId)
          ? '保存中…'
          : cache.has(todoId)
            ? '重新生成'
            : 'AI 答题';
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

  async function answer(todo) {
    if (answering.has(todo.id) || saving.has(todo.id) || submitting.has(todo.id)) return;
    answering.add(todo.id);
    setButtonState(todo.id);

    const previous = cache.get(todo.id);
    const container = containerFor(todo.id);
    if (container !== null && previous === undefined) {
      container.hidden = false;
      container.textContent = '';
      const loading = document.createElement('p');
      loading.className = 'answer-missing';
      loading.textContent = '正在获取题目并请求 AI 生成草稿…';
      container.append(loading);
    }

    try {
      const data = await api(`/api/assignments/${encodeURIComponent(String(todo.id))}/answers`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      cache.set(todo.id, data);
      // 重新生成后答案集变了，允许再次正式提交。
      submitted.delete(todo.id);
      unknown.delete(todo.id);
      outcomes.delete(todo.id);
      renderForTodo(todo.id, data);
      setStatus('AI 草稿已生成，请人工核对');
    } catch (error) {
      // 重新生成失败时保留上一次草稿，不能让一次失败把已有结果清空。
      if (previous !== undefined) {
        renderForTodo(todo.id, previous);
      } else {
        const current = containerFor(todo.id);
        if (current !== null) current.textContent = '';
      }
      showError(todo.id, error.message);
      outcomes.set(todo.id, { kind: 'error', message: error.message });
      setStatus(error.message, true);
    } finally {
      answering.delete(todo.id);
      setButtonState(todo.id);
    }
  }

  /**
   * 只保存草稿：先让用户在原生 confirm 里确认，再调服务端。
   * 服务端还要求 confirm=true，并且只构造 tempSave=true 的请求。
   */
  async function saveDraft(todoId) {
    if (saving.has(todoId) || submitting.has(todoId) || answering.has(todoId)) return;
    if (submitted.has(todoId) || unknown.has(todoId)) {
      setStatus('这条作业已正式提交或提交结果未知，不能再写草稿', true);
      return;
    }
    if ((statusById.get(todoId) ?? 'pending') !== 'pending') {
      setStatus('作业已完成或已忽略，不能保存草稿', true);
      return;
    }
    const data = cache.get(todoId);
    if (data === undefined) return;

    const answers = draftAnswers(data);
    if (answers.length === 0) {
      setStatus('没有可保存的 AI 答案', true);
      return;
    }

    const confirmed = window.confirm(
      `将把 ${String(answers.length)} 道题的 AI 答案保存到学习通草稿。\n\n` +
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
      // 保存失败时保留已有 AI 草稿，只在容器顶部补一条错误说明。
      outcomes.set(todoId, { kind: 'error', message: error.message });
      showError(todoId, error.message);
      setStatus(error.message, true);
    } finally {
      saving.delete(todoId);
      setSaveButtonState(todoId);
    }
  }

  /**
   * 正式提交：不可撤回。要求每一题都有非空 AI 草稿，并由用户二次确认。
   * 服务端还会再次要求 confirm=true，且只构造 pyFlag=3 的表单。
   */
  async function submitAll(todoId) {
    if (submitting.has(todoId) || saving.has(todoId) || answering.has(todoId)) return;
    if (unknown.has(todoId)) {
      setStatus('上次提交结果未知，请先到学习通网页确认，不能直接重试', true);
      return;
    }
    if ((statusById.get(todoId) ?? 'pending') === 'dismissed') {
      setStatus('作业已忽略，不能正式提交；如需提交请先恢复为待办状态', true);
      return;
    }
    const data = cache.get(todoId);
    if (data === undefined) return;

    const answers = draftAnswers(data);
    if (answers.length === 0) {
      setStatus('没有可提交的 AI 答案', true);
      return;
    }
    const missing = data.questions.length - answers.length;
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
      // 正式提交失败时保留 AI 草稿和页面状态，只补一条错误说明。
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
    /** 给学习通作业追加答案容器和按钮；缓存命中时直接恢复上次草稿。 */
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
      button.textContent = answering.has(todo.id)
        ? '抓题中…'
        : cached === undefined
          ? 'AI 答题'
          : '重新生成';
      button.disabled = answering.has(todo.id);
      button.addEventListener('click', () => void answer(todo));
      article.querySelector('.todo-actions').prepend(button);
    },
  };
}

function renderAnswers(container, data, options = {}) {
  container.textContent = '';

  const header = document.createElement('div');
  header.className = 'answer-header';
  const title = document.createElement('span');
  title.textContent = data.aiEnabled
    ? `AI 草稿${data.model === null ? '' : ` · ${data.model}`}`
    : '未配置 AI，仅显示题目';
  const disclaimer = document.createElement('span');
  disclaimer.textContent = '请人工核对 · 提交需二次确认';
  header.append(title, disclaimer);
  container.append(header);

  if (data.drafts.length > 0 && options.onSaveDraft !== undefined) {
    container.append(buildSaveBar(options));
  }

  if (data.aiError !== null) {
    const error = document.createElement('p');
    error.className = 'answer-warning';
    error.textContent = data.aiError;
    container.append(error);
  }

  const draftById = new Map(data.drafts.map((draft) => [draft.questionExternalId, draft]));
  for (const question of data.questions) {
    const card = document.createElement('article');
    card.className = 'answer-card';

    const stem = document.createElement('div');
    stem.className = 'answer-stem';
    stem.textContent = `${String(question.index)}. ${question.stem}`;
    card.append(stem);

    if (question.options.length > 0) {
      const options = document.createElement('div');
      options.className = 'answer-options';
      for (const option of question.options) {
        const row = document.createElement('div');
        row.textContent = `${option.label}. ${option.text}`;
        options.append(row);
      }
      card.append(options);
    }

    const draft = draftById.get(question.externalId);
    if (draft === undefined) {
      const missing = document.createElement('p');
      missing.className = 'answer-missing';
      missing.textContent = data.aiEnabled ? '没有 AI 答案，请人工作答' : 'AI 未配置';
      card.append(missing);
    } else {
      const answer = document.createElement('div');
      answer.className = 'answer-value';
      const label = document.createElement('strong');
      label.textContent = 'AI 答案：';
      answer.append(label, draft.answer);
      card.append(answer);

      if (draft.explanation !== null) {
        const explanation = document.createElement('p');
        explanation.className = 'answer-explanation';
        explanation.textContent = draft.explanation;
        card.append(explanation);
      }

      const meta = document.createElement('div');
      meta.className = 'answer-meta';
      const confidence = document.createElement('span');
      confidence.className = 'badge';
      confidence.textContent = `置信度 ${String(Math.round(draft.confidence * 100))}%`;
      meta.append(confidence);
      card.append(meta);
    }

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

/**
 * 把面板上的草稿转成 API 形状。
 * questionId 用题目 externalId（学习通页面里的题目标识），index 供服务端兜底匹配。
 */
function draftAnswers(data) {
  const questionById = new Map(data.questions.map((question) => [question.externalId, question]));
  const answers = [];
  for (const draft of data.drafts) {
    const answer = typeof draft.answer === 'string' ? draft.answer.trim() : '';
    const question = questionById.get(draft.questionExternalId);
    if (answer === '' || question === undefined) continue;
    answers.push({
      questionId: question.externalId,
      index: question.index,
      answer,
    });
  }
  return answers;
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
