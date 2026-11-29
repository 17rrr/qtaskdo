import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.ts';

const TEST_COOKIE = 'UID=1; _uid=2; fid=503';
const TEST_PHONE = 'test-user';
const VALID_ENV = { CHAOXING_COOKIE: TEST_COOKIE };

test('没有学习通凭据也能启动，chaoxing 为 null', () => {
  const { config, errors } = loadConfig({});
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.equal(config.chaoxing.auth, null, '未配置账号不是启动错误，面板要能起来让用户填');
  assert.equal(config.httpPort, 8787);
});

test('合法配置返回 config 且无错误', () => {
  const { config, errors } = loadConfig(VALID_ENV);
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.equal(config.httpPort, 8787);
  assert.equal(config.httpHost, '127.0.0.1');
  assert.equal(config.httpPassword, null);
  assert.equal(config.dataDir, 'data');
  assert.equal(config.timeZone, 'Asia/Shanghai');
  assert.equal(config.chaoxing.auth?.kind, 'cookie');
});

test('端口可覆盖，也允许 0 由系统分配', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, HTTP_PORT: '0' });
  assert.deepEqual(errors, []);
  assert.equal(config?.httpPort, 0);
});

test('端口非法或超出范围时报错', () => {
  for (const value of ['abc', '70000', '-1']) {
    const { config, errors } = loadConfig({ ...VALID_ENV, HTTP_PORT: value });
    assert.equal(config, null);
    assert.ok(errors.some((e) => e.includes('HTTP_PORT')));
  }
});

test('非回环地址必须设置面板口令', () => {
  const withoutPassword = loadConfig({ ...VALID_ENV, HTTP_HOST: '0.0.0.0' });
  assert.equal(withoutPassword.config, null);
  assert.ok(withoutPassword.errors.some((e) => e.includes('HTTP_PASSWORD')));

  const withPassword = loadConfig({
    ...VALID_ENV,
    HTTP_HOST: '0.0.0.0',
    HTTP_PASSWORD: 'secret',
  });
  assert.deepEqual(withPassword.errors, []);
  assert.equal(withPassword.config?.httpPassword, 'secret');
});

test('非法时区报错', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, TZ: 'Mars/Olympus' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('TZ')));
});

test('qtaskdo 不再读取任何 AI 配置项', () => {
  const { config, errors } = loadConfig({
    ...VALID_ENV,
    AI_BASE_URL: 'https://api.example.com/v1',
    AI_API_KEY: 'sk-test',
    AI_MODEL: 'test-model',
    AI_TIMEOUT_MS: '1000',
  });
  assert.deepEqual(errors, [], 'AI_* 不是 qtaskdo 的配置，出现也不应报错');
  assert.ok(config);
  assert.equal('ai' in config, false, 'config 里不应再有 ai 字段');
});

// ── 学习通作业同步 ─────────────────────────────────────────

test('学习通 Cookie 打开同步，默认 30 分钟轮询', () => {
  const { config, errors } = loadConfig({ CHAOXING_COOKIE: TEST_COOKIE });
  assert.deepEqual(errors, []);
  assert.ok(config?.chaoxing.auth);
  assert.equal(config.chaoxing.auth.kind, 'cookie');
  if (config.chaoxing.auth.kind !== 'cookie') return;
  assert.equal(config.chaoxing.auth.cookie, TEST_COOKIE);
  assert.equal(config.chaoxing.pollMs, 1_800_000);
  assert.equal(config.chaoxing.baseUrl, 'https://mooc1.chaoxing.com');
});

test('学习通基址去掉尾斜杠，轮询间隔可覆盖', () => {
  const { config, errors } = loadConfig({
    CHAOXING_COOKIE: TEST_COOKIE,
    CHAOXING_BASE_URL: 'http://127.0.0.1:9999/',
    CHAOXING_POLL_MS: '120000',
  });
  assert.deepEqual(errors, []);
  assert.equal(config?.chaoxing.baseUrl, 'http://127.0.0.1:9999');
  assert.equal(config.chaoxing.pollMs, 120_000);
});

test('学习通轮询间隔不能低于一分钟', () => {
  const { config, errors } = loadConfig({
    CHAOXING_COOKIE: TEST_COOKIE,
    CHAOXING_POLL_MS: '1000',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_POLL_MS')));
});

test('轮询延迟卡在 Node 定时器范围内，过长间隔拒绝启动而不是退化为 1ms', () => {
  assert.equal(loadConfig({ CHAOXING_POLL_MS: '2147483647' }).config?.chaoxing.pollMs, 2_147_483_647);
  for (const value of ['2147483648', '2592000000']) {
    const { config, errors } = loadConfig({ CHAOXING_POLL_MS: value });
    assert.equal(config, null);
    assert.ok(errors.some((error) => error.includes('CHAOXING_POLL_MS')));
  }
});

test('学习通 Cookie 含控制字符时拒绝启动（防头注入）', () => {
  for (const cookie of ['UID=1\r\nX-Injected: 1', 'UID=1\u0000X-Injected: 1']) {
    const { config, errors } = loadConfig({ CHAOXING_COOKIE: cookie });
    assert.equal(config, null);
    assert.ok(errors.some((e) => e.includes('CHAOXING_COOKIE')));
  }
});

test('学习通基址非法时拒绝启动', () => {
  const { config, errors } = loadConfig({
    CHAOXING_COOKIE: TEST_COOKIE,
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
      CHAOXING_COOKIE: TEST_COOKIE,
      CHAOXING_BASE_URL: bad,
    });
    assert.equal(config, null, `${bad} 应被拒绝`);
    assert.ok(errors.some((e) => e.includes('CHAOXING_BASE_URL')));
  }
});

test('学习通非回环地址不能用明文 http（Cookie 会明文过网）', () => {
  const { config, errors } = loadConfig({
    CHAOXING_COOKIE: TEST_COOKIE,
    CHAOXING_BASE_URL: 'http://mooc1.chaoxing.com',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_BASE_URL')));
});

test('学习通账号密码启用同步，账号 trim、密码保留原始空白', () => {
  const { config, errors } = loadConfig({
    CHAOXING_USERNAME: ` ${TEST_PHONE} `,
    CHAOXING_PASSWORD: '  p@ss word  ',
    CHAOXING_FID: '503',
  });
  assert.deepEqual(errors, []);
  assert.ok(config?.chaoxing.auth);
  assert.equal(config.chaoxing.auth.kind, 'password');
  if (config.chaoxing.auth.kind !== 'password') return;
  assert.equal(config.chaoxing.auth.username, TEST_PHONE);
  assert.equal(config.chaoxing.auth.password, '  p@ss word  ');
  assert.equal(config.chaoxing.auth.fid, '503');
  assert.equal(config.chaoxing.loginBaseUrl, 'https://passport2.chaoxing.com');
});

test('学习通账号密码必须成对配置', () => {
  const { config, errors } = loadConfig({ CHAOXING_USERNAME: TEST_PHONE });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_USERNAME')));
});

test('学习通账号密码与 Cookie 不能同时配置', () => {
  const { config, errors } = loadConfig({
    CHAOXING_USERNAME: TEST_PHONE,
    CHAOXING_PASSWORD: 'secret',
    CHAOXING_COOKIE: TEST_COOKIE,
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('只能配置一种')));
});

test('学习通登录基址用非回环 http 时拒绝启动（密码会明文过网）', () => {
  const { config, errors } = loadConfig({
    CHAOXING_USERNAME: TEST_PHONE,
    CHAOXING_PASSWORD: 'secret',
    CHAOXING_LOGIN_BASE_URL: 'http://passport2.chaoxing.com',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_LOGIN_BASE_URL')));
});

test('学习通密码只含空白时拒绝启动', () => {
  const { config, errors } = loadConfig({
    CHAOXING_USERNAME: TEST_PHONE,
    CHAOXING_PASSWORD: '   ',
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('CHAOXING_PASSWORD')));
});

test('学习通账号与 Cookie 冲突优先于缺密码提示', () => {
  const { config, errors } = loadConfig({
    CHAOXING_USERNAME: TEST_PHONE,
    CHAOXING_COOKIE: TEST_COOKIE,
  });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('只能配置一种')));
  assert.ok(!errors.some((e) => e.includes('不完整')));
});
