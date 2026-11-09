// 学习通 AI 答案草稿的请求状态与渲染。
//
// 从 app.js 抽出来，原因有两个：
// - app.js 已经接近单文件可维护上限；
// - 答案草稿有自己的缓存/请求状态，和「待办列表怎么渲染」不是同一件事。
//
// 仍然无构建、无框架；通过 list/api/setStatus 注入依赖，不读全局变量。

export function createAnswerPanel({ list, api, setStatus }) {
  const cache = new Map();
  const answering = new Set();
  const saving = new Set();

  function containerFor(todoId) {
    const article = list.querySelector(`.todo[data-id="${String(todoId)}"]`);
    return article === null ? null : article.querySelector('.todo-answers');
  }

  function setButtonState(todoId) {
    const article = list.querySelector(`.todo[data-id="${String(todoId)}"]`);
    const button = article === null ? null : article.querySelector('.act-answer');
    if (button === null) return;
    const busy = answering.has(todoId);
    button.disabled = busy;
    button.textContent = busy
      ? '抓题中…'
      : cache.has(todoId)
        ? '重新生成'
        : 'AI 答题';
  }

  function renderForTodo(todoId, data) {
    const container = containerFor(todoId);
    if (container === null) return;
    container.hidden = false;
    renderAnswers(container, data, saveOptions(todoId));
  }

  function saveOptions(todoId) {
    return {
      saving: saving.has(todoId),
      onSaveDraft: () => void saveDraft(todoId),
    };
  }

  /** 列表重绘后原按钮可能已被替换，状态要按当前 DOM 重新设置。 */
  function setSaveButtonState(todoId) {
    const container = containerFor(todoId);
    const button = container === null ? null : container.querySelector('.answer-save');
    if (button === null) return;
    const busy = saving.has(todoId);
    button.disabled = busy;
    button.textContent = busy ? '保存中…' : '保存到学习通草稿';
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
    if (answering.has(todo.id)) return;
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
      const data = await api(`/api/todos/${encodeURIComponent(String(todo.id))}/answers`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      cache.set(todo.id, data);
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
    if (saving.has(todoId)) return;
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
      const result = await api(`/api/todos/${encodeURIComponent(String(todoId))}/draft`, {
        method: 'POST',
        body: JSON.stringify({ confirm: true, answers }),
      });
      const container = containerFor(todoId);
      if (container !== null) showSaveResult(container, result);
      setStatus(result.message ?? '已保存到学习通草稿');
    } catch (error) {
      // 保存失败时保留已有 AI 草稿，只在容器顶部补一条错误说明。
      showError(todoId, error.message);
      setStatus(error.message, true);
    } finally {
      saving.delete(todoId);
      setSaveButtonState(todoId);
    }
  }

  return {
    /** 给学习通待办追加答案容器和按钮；缓存命中时直接恢复上次草稿。 */
    decorate(article, todo) {
      const answers = document.createElement('div');
      answers.className = 'todo-answers';
      answers.hidden = true;
      article.querySelector('.todo-main').append(answers);

      const cached = cache.get(todo.id);
      if (cached !== undefined) {
        answers.hidden = false;
        renderAnswers(answers, cached, saveOptions(todo.id));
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
  disclaimer.textContent = '请人工核对 · 不会自动提交';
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

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'answer-save';
  button.disabled = options.saving === true;
  button.textContent = options.saving === true ? '保存中…' : '保存到学习通草稿';
  button.addEventListener('click', () => options.onSaveDraft());

  const note = document.createElement('span');
  note.className = 'answer-save-note';
  note.textContent = '只保存草稿，不会正式提交';

  bar.append(button, note);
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

function showSaveResult(container, result) {
  // 多次保存只保留最新结果，避免结果块越堆越多。
  const previous = container.querySelector('.answer-save-result');
  if (previous !== null) previous.remove();

  const savedAny = typeof result.saved === 'number' && result.saved > 0;

  const box = document.createElement('section');
  box.className = savedAny ? 'answer-save-result' : 'answer-save-result answer-save-result-empty';

  const title = document.createElement('p');
  title.className = 'answer-save-title';
  title.textContent = savedAny
    ? '已写入学习通草稿（未正式提交）'
    : '没有写入学习通草稿';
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
