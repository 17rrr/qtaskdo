#!/usr/bin/env node
/**
 * 把 qtaskdo 的服务代码复制进插件包的 `runtime/`。
 *
 * 为什么需要这一步：插件从 npm/Git 装进 profile 后，旁边没有 qtaskdo 源码。
 * 服务代码必须跟着插件走，才能做到「装上就能用」。
 *
 * 只复制运行必需的东西：
 *   src/     —— 服务本体（Node 24+ 直接跑 TypeScript，无需编译）
 *   public/  —— 8787 自带面板的静态文件
 *
 * 不复制：tests/、node_modules/、data/、.env、.git。
 * qtaskdo 零运行时依赖，所以不需要 node_modules。
 */
import { cpSync, existsSync, rmSync, statSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 本文件在 <插件根>/scripts/ 下，插件根是它的上一级。
const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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

cpSync(src, join(runtimeDir, 'src'), { recursive: true });
cpSync(pub, join(runtimeDir, 'public'), { recursive: true });

const count = (dir) =>
  readdirSync(dir, { recursive: true }).filter((name) => statSync(join(dir, name)).isFile()).length;

console.log(
  `[prepare-runtime] 已复制 src(${String(count(join(runtimeDir, 'src')))} 文件) + public(${String(
    count(join(runtimeDir, 'public')),
  )} 文件) → ${runtimeDir}`,
);
