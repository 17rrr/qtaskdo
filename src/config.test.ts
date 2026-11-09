import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, scrubSecretsFromEnv } from './config.ts';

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

// ── 学习通作业同步（可选来源）──────────────────────────────

test('不配学习通 Cookie 时同步关闭', () => {
  const { config, errors } = loadConfig(VALID_ENV);
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.equal(config.chaoxing, null);
});

test('学习通 Cookie 打开同步，默认 30 分钟轮询', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_COOKIE: 'UID=1; _uid=2; fid=503',
  });
  assert.deepEqual(errors, []);
  assert.ok(config?.chaoxing);
  assert.equal(config.chaoxing.auth.kind === 'cookie' ? config.chaoxing.auth.cookie : null, 'UID=1; _uid=2; fid=503');
  assert.equal(config.chaoxing.auth.kind, 'cookie');
  assert.equal(config.chaoxing.pollMs, 1_800_000);
  assert.equal(config.chaoxing.baseUrl, 'https://mooc1.chaoxing.com');
});

test('学习通基址去掉尾斜杠，轮询间隔可覆盖', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_COOKIE: 'UID=1',
    CHAOXING_BASE_URL: 'http://127.0.0.1:9999/',
    CHAOXING_POLL_MS: '120000',
  });
  assert.deepEqual(errors, []);
  assert.ok(config?.chaoxing);
  assert.equal(config.chaoxing.baseUrl, 'http://127.0.0.1:9999');
  assert.equal(config.chaoxing.pollMs, 120_000);
});

test('学习通轮询间隔不能低于一分钟', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_COOKIE: 'UID=1',
    CHAOXING_POLL_MS: '1000',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_POLL_MS')));
});

test('学习通 Cookie 含换行时拒绝启动（防头注入）', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_COOKIE: 'UID=1\r\nX-Injected: 1',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_COOKIE')));
});

test('学习通基址非法时拒绝启动', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_COOKIE: 'UID=1',
    CHAOXING_BASE_URL: 'file:///etc/passwd',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_BASE_URL')));
});

test('学习通基址不能带查询串或账号信息', () => {
  for (const bad of [
    'https://mooc1.chaoxing.com/?tenant=abc',
    'https://someuser@mooc1.chaoxing.com',
    'https://mooc1.chaoxing.com/#frag',
  ]) {
    const { config, errors } = loadConfig({
      ...VALID_ENV,
      CHAOXING_COOKIE: 'UID=1',
      CHAOXING_BASE_URL: bad,
    });
    assert.equal(config, null, `${bad} 应被拒绝`);
    assert.ok(errors.some((e) => e.includes('CHAOXING_BASE_URL')));
  }
});

test('学习通非回环地址不能用明文 http（Cookie 会明文过网）', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_COOKIE: 'UID=1',
    CHAOXING_BASE_URL: 'http://mooc1.chaoxing.com',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_BASE_URL')));
});

test('学习通 Cookie 出现控制字符时拒绝启动', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_COOKIE: 'UID=1\u0000X-Injected: 1',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_COOKIE')));
});

test('学习通账号密码启用同步，账号 trim、密码保留原始空白', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_USERNAME: ' 13800138000 ',
    CHAOXING_PASSWORD: '  p@ss word  ',
    CHAOXING_FID: '503',
  });
  assert.deepEqual(errors, []);
  assert.ok(config?.chaoxing);
  assert.equal(config.chaoxing.auth.kind, 'password');
  if (config.chaoxing.auth.kind !== 'password') return;
  assert.equal(config.chaoxing.auth.username, '13800138000');
  assert.equal(config.chaoxing.auth.password, '  p@ss word  ');
  assert.equal(config.chaoxing.auth.fid, '503');
  assert.equal(config.chaoxing.loginBaseUrl, 'https://passport2.chaoxing.com');
});

test('学习通账号密码必须成对配置', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_USERNAME: '13800138000',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_USERNAME')));
});

test('学习通账号密码与 Cookie 不能同时配置', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_USERNAME: '13800138000',
    CHAOXING_PASSWORD: 'secret',
    CHAOXING_COOKIE: 'UID=1',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('只能配置一种')));
});

test('学习通登录基址用非回环 http 时拒绝启动（密码会明文过网）', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_USERNAME: '13800138000',
    CHAOXING_PASSWORD: 'secret',
    CHAOXING_LOGIN_BASE_URL: 'http://passport2.chaoxing.com',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_LOGIN_BASE_URL')));
});

test('学习通密码只含空白时拒绝启动', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_USERNAME: '13800138000',
    CHAOXING_PASSWORD: '   ',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_PASSWORD')));
});

test('学习通账号与 Cookie 冲突优先于缺密码提示', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    CHAOXING_USERNAME: '13800138000',
    CHAOXING_COOKIE: 'UID=1',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('只能配置一种')));
  assert.ok(!errors.some((e) => e.includes('不完整')));
});

test('scrubSecretsFromEnv 删除长期机密但保留其他配置', () => {
  const env: Record<string, string | undefined> = {
    CHAOXING_PASSWORD: 'password',
    CHAOXING_COOKIE: 'UID=1',
    AI_API_KEY: 'sk-test',
    QQBOT_CLIENT_SECRET: 'secret',
    ONEBOT_ACCESS_TOKEN: 'keep',
  };
  scrubSecretsFromEnv(env);
  assert.equal(env.CHAOXING_PASSWORD, undefined);
  assert.equal(env.CHAOXING_COOKIE, undefined);
  assert.equal(env.AI_API_KEY, undefined);
  assert.equal(env.QQBOT_CLIENT_SECRET, undefined);
  assert.equal(env.ONEBOT_ACCESS_TOKEN, 'keep');
});
