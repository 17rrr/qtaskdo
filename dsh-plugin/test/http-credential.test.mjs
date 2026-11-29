import test from 'node:test';
import assert from 'node:assert/strict';
import { createHttpAccess } from '../host/http-credential.js';
import { baseUrlOf } from '../host/config.js';

const oldPassword = 'fixture-only-legacy';
const changedPassword = 'fixture-only-other';

async function migration(overrides = {}) {
  const config = { baseUrl: 'http://127.0.0.1:3210', httpPassword: oldPassword, workspaceId: 'keep' };
  const entry = { options: { id: 'homework-fixture' } };
  const records = new Map();
  const notices = [];
  let row = { ...config };
  let edits = 0;
  let reads = 0;
  const finished = Promise.withResolvers();
  let stop;
  const store = {
    async modifyRecord(key, update) {
      if (overrides.differentRecord) records.set(key, { kind: 'api-key', key: changedPassword });
      const next = await update(records.get(key));
      if (next !== undefined) records.set(key, next);
    },
    async readRecord(key) {
      reads++;
      if (overrides.storeError) throw new Error(oldPassword);
      return records.get(key);
    },
  };
  const editor = {
    async edit(target, update) {
      assert.equal(target, entry);
      const current = { ...row, ...overrides.current };
      row = update(current, overrides.inherited || {});
      edits++;
      finished.resolve();
    },
  };
  const ctx = {
    fiber: { entry },
    get(name) { return name === 'credentials' ? store : name === 'configEditor' && !overrides.noEditor ? editor : undefined; },
    effect(callback) { stop = callback(); },
  };
  const access = createHttpAccess(ctx, config, baseUrlOf(config), overrides.env || {});
  access.installMigration((message) => { notices.push(message); finished.resolve(); });
  await finished.promise;
  stop();
  return { config, ctx, access, row, records, store, edits, reads, notices };
}

test('干净安装不存取 DSH 记录，显式环境注入无需启用 credentials 服务', async () => {
  let lookups = 0;
  const ctx = { get() { lookups++; }, effect() { throw new Error('新安装不注册迁移'); } };
  const access = createHttpAccess(ctx, {}, baseUrlOf({}), {});
  access.installMigration(assert.fail);
  assert.equal(await access.read(), '');
  const external = createHttpAccess(ctx, {}, baseUrlOf({}), { QTASKDO_HTTP_PASSWORD: changedPassword });
  assert.equal(await external.read(), changedPassword);
  assert.equal(lookups, 0);
});

test('旧值持久化并独立读回才换成非秘密引用；新激活和环境轮换可继续连接', async () => {
  const f = await migration();
  assert.equal(f.edits, 1);
  assert.equal(f.reads, 1);
  assert.equal(f.notices.length, 0);
  assert.equal(f.row.workspaceId, 'keep');
  assert.equal(Object.hasOwn(f.row, 'httpPassword'), false);
  assert.ok(!JSON.stringify(f.row).includes(oldPassword));
  assert.match(f.row.httpCredentialRef, /^qtaskdo-dsh-plugin\/http-[a-f0-9]+$/);
  assert.deepEqual(f.records.get(f.row.httpCredentialRef), { kind: 'api-key', key: oldPassword });
  const next = createHttpAccess(f.ctx, f.row, baseUrlOf(f.row), {});
  assert.equal(await next.read(), oldPassword);
  f.records.set(f.row.httpCredentialRef, { kind: 'api-key', key: changedPassword });
  assert.equal(await next.read(), changedPassword, '下一次请求读取最新记录');
  const explicit = createHttpAccess(f.ctx, f.row, baseUrlOf(f.row), { QTASKDO_HTTP_PASSWORD: 'explicit-fixture' });
  assert.equal(await explicit.read(), 'explicit-fixture');
});

test('读不到受管凭据不匿名降级；换目标或实例不发送旧密钥', async () => {
  const f = await migration();
  const broken = { ...f.ctx, get() { throw new Error(oldPassword); } };
  await assert.rejects(createHttpAccess(broken, f.row, baseUrlOf(f.row), {}).read(),
    (error) => error.message.includes('凭据不可用') && !error.message.includes(oldPassword));
  await assert.rejects(createHttpAccess(f.ctx, f.row, 'http://127.0.0.1:9999', {}).read(), /不匹配/);
  const another = { ...f.ctx, fiber: { entry: { options: { id: 'other-instance' } } } };
  await assert.rejects(createHttpAccess(another, f.row, baseUrlOf(f.row), {}).read(), /不匹配/);
  f.records.clear();
  await assert.rejects(createHttpAccess(f.ctx, f.row, baseUrlOf(f.row), {}).read(), /凭据不可用/);
});

test('原值、来源或服务有冲突时不清原配置、不覆盖不同的记录、不记录密钥', async (t) => {
  for (const [description, options] of Object.entries({
    '配置编辑服务缺失': { noEditor: true }, '读回失败': { storeError: true },
    '受管记录冲突': { differentRecord: true }, '环境冲突': { env: { QTASKDO_HTTP_PASSWORD: changedPassword } },
    '上层仍有明文': { inherited: { httpPassword: oldPassword } }, '并发变更': { current: { httpPassword: changedPassword } },
    '服务地址变更': { current: { baseUrl: 'http://127.0.0.1:4444' } },
  })) {
    await t.test(description, async () => {
      const f = await migration(options);
      assert.equal(f.edits, 0);
      assert.equal(f.row.httpPassword, oldPassword);
      assert.equal(await f.access.read(), oldPassword);
      const messages = f.notices.join(' ');
      assert.ok(messages.length > 0);
      assert.ok(!messages.includes(oldPassword) && !messages.includes(changedPassword));
      if (options.differentRecord) assert.equal([...f.records.values()][0].key, changedPassword);
    });
  }
});
