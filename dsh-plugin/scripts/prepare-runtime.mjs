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
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, '..');
const repoDir = resolve(pluginDir, '..');
const runtimeDir = join(pluginDir, 'runtime');

/** 运行时的版本号跟插件保持一致，方便用户对着日志报版本。 */
function runtimeVersion() {
  try {
    const plugin = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
    return typeof plugin.version === 'string' ? plugin.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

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
//    这里写一个**最小**的 manifest，不要复制仓库的 package.json：
//    仓库那份带着 devDependencies（typescript 等），装进用户机器后会让人以为
//    运行时需要装依赖，而 qtaskdo 是零运行时依赖的。
writeFileSync(
  join(runtimeDir, 'package.json'),
  JSON.stringify(
    {
      name: 'qtaskdo-runtime',
      version: runtimeVersion(),
      private: true,
      type: 'module',
      description: 'qtaskdo 服务运行时（由 dsh-plugin 打包生成，请勿直接编辑）',
    },
    null,
    2,
  ) + '\n',
);

// 4) 测试文件不随包发布：它们是开发期产物，装到用户机器上只是噪音。
for (const name of readdirSync(runtimeDir, { recursive: true })) {
  if (!name.endsWith('.test.js')) continue;
  rmSync(join(runtimeDir, name), { force: true });
}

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
