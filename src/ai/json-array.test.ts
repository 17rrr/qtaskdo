import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractJsonArray } from './json-array.ts';

test('从围栏代码块里剥出 JSON', () => {
  const text = '```json\n[{"title":"a"}]\n```';
  assert.deepEqual(extractJsonArray(text), [{ title: 'a' }]);
});

test('从带解释文字的返回里剥出 JSON 数组', () => {
  const text = '好的，结果如下：\n[{"title":"a"}]\n以上。';
  assert.deepEqual(extractJsonArray(text), [{ title: 'a' }]);
});

test('完全不是 JSON 时抛错（交给调用方重试）', () => {
  assert.throws(() => extractJsonArray('抱歉，我无法处理'), /不是合法 JSON/);
  assert.throws(() => extractJsonArray('   '), /为空/);
});
