import { test } from 'node:test';
import assert from 'node:assert/strict';
import { updateSaveBar, writeBlockReason } from '../public/answer-controls.js';

function controls() {
  const nodes = new Map(['.answer-save', '.answer-save-note', '.answer-submit', '.answer-submit-note'].map(key => [key, {}]));
  return { querySelector: (key) => nodes.get(key), nodes };
}

test('Web 按服务端独立决定草稿和提交；渲染、重绘及写入前使用同一理由', () => {
  const ui = controls();
  const options = { actions: { draft: { allowed: false, message: '草稿被禁止' }, submit: { allowed: true } } };
  updateSaveBar(ui, options);
  assert.equal(ui.querySelector('.answer-save').disabled, true);
  assert.equal(ui.querySelector('.answer-save-note').textContent, writeBlockReason('draft', options));
  assert.equal(ui.querySelector('.answer-submit').disabled, false);
  options.actions = { draft: { allowed: true }, submit: { allowed: false, message: '提交被禁止' } };
  updateSaveBar(ui, options);
  assert.equal(ui.querySelector('.answer-save').disabled, false);
  assert.equal(ui.querySelector('.answer-submit').disabled, true);
  assert.equal(ui.querySelector('.answer-submit-note').textContent, '提交被禁止');
});

test('Web 缺少规则时保留只读；在途、未知回执不能被服务端静态许可解锁', () => {
  const ui = controls();
  const allow = { draft: { allowed: true }, submit: { allowed: true } };
  for (const options of [{}, { actions: allow, unknown: true }, { actions: allow, saving: true }]) {
    updateSaveBar(ui, options);
    assert.equal(ui.querySelector('.answer-save').disabled, true);
    assert.equal(ui.querySelector('.answer-submit').disabled, true);
  }
  updateSaveBar(ui, { actions: allow, submitted: true });
  assert.equal(ui.querySelector('.answer-save').disabled, true);
  assert.equal(ui.querySelector('.answer-submit').disabled, false);
});
