import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 从公开入口定位包根；把 Host 拆到子目录后，runtime/ 和 homework/ 仍在包根。
export const pluginEntry = new URL('../index.js', import.meta.url);

function pluginDirOf() {
  try {
    return dirname(fileURLToPath(pluginEntry));
  } catch {
    return process.cwd();
  }
}

export function deriveQtaskdoDir() {
  // 安装布局下父目录是 node_modules，不是开发源码；不要在那里找 .env。
  const candidate = dirname(pluginDirOf());
  return existsSync(join(candidate, 'src', 'main.ts')) ? candidate : '';
}

/**
 * qtaskdo 的数据目录。
 *
 * 优先显式配置；否则 DSH_HOME/storages/qtaskdo。**不能放插件包里**：
 * 升级会整个替换包目录，SQLite 和 settings.json 一起没了。
 */
export function dataDirOf(cfg) {
  if (cfg.dataDir) return cfg.dataDir;
  const home = process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh');
  return join(home, 'storages', 'qtaskdo');
}

/**
 * 内嵌运行时：qtaskdo 的服务代码就打在插件包里。
 *
 * 这样插件从 npm/Git 装进 profile 后**不需要**旁边有 qtaskdo 源码。
 *
 * 注意是 `main.js` 而不是 `main.ts`：Node 禁止在 `node_modules` 里做
 * TypeScript 类型剥离（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），
 * 而插件正装在 `node_modules` 下，所以打包时预编译成 JS。
 */
export function embeddedRuntime(cfg) {
  // 显式配置优先：测试与特殊部署可以指向别处。
  const root = cfg.runtimeDir ? cfg.runtimeDir : join(pluginDirOf(), 'runtime');
  // 兼容两种产物：编译后的 .js（正式包），以及开发时可能留下的 .ts。
  for (const entry of [join(root, 'src', 'main.js'), join(root, 'src', 'main.ts')]) {
    if (existsSync(entry)) return { root, entry };
  }
  return null;
}

export function homeworkDirOf(cfg) {
  return cfg.homeworkDir || join(pluginDirOf(), 'homework');
}
