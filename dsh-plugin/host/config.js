import { createRequire } from 'node:module';
import { join } from 'node:path';
import { deriveQtaskdoDir, pluginEntry } from './paths.js';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8787';

/**
 * 加载 schemastery 来声明 Config。
 *
 * 开发者若用符号链接安装，Node 会按真实路径解析依赖，
 * 所以 `import '@deepseek-ai/schemastery'` 在这里解析不到；它只存在于 profile 的
 * node_modules。用锚定 profile 的 createRequire 兼容加载：拿不到就不导出 Config，
 * 插件照常工作，只是 DSH 设置页里没有表单（降级而非崩溃）。
 */
function loadSchemastery() {
  // 候选锚点，从最可能到最兜底：
  //   1. 插件自己（`import.meta.url`）——正常装包时就走这条
  //   2. profile 目录——`dsh plugin add` 装的是符号链接，按 realpath 解析会失败
  //   3. DSH 安装目录——运行期拦截会把 @deepseek-ai/* 路由到这里
  const anchors = [pluginEntry];
  if (process.env.DSH_PROFILE_DIR) {
    anchors.push(join(process.env.DSH_PROFILE_DIR, 'noop.js'));
  }
  if (process.env.DSH_HOME && process.env.DSH_PROFILE) {
    anchors.push(join(process.env.DSH_HOME, 'profiles', process.env.DSH_PROFILE, 'noop.js'));
  }
  if (process.env.DSH_INSTALL_DIR) {
    anchors.push(join(process.env.DSH_INSTALL_DIR, 'noop.js'));
  }

  for (const anchor of anchors) {
    try {
      const require = createRequire(anchor);
      const loaded = require('@deepseek-ai/schemastery');
      const z = loaded?.default ?? loaded;
      if (typeof z?.object === 'function') return z;
    } catch {
      // 换下一个锚点
    }
  }
  return null;
}

const z = loadSchemastery();

/**
 * 插件配置。
 *
 * 默认连接本机 sidecar；只有开发布局才推导旁边的 qtaskdo 源码。
 */
export const Config = z === null
  ? undefined
  : z.object({
      baseUrl: z.string().default(DEFAULT_BASE_URL).description('qtaskdo 服务地址'),
      qtaskdoDir: z.string().default('').description('qtaskdo 源码目录；autoStart 时用它启动 sidecar'),
      autoStart: z.boolean().default(true).description('sidecar 不在时自动启动它'),
      requestTimeoutMs: z.natural().min(1000).default(120000).description('单次请求超时（毫秒）'),
      // 只保留非密钥的受管记录引用；旧版本的 httpPassword 由迁移器兼容读取。
      httpCredentialRef: z.string().hidden().default(''),
      workspaceId: z.string().default('').description('「交给 agent 作答」时新会话所属工作区 id；留空按 qtaskdoDir 分组'),
      agentPreset: z.string().default('').description('作业会话的 agent 预设 id；留空用默认预设（保留全部工具，实验作业需要操作电脑）'),
      homeworkDir: z.string().default('').description('作业会话的工作目录；留空用 <插件安装目录>/homework。不要指向 qtaskdo 源码目录'),
      dataDir: z.string().default('').description('qtaskdo 数据目录（SQLite + 面板保存的账号）；留空用 DSH_HOME/storages/qtaskdo'),
      runtimeDir: z.string().default('').description('内嵌运行时目录；留空用插件包内的 runtime/'),
    });

export function baseUrlOf(config) {
  return String(config?.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

export function configOf(config) {
  const raw = config && typeof config === 'object' ? config : {};
  // 配置优先，其次从插件位置推导。这样换电脑不用改配置。
  const qtaskdoDir = raw.qtaskdoDir ? String(raw.qtaskdoDir) : deriveQtaskdoDir();
  return {
    baseUrl: baseUrlOf(raw),
    qtaskdoDir,
    autoStart: raw.autoStart !== false,
    requestTimeoutMs: Number.isFinite(Number(raw.requestTimeoutMs)) ? Number(raw.requestTimeoutMs) : 120000,
    /** 「交给 agent 作答」时把新会话挂到哪个工作区；空则按 qtaskdoDir 分组 */
    workspaceId: raw.workspaceId ? String(raw.workspaceId) : '',
    /**
     * 作业会话用的 agent 预设 id。
     *
     * 默认留空 = 用 DSH 默认预设（工具齐全）。不要默认收紧工具：实验作业
     * 需要真的操作电脑（跑脚本、处理文件），砍掉工具会直接废掉那类作业。
     * 只有明确想让作业会话只用固定工具集时才配它。
     */
    agentPreset: raw.agentPreset ? String(raw.agentPreset) : '',
    /**
     * 作业会话的工作目录。
     *
     * 默认 `<插件安装目录>/homework`。**不要指向 qtaskdo 源码目录**：那里有
     * `AGENTS.md` 与开发 skill，agent 会把自己当成仓库维护者。
     */
    homeworkDir: raw.homeworkDir ? String(raw.homeworkDir) : '',
    /**
     * qtaskdo 数据目录（SQLite + settings.json）。
     *
     * 默认 `DSH_HOME/storages/qtaskdo`。**不能放插件包里**：升级会整个替换
     * 包目录，数据库和面板保存的账号会一起丢。
     */
    dataDir: raw.dataDir ? String(raw.dataDir) : '',
    /**
     * 内嵌运行时目录。
     *
     * 留空 = 插件包里的 `runtime/`（正常情况）。测试与特殊部署可指向别处。
     */
    runtimeDir: raw.runtimeDir ? String(raw.runtimeDir) : '',
  };
}
