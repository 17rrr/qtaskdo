import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.ts';

const VALID_ENV = {
  ONEBOT_ACCESS_TOKEN: 'secret-token',
  WATCHED_GROUP_IDS: '111,222',
};

test('合法配置返回 config 且无错误', () => {
  const { config, errors } = loadConfig(VALID_ENV);
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.equal(config.onebotToken, 'secret-token');
  assert.deepEqual([...config.watchedGroupIds], ['111', '222']);
});

test('端口未配置时使用默认值', () => {
  const { config } = loadConfig(VALID_ENV);
  assert.ok(config);
  assert.equal(config.onebotPort, 16700);
  assert.equal(config.httpPort, 8787);
});

test('缺少 token 时报错且不返回 config', () => {
  const { config, errors } = loadConfig({ WATCHED_GROUP_IDS: '111' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('ONEBOT_ACCESS_TOKEN')));
});

test('token 为空白视为缺失', () => {
  const { config, errors } = loadConfig({ ONEBOT_ACCESS_TOKEN: '   ', WATCHED_GROUP_IDS: '111' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('ONEBOT_ACCESS_TOKEN')));
});

test('缺少群号时报错', () => {
  const { config, errors } = loadConfig({ ONEBOT_ACCESS_TOKEN: 't' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('WATCHED_GROUP_IDS')));
});

test('群号不是纯数字时报错', () => {
  const { config, errors } = loadConfig({ ONEBOT_ACCESS_TOKEN: 't', WATCHED_GROUP_IDS: '111,abc' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('abc')));
});

test('端口非法时报错', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, ONEBOT_WS_PORT: 'abc' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('ONEBOT_WS_PORT')));
});

test('端口超出范围时报错', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, ONEBOT_WS_PORT: '70000' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('ONEBOT_WS_PORT')));
});

test('端口可以显式设为 0（由系统分配，测试用）', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, ONEBOT_WS_PORT: '0' });
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.equal(config.onebotPort, 0);
});

test('群号列表容忍空格与空项', () => {
  const { config } = loadConfig({ ONEBOT_ACCESS_TOKEN: 't', WATCHED_GROUP_IDS: ' 111 , , 222 ' });
  assert.ok(config);
  assert.deepEqual([...config.watchedGroupIds], ['111', '222']);
});
