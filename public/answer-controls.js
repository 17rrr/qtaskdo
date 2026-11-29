/** 展示服务端的规则；本次会话的提交成功或未知回执只能进一步收紧写入。 */
export function writeBlockReason(action, options) {
  if (options.unknown) return '上次提交结果未知，请先到学习通网页确认';
  if (action === 'draft' && options.submitted) return '本次已正式提交，不能用草稿覆盖';
  const decision = options.actions?.[action];
  if (decision?.allowed === true) return '';
  return decision?.message || '未获得作业操作规则，请刷新页面或更新 qtaskdo 服务';
}

export function updateSaveBar(container, options) {
  const busy = options.saving || options.submitting || options.loading;
  for (const action of ['draft', 'submit']) {
    const draft = action === 'draft';
    const selector = draft ? '.answer-save' : '.answer-submit';
    const button = container.querySelector(selector);
    if (!button) continue;
    const reason = writeBlockReason(action, options);
    button.disabled = !!busy || !!reason;
    button.title = reason;
    if (draft) button.textContent = options.saving ? '保存中…' : reason ? '不可保存' : '保存到学习通草稿';
    else button.textContent = options.submitting ? '提交中…' : options.unknown ? '结果未知'
      : reason ? '不可提交' : options.submitted ? '再次提交' : '正式提交到学习通';
    const note = container.querySelector(selector + '-note');
    if (note) note.textContent = reason || (draft ? '只保存草稿，不会正式提交'
      : options.submitted ? '已提交过，可再次提交（会覆盖上一次）' : '正式提交不可撤回');
  }
}

export function buildSaveBar(options) {
  const bar = document.createElement('div');
  bar.className = 'answer-actions';
  for (const [name, handler] of [['save', options.onSaveDraft], ['submit', options.onSubmit]]) {
    const group = document.createElement('span');
    group.className = 'answer-action-group';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'answer-' + name;
    button.addEventListener('click', handler);
    const note = document.createElement('span');
    note.className = name === 'submit' ? 'answer-save-note answer-submit-note' : 'answer-save-note';
    group.append(button, note);
    bar.append(group);
  }
  updateSaveBar(bar, options);
  return bar;
}
