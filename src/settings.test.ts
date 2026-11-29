import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSettingsStore, maskUsername } from './settings.ts';

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-settings-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('没有设置文件时返回未配置，不抛错', () => {
  withTempDir((dir) => {
    const store = createSettingsStore(dir);
    assert.deepEqual(store.read(), { chaoxing: null });
    assert.equal(store.path, join(dir, 'settings.json'));
  });
});

test('写入后能读回账号、密码与 fid', () => {
  withTempDir((dir) => {
    const store = createSettingsStore(dir);
    store.write({ chaoxing: { username: '13800138000', password: 'p@ss word', fid: '503' } });

    const read = store.read();
    assert.deepEqual(read.chaoxing, {
      username: '13800138000',
      password: 'p@ss word',
      fid: '503',
    });
    // 密码必须原样保留（首尾空白有意义），不能 trim
    assert.equal(read.chaoxing?.password, 'p@ss word');
  });
});

test('写入是原子替换：不留临时文件', () => {
  withTempDir((dir) => {
    const store = createSettingsStore(dir);
    store.write({ chaoxing: { username: 'u', password: 'p', fid: null } });
    store.write({ chaoxing: { username: 'u2', password: 'p2', fid: null } });

    const text = readFileSync(store.path, 'utf8');
    assert.match(text, /u2/);
    assert.doesNotMatch(text, /"u"/);
    // 临时文件应已被 rename 掉
    assert.throws(() => statSync(join(dir, 'settings.json.tmp')));
  });
});

test('另一个写入者的临时文件不被覆盖，失败也不留带凭据的临时文件', () => {
  withTempDir((dir) => {
    const store = createSettingsStore(dir);
    const other = join(dir, 'settings.json.tmp');
    writeFileSync(other, 'another writer');
    store.write({ chaoxing: null });
    assert.equal(readFileSync(other, 'utf8'), 'another writer');
    assert.deepEqual(readdirSync(dir).sort(), ['settings.json', 'settings.json.tmp']);

    rmSync(store.path);
    mkdirSync(store.path); // 阻止 rename，就像目标被占用或无法替换。
    assert.throws(() => store.write({ chaoxing: { username: 'fixture', password: 'test-only', fid: null } }));
    assert.deepEqual(readdirSync(dir).sort(), ['settings.json', 'settings.json.tmp']);
    assert.ok(statSync(store.path).isDirectory());
  });
});

test('设置文件损坏时按未配置处理，进程不会起不来', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'settings.json'), '{ 这不是 JSON');
    const store = createSettingsStore(dir);
    assert.deepEqual(store.read(), { chaoxing: null });
  });
});

test('缺账号或缺密码的条目视为未配置', () => {
  withTempDir((dir) => {
    const path = join(dir, 'settings.json');
    const store = createSettingsStore(dir);

    writeFileSync(path, JSON.stringify({ chaoxing: { username: 'u', password: '' } }));
    assert.deepEqual(store.read(), { chaoxing: null });

    writeFileSync(path, JSON.stringify({ chaoxing: { username: '  ', password: 'p' } }));
    assert.deepEqual(store.read(), { chaoxing: null });

    writeFileSync(path, JSON.stringify({ chaoxing: { username: 42, password: null } }));
    assert.deepEqual(store.read(), { chaoxing: null });
  });
});

test('fid 空白归一成 null', () => {
  withTempDir((dir) => {
    const store = createSettingsStore(dir);
    store.write({ chaoxing: { username: 'u', password: 'p', fid: '   ' } });
    assert.equal(store.read().chaoxing?.fid, null);
  });
});

test('写入 null 等于清空', () => {
  withTempDir((dir) => {
    const store = createSettingsStore(dir);
    store.write({ chaoxing: { username: 'u', password: 'p', fid: null } });
    store.write({ chaoxing: null });
    assert.deepEqual(store.read(), { chaoxing: null });
  });
});

test('账号脱敏只露首尾，短账号全遮', () => {
  // 11 位：留首 3 尾 3，中间至少 3 个星号
  assert.equal(maskUsername('12345678901'), '123*****901');
  assert.equal(maskUsername('abcdef'), '******');
  assert.equal(maskUsername('abcde'), '*****');
  assert.equal(maskUsername('abcd'), '****');
  assert.equal(maskUsername('abc'), '***');
  // 中间段不能泄露完整账号
  assert.doesNotMatch(maskUsername('12345678901'), /12345678901/);
});
