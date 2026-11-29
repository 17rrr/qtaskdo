import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { homeworkDirOf } from './paths.js';

/** 作业目录注册成 DSH 工作区时的分组标题。 */
const HOMEWORK_WORKSPACE_TITLE = '作业';

/**
 * 确保作业目录存在，并把它变成自己的项目根。
 *
 * 那个 `.git` 是**标记**，不是真的仓库：DSH 用 `.git` 判断项目根，
 * 有了它，向上遍历就停在作业目录，不会读到上层仓库的 `AGENTS.md`。
 * 用目录而不是文件，是因为目录在 Windows 上不需要额外权限、也不会被 git 当成子模块。
 */
async function ensureHomeworkDir(cfg) {
  const dir = homeworkDirOf(cfg);
  await mkdir(dir, { recursive: true });
  // 目录已存在时 mkdir 不会抛错，正好用于幂等创建标记。
  await mkdir(join(dir, '.git'), { recursive: true });
  return dir;
}

/**
 * 取 workspaceRegistry。
 *
 * 三种宿主形态都要支持，因为 DSH 里它们都真实出现过：
 *   - 外层 ctx：`.get('name')` 与 `ctx.name` 都可用
 *   - `ctx.inject` 回调参数：`cb.name` 可用；某些加载路径下没有 `.get`
 *
 * 真实故障是 `ctx.get is not a function`，每次插件加载都报一遍，工作区因此
 * 从未注册成功。所以这里按「谁有就用谁」的顺序逐个试，全部失败返回 null。
 */
function workspaceRegistryOf(...candidates) {
  for (const ctxLike of candidates) {
    if (ctxLike === undefined || ctxLike === null) continue;
    try {
      if (typeof ctxLike.get === 'function') {
        const registry = ctxLike.get('workspaceRegistry');
        if (registry !== undefined && registry !== null) return registry;
      }
    } catch {
      // 没有 inject 权限时 get 会抛，继续试属性访问。
    }
    try {
      const registry = ctxLike.workspaceRegistry;
      if (registry !== undefined && registry !== null) return registry;
    } catch {
      // 属性访问同样可能抛，换下一个候选。
    }
  }
  return null;
}

/**
 * 新会话该挂到哪。
 *
 * 工作目录永远是作业目录（见 homeworkDirOf 的注释）。
 *
 * **工作区必须主动注册。** `resolveByPath()` 只查不建：作业目录是插件自己
 * 新建的，注册表里当然没有它，于是永远解析失败、会话掉进 Ungrouped——
 * 用户装完插件在左侧栏根本看不到「作业」这个分组。
 * 所以先用 `create(path, title)`（同一个目录重复调用是幂等的）。
 *
 * 三级兜底，目标是**永远不掉进 Ungrouped**：
 *   1. 自己的作业工作区
 *   2. 解析/创建一个都失败时，用 DSH 的默认工作区
 *   3. 连默认工作区都拿不到，才退回 cwd
 *
 * @param candidates 一个或多个 context；按顺序找 workspaceRegistry。
 */
export async function resolveSessionTarget(candidates, cfg) {
  const dir = await ensureHomeworkDir(cfg);

  if (cfg.workspaceId) return { workspaceId: cfg.workspaceId };

  const registry = workspaceRegistryOf(...(Array.isArray(candidates) ? candidates : [candidates]));
  if (registry !== null) {
    const own = await findOrCreateWorkspace(registry, dir);
    if (own !== null) return { workspaceId: own };

    // 作业目录注册不上（权限、realpath 失败）时，宁可挂到 DSH 默认工作区，
    // 也不要让会话变成 Ungrouped——用户在左侧栏找不到它，等于按钮没反应。
    const fallback = defaultWorkspaceIdOf(registry);
    if (fallback !== null) return { workspaceId: fallback };
  }
  return { cwd: dir };
}

/**
 * 把作业目录变成工作区，返回 id；做不到返回 null。
 *
 * `create` 是幂等的：已有同规范路径的记录会原样返回，标题不变。
 * 插件加载时调过一次，交活时再调一次，代价可忽略，换来的是
 * 「用户手动删掉那个工作区后，下次交活会重新建出来」。
 */
async function findOrCreateWorkspace(registry, dir) {
  if (typeof registry.create === 'function') {
    try {
      const workspace = await registry.create(dir, HOMEWORK_WORKSPACE_TITLE);
      if (workspace !== undefined && workspace !== null) return workspace.id;
    } catch {
      // 目录不可 realpath（被占用/权限）时 create 会 reject，继续往下兜底。
    }
  }
  if (typeof registry.resolveByPath === 'function') {
    try {
      const workspace = await registry.resolveByPath(dir);
      if (workspace !== undefined && workspace !== null) return workspace.id;
    } catch {
      // resolveByPath 对不存在/不可 realpath 的路径会 reject。
    }
  }
  return null;
}

/**
 * DSH 的默认工作区 id。
 *
 * 取自 `list()` 里标记为默认的那条；注册表没暴露标记时退而用第一条。
 * 只读、不创建：拿不到就返回 null，由调用方决定下一步。
 */
function defaultWorkspaceIdOf(registry) {
  try {
    if (typeof registry.list !== 'function') return null;
    const workspaces = registry.list();
    if (!Array.isArray(workspaces) || workspaces.length === 0) return null;
    const preferred = workspaces.find((workspace) => workspace?.isDefault === true);
    const chosen = preferred ?? workspaces[0];
    return chosen?.id ?? null;
  } catch {
    return null;
  }
}
