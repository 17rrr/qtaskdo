import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractToken, hashCode } from './auth.ts';

test('等长且相同时通过', () => {
  assert.equal(hashCode('secret-token', 'secret-token'), true);
  assert.equal(hashCode('a', 'a'), true);
});

test('等长但不同时失败', () => {
  assert.equal(hashCode('secret-tokeN', 'secret-token'), false);
  // 只差第一个字符也要失败（不能因为提前返回而误判）
  assert.equal(hashCode('Xecret-token', 'secret-token'), false);
  assert.equal(hashCode('secret-tokeX', 'secret-token'), false);
});

test('长度不同时失败，且不抛异常', () => {
  assert.equal(hashCode('', 'secret'), false);
  assert.equal(hashCode('sec', 'secret'), false);
  assert.equal(hashCode('secret-longer', 'secret'), false);
});

test('空对空视为相等（语义上是「都没设置」，由调用方决定是否调用）', () => {
  assert.equal(hashCode('', ''), true);
});

test('Unicode 口令也能正确比较', () => {
  assert.equal(hashCode('口令测试', '口令测试'), true);
  assert.equal(hashCode('口令测X', '口令测试'), false);
});

test('extractToken 接受 Bearer 形式', () => {
  assert.equal(extractToken('Bearer abc'), 'abc');
  assert.equal(extractToken('bearer abc'), 'abc');
  assert.equal(extractToken('BEARER abc'), 'abc');
  assert.equal(extractToken('Bearer   abc  '), 'abc');
});

test('extractToken 接受裸 token', () => {
  assert.equal(extractToken('abc'), 'abc');
  assert.equal(extractToken('  abc  '), 'abc');
});

test('extractToken 对缺失或空白返回 null', () => {
  assert.equal(extractToken(undefined), null);
  assert.equal(extractToken(''), null);
  assert.equal(extractToken('   '), null);
});

test('Bearer 后面没有内容时不返回空串', () => {
  // "Bearer " 这类头不该被解析成空 token 而通过空口令校验
  const result = extractToken('Bearer ');
  assert.equal(result, null, '空 token 应视为缺失');
});
