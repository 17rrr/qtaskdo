import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ICruiseResult } from 'dependency-cruiser';

const root = fileURLToPath(new URL('../', import.meta.url));

// 只给 fixture 填模块关系，避免在业务源码里放一条故意非法的 import。
const legalGraph = {
  'src/domain.ts': [],
  'src/store/records.ts': ['../domain.ts'],
  'src/sources/chaoxing/client.ts': ['../../store/records.ts'],
  'src/assignments/service.ts': ['../sources/chaoxing/client.ts'],
  'src/web/route.ts': ['../assignments/service.ts'],
  'src/chaoxing-runtime.ts': ['./web/route.ts'],
  'src/main.ts': ['./chaoxing-runtime.ts'],
  'public/app.js': ['./answers.js'],
  'public/answers.js': [],
  'dsh-plugin/index.js': ['./host/tools.js'],
  'dsh-plugin/host/tools.js': [],
  'dsh-plugin/client.js': [],
  'dsh-plugin/runtime/src/main.js': ['./implementation.js'],
  'dsh-plugin/runtime/src/implementation.js': [],
} satisfies Record<string, string[]>;

function checkGraph(t: TestContext, graph: Record<string, string[]>) {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-arch-'));
  t.after(() => {
    assert.equal(dirname(dir), resolve(tmpdir()));
    assert.match(basename(dir), /^qtaskdo-arch-/);
    rmSync(dir, { recursive: true, force: true });
  });

  for (const [source, imports] of Object.entries(graph)) {
    const file = join(dir, source);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ['export {};', ...imports.map((target) => `import '${target}';`)].join('\n'));
  }
  // 使用与 npm run check 相同的入口和配置，包括哪些目录参与校验。
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    scripts: { arch: string };
  };
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'qtaskdo-arch-fixture', private: true, type: 'module', scripts: { arch: scripts.arch },
  }));
  copyFileSync(join(root, '.dependency-cruiser.cjs'), join(dir, '.dependency-cruiser.cjs'));
  copyFileSync(join(root, 'tsconfig.json'), join(dir, 'tsconfig.json'));

  const env = { ...process.env };
  const path = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  env[path] = join(root, 'node_modules', '.bin') + delimiter + (env[path] ?? '');
  const options = { cwd: dir, env, shell: true, encoding: 'utf8', timeout: 30_000 } as const;
  const details = spawnSync('npm --silent run arch -- --output-type json', options);
  if (details.error) throw details.error;
  assert.ok(details.stdout.trim().startsWith('{'), details.stderr || details.stdout);
  const report = JSON.parse(details.stdout) as ICruiseResult;
  // JSON reporter 只列诊断，不以退出码表示违规；退出码必须从生产命令本身取。
  const gate = spawnSync('npm --silent run arch', options);
  if (gate.error) throw gate.error;
  return { report, exitCode: gate.status };
}

test('架构门禁允许组合根向下组装、Web 读业务、两种前端各自复用代码', (t) => {
  const { report, exitCode } = checkGraph(t, legalGraph);
  assert.deepEqual(report.summary.violations, []);
  assert.equal(exitCode, 0);
  const modules = new Set(report.modules.map((module) => module.source));
  for (const entry of ['src/main.ts', 'public/app.js', 'public/answers.js', 'dsh-plugin/host/tools.js']) {
    assert.ok(modules.has(entry), `架构入口漏检：${entry}`);
  }
  assert.ok(!modules.has('dsh-plugin/runtime/src/implementation.js'), '不递归扫描生成产物');
});

test('架构门禁拦截内层反向依赖组合根、前端跨进程直连实现', (t) => {
  const graph = {
    ...legalGraph,
    'src/main.ts': [],
    'src/chaoxing-runtime.ts': [],
    'src/domain.ts': ['./main.ts'],
    'src/store/records.ts': ['../chaoxing-runtime.ts'],
    'src/sources/chaoxing/client.ts': ['../../main.ts'],
    'src/assignments/service.ts': ['../chaoxing-runtime.ts'],
    'src/web/route.ts': ['../main.ts'],
    'public/app.js': ['../src/domain.ts', '../dsh-plugin/client.js'],
    'dsh-plugin/host/tools.js': ['../../src/domain.ts', '../runtime/src/main.js'],
  };
  const { report, exitCode } = checkGraph(t, graph);
  const edges = report.summary.violations.map(({ from, to, rule }) => `${from} -> ${to} (${rule.name})`);
  assert.deepEqual(edges.sort(), [
    'src/domain.ts -> src/main.ts (inner-no-composition)',
    'src/store/records.ts -> src/chaoxing-runtime.ts (inner-no-composition)',
    'src/sources/chaoxing/client.ts -> src/main.ts (inner-no-composition)',
    'src/assignments/service.ts -> src/chaoxing-runtime.ts (inner-no-composition)',
    'src/web/route.ts -> src/main.ts (inner-no-composition)',
    'public/app.js -> src/domain.ts (public-no-server-or-plugin)',
    'public/app.js -> dsh-plugin/client.js (public-no-server-or-plugin)',
    'dsh-plugin/host/tools.js -> src/domain.ts (plugin-no-src)',
    'dsh-plugin/host/tools.js -> dsh-plugin/runtime/src/main.js (plugin-no-runtime)',
  ].sort());
  assert.ok(exitCode !== null && exitCode > 0, '生产架构门禁应以非零退出');
  assert.ok(!report.modules.some(({ source }) => source.endsWith('/implementation.js')),
    '只保留指向 runtime 的边，不深入生成目录');
});
