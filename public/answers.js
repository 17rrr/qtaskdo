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
    renderAnswers(container, data);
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
        renderAnswers(answers, cached);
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

function renderAnswers(container, data) {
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
