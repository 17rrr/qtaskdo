#!/usr/bin/env node
/**
 * 把 qtaskdo 的服务代码编译进插件包的 `runtime/`。
 *
 * 为什么需要编译，而不是直接跑 TypeScript：
 * 插件装在 profile 的 `node_modules` 下，而 Node **禁止**在 `node_modules`
 * 里做类型剥离（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）。
 * 所以必须预编译成 `.js`。
 *
 * 产物：
 *   runtime/src/    —— 编译后的服务代码（.js）
 *   runtime/public/ —— 8787 自带面板的静态文件
 *
 * qtaskdo 零运行时依赖，所以不需要 node_modules。
 */
import { cpSync, existsSync, rmSync, statSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, '..');
const repoDir = resolve(pluginDir, '..');
const runtimeDir = join(pluginDir, 'runtime');

function must(path, label) {
  if (!existsSync(path)) {
    console.error(`[prepare-runtime] 缺少 ${label}：${path}`);
    process.exit(1);
  }
  return path;
}

const src = must(join(repoDir, 'src'), 'src 目录');
const pub = must(join(repoDir, 'public'), 'public 目录');

// 每次全量重建，避免上一版残留文件混进包里。
rmSync(runtimeDir, { recursive: true, force: true });

// 1) 编译 TypeScript → JavaScript
const tsc = join(repoDir, 'node_modules', 'typescript', 'bin', 'tsc');
if (!existsSync(tsc)) {
  console.error('[prepare-runtime] 找不到 typescript，请先在仓库根目录 npm install');
  process.exit(1);
}
try {
  execFileSync(process.execPath, [tsc, '-p', join(here, 'tsconfig.runtime.json')], {
    stdio: 'inherit',
    cwd: repoDir,
  });
} catch {
  console.error('[prepare-runtime] TypeScript 编译失败');
  process.exit(1);
}

// 2) 面板静态文件原样复制
cpSync(pub, join(runtimeDir, 'public'), { recursive: true });

// 3) 插件包内是 ESM 运行时：显式声明 type=module，
//    否则 Node 会按最近的 package.json 猜，容易出意外。
cpSync(join(repoDir, 'package.json'), join(runtimeDir, 'package.json'));

const count = (dir) =>
  readdirSync(dir, { recursive: true }).filter((name) => statSync(join(dir, name)).isFile()).length;

const entry = join(runtimeDir, 'src', 'main.js');
if (!existsSync(entry)) {
  console.error(`[prepare-runtime] 编译后仍缺入口：${entry}`);
  process.exit(1);
}

console.log(
  `[prepare-runtime] runtime 就绪：src(${String(count(join(runtimeDir, 'src')))} 文件) + public(${String(
    count(join(runtimeDir, 'public')),
  )} 文件)`,
);
