import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'qtaskdo-runtime-build-'));
  const plugin = join(root, 'dsh-plugin');
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await Promise.all(['src', 'public', 'dsh-plugin'].map((dir) => mkdir(join(root, dir))));
  await cp(new URL('../scripts/', import.meta.url), join(plugin, 'scripts'), { recursive: true });
  // 仅复用已安装的编译器和类型；源码、tsconfig、输出和数据全部留在夹具。
  await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(root, 'node_modules'), 'junction');
  await writeFile(join(root, 'package.json'), '{"type":"module"}');
  await writeFile(join(plugin, 'package.json'), '{"version":"1.2.3","type":"module"}');
  await writeFile(join(root, 'public', 'index.html'), 'fixture page');
  return { root, plugin, runtime: join(plugin, 'runtime') };
}

function build(root, ...args) {
  const result = spawnSync(process.execPath, ['dsh-plugin/scripts/prepare-runtime.mjs', ...args], {
    cwd: root, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  assert.ifError(result.error);
  return result;
}

test('runtime 先完整构建再替换；后续编译失败不会破坏上一版', async (t) => {
  const { root, plugin, runtime } = await fixture(t);
  const source = join(root, 'src', 'main.ts');
  const entry = join(runtime, 'src', 'main.js');
  await writeFile(source, 'export const value: string = "working";');
  await writeFile(join(root, 'src', 'unused.test.ts'), 'export {};');
  const first = build(root);
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.equal(JSON.parse(await readFile(join(runtime, 'package.json'), 'utf8')).version, '1.2.3');
  assert.equal(await readFile(join(runtime, 'public', 'index.html'), 'utf8'), 'fixture page');
  assert.deepEqual(await readdir(join(runtime, 'src')), ['main.js']);
  const previous = await readFile(entry, 'utf8');

  await writeFile(source, 'export const value: string = 123;');
  const failure = build(root);
  assert.notEqual(failure.status, 0, '故意制造的类型错误应导致构建失败');
  assert.equal(await readFile(entry, 'utf8'), previous, '不能发布半成品');
  assert.equal(await readFile(join(runtime, 'public', 'index.html'), 'utf8'), 'fixture page');
  assert.deepEqual((await readdir(plugin)).sort(), ['package.json', 'runtime', 'scripts']);

  // 恢复编译后可以再次替换；旧构建中不再存在的文件不能混入新包。
  await writeFile(join(runtime, 'src', 'obsolete.js'), '// old generated file');
  await writeFile(source, 'export const value: string = "new";');
  const next = build(root);
  assert.equal(next.status, 0, next.stderr || next.stdout);
  assert.notEqual(await readFile(entry, 'utf8'), previous);
  assert.deepEqual(await readdir(join(runtime, 'src')), ['main.js']);
});

test('非本项目构建的同名 runtime 目录不被替换或清空', async (t) => {
  const { root, runtime } = await fixture(t);
  await writeFile(join(root, 'src', 'main.ts'), 'export {};');
  await mkdir(runtime);
  const sentinel = join(runtime, 'keep.txt');
  await writeFile(sentinel, 'user data');
  const result = build(root);
  assert.notEqual(result.status, 0);
  assert.equal(await readFile(sentinel, 'utf8'), 'user data');
});

test('只读门禁同时报告源码漂移、多余文件与缺失资源，不修改已发布树', async (t) => {
  const { root, runtime } = await fixture(t);
  const main = join(root, 'src', 'main.ts');
  await writeFile(main, 'export const value = 1;');
  assert.equal(build(root).status, 0);
  // 只改 checkout 的行尾，跨平台不应误报。
  const entry = join(runtime, 'src', 'main.js');
  const old = (await readFile(entry, 'utf8')).replace(/\r?\n/g, '\r\n');
  await writeFile(entry, old);
  const good = build(root, '--check');
  assert.equal(good.status, 0, good.stderr);

  await writeFile(main, 'export const value = 2;');
  const extra = join(runtime, 'stale.js');
  await writeFile(extra, 'not from the source tree');
  await rm(join(runtime, 'public', 'index.html'));
  const bad = build(root, '--check');
  assert.notEqual(bad.status, 0);
  for (const file of ['main.js', 'stale.js', 'index.html']) assert.ok(bad.stderr.includes(file), bad.stderr);
  assert.equal(await readFile(entry, 'utf8'), old);
  assert.equal(await readFile(extra, 'utf8'), 'not from the source tree');
  assert.deepEqual(await readdir(join(runtime, 'public')), []);
});
