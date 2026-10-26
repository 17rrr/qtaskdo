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

// ── 里程碑 2 新增配置项 ─────────────────────────────────

test('攒批与去重阈值有默认值', () => {
  const { config } = loadConfig(VALID_ENV);
  assert.ok(config);
  assert.equal(config.batchMaxCount, 30);
  assert.equal(config.batchMaxWaitMs, 180_000);
  assert.equal(config.dedupWindowMs, 86_400_000);
  assert.equal(config.timeZone, 'Asia/Shanghai');
  assert.equal(config.dataDir, 'data');
});

test('攒批与去重阈值可覆盖（测试要把它们调小）', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    BATCH_MAX_COUNT: '2',
    BATCH_MAX_WAIT_MS: '50',
    DEDUP_WINDOW_MS: '1000',
    TZ: 'UTC',
  });
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.equal(config.batchMaxCount, 2);
  assert.equal(config.batchMaxWaitMs, 50);
  assert.equal(config.dedupWindowMs, 1000);
  assert.equal(config.timeZone, 'UTC');
});

test('阈值必须是正整数', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, BATCH_MAX_COUNT: '0' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('BATCH_MAX_COUNT')));
});

test('非法时区报错', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, TZ: 'Mars/Olympus' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('TZ')));
});

test('不配 AI 时 ai 为 null（整条管道走规则抽取）', () => {
  const { config, errors } = loadConfig(VALID_ENV);
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.equal(config.ai, null);
});

test('AI 三项齐全时启用', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    AI_BASE_URL: 'https://api.example.com/v1',
    AI_API_KEY: 'sk-test',
    AI_MODEL: 'test-model',
  });
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.ok(config.ai);
  assert.equal(config.ai.model, 'test-model');
  assert.equal(config.ai.timeoutMs, 60_000);
});

test('AI 只配一半是配置错误而不是静默降级', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, AI_BASE_URL: 'https://api.example.com/v1' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('AI_API_KEY')), '应点名缺失项');
  assert.ok(errors.some((e) => e.includes('AI_MODEL')));
});
