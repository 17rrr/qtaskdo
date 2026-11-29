#!/usr/bin/env node
/**
 * 插件安装在 node_modules 下，Node 不对其中的 TypeScript 做类型剥离。
 * 只发布经编译、带静态资源的完整 runtime，不在原地覆盖正在使用的上一版。
 */
import { execFileSync } from 'node:child_process';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = dirname(here);
const repoDir = dirname(pluginDir);
const runtimeDir = join(pluginDir, 'runtime');
const runtimeName = 'qtaskdo-runtime';

function compile(output) {
  const tsc = join(repoDir, 'node_modules', 'typescript', 'bin', 'tsc');
  if (!existsSync(tsc)) throw new Error('找不到 typescript，请先在仓库根目录 npm install');
  const version = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version;
  const src = join(output, 'src');
  mkdirSync(src, { recursive: true });
  execFileSync(process.execPath, [tsc, '-p', join(here, 'tsconfig.runtime.json'), '--outDir', src], {
    stdio: 'inherit', cwd: repoDir,
  });
  if (!statSync(join(src, 'main.js'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('编译后的 runtime 缺少入口 src/main.js');
  }
  for (const name of readdirSync(src, { recursive: true })) {
    if (name.endsWith('.test.js')) rmSync(join(src, name));
  }
  cpSync(join(repoDir, 'public'), join(output, 'public'), { recursive: true });
  // 运行时无第三方依赖，不复制根 package.json 中的开发依赖。
  writeFileSync(join(output, 'package.json'), JSON.stringify({
    name: runtimeName, version, private: true, type: 'module',
    description: 'qtaskdo 服务运行时（由 dsh-plugin 打包生成，请勿直接编辑）',
  }, null, 2) + '\n');
}

function hasPreviousBuild() {
  const info = lstatSync(runtimeDir, { throwIfNoEntry: false });
  if (!info) return false;
  if (info.isDirectory() && !info.isSymbolicLink()) {
    try {
      if (JSON.parse(readFileSync(join(runtimeDir, 'package.json'), 'utf8')).name === runtimeName) return true;
    } catch { /* 缺失或损坏的标记不能证明这个目录属于构建脚本。 */ }
  }
  throw new Error(`不是已生成的 qtaskdo runtime，保留原目录不动：${runtimeDir}`);
}

/** 比较整个发布树：多余文件同样会被 npm pack 收进去，不能只查入口。 */
function verifyBuild(expected, actual) {
  function inventory(root, dir = root, files = new Map()) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) inventory(root, file, files);
      else if (entry.isFile()) files.set(relative(root, file), file);
      else throw new Error(`runtime 含非普通文件：${relative(root, file)}`);
    }
    return files;
  }

  const built = inventory(expected);
  const shipped = inventory(actual);
  const different = [];
  for (const name of new Set([...built.keys(), ...shipped.keys()])) {
    if (built.has(name) && shipped.has(name)) {
      const a = readFileSync(built.get(name));
      const b = readFileSync(shipped.get(name));
      if (a.equals(b)) continue;
      // Git checkout 与本机 tsc 可能使用不同的行尾，二进制资源则必须逐字节一致。
      if (/\.(?:js|json|html|css|svg)$/.test(name) &&
        a.toString('utf8').replace(/\r\n/g, '\n') === b.toString('utf8').replace(/\r\n/g, '\n')) continue;
    }
    different.push(name);
  }
  if (different.length) {
    throw new Error(`内嵌 runtime 已过期：${different.join(', ')}。请运行 npm --prefix dsh-plugin run prepare-runtime`);
  }
}

function build(checkOnly) {
  // 同一文件系统才能 rename；随机 staging 只属于本次构建，不清理其他任务的目录。
  const stage = mkdtempSync(join(checkOnly ? tmpdir() : pluginDir, '.qtaskdo-runtime-'));
  const output = join(stage, 'next');
  const previous = join(stage, 'previous');
  let keepBackup = false;
  try {
    compile(output);
    // Windows 不允许 rename 覆盖非空目录；旧目录被锁时第一步就会失败，原包仍在。
    const hasPrevious = hasPreviousBuild();
    if (checkOnly) {
      if (!hasPrevious) throw new Error('缺少内嵌 runtime，请运行 npm --prefix dsh-plugin run prepare-runtime');
      verifyBuild(output, runtimeDir);
      return;
    }
    if (hasPrevious) renameSync(runtimeDir, previous);
    try {
      renameSync(output, runtimeDir);
    } catch (error) {
      if (hasPrevious) {
        try {
          renameSync(previous, runtimeDir);
        } catch (rollback) {
          keepBackup = true;
          throw new Error(`无法恢复旧 runtime，备份保留在 ${previous}：${rollback.message}`, { cause: error });
        }
      }
      throw error;
    }
  } finally {
    if (!keepBackup) rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

try {
  const checkOnly = process.argv[2] === '--check';
  if (process.argv.length > (checkOnly ? 3 : 2)) throw new Error('用法：prepare-runtime.mjs [--check]');
  build(checkOnly);
  const count = (dir) => readdirSync(join(runtimeDir, dir), { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile()).length;
  console.log(`[prepare-runtime] ${checkOnly ? 'runtime 与源码一致' : 'runtime 就绪'}：src(${count('src')} 文件) + public(${count('public')} 文件)`);
} catch (error) {
  console.error('[prepare-runtime] ' + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
