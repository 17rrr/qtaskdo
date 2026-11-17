/**
 * qtaskdo DSH Host plugin.
 *
 * qtaskdo 是 AI agent 与学习通之间的通信层（对标 gh CLI 之于 GitHub）。
 * 这个插件给它一个 DSH 界面，并把这些能力暴露成 agent 工具：
 * - qtaskdo_list_assignments  列出学习通作业
 * - qtaskdo_get_questions     只读取题（不调用任何模型）
 * - qtaskdo_save_draft        把答案写成学习通草稿（tempSave=true）
 * - qtaskdo_status            查看 qtaskdo 是否在线
 *
 * 不提供 agent 的正式提交工具：正式提交必须由用户在右侧详情页二次确认。
 * UI 代理只放行带 x-qtaskdo-ui 标记的 submit 请求；没有 agent 的提交入口。
 * qtaskdo 是独立 sidecar；插件只通过 HTTP 调用它，不直接接触学习通凭据。
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8787';
const ROUTE_PREFIX = '/qtaskdo-plugin/api';
/** 「交给 agent 作答」的入口；由 Host 侧创建会话并投喂 prompt。 */
const AGENT_ROUTE = '/qtaskdo-plugin/agent';

/** 崩溃后自动重启的退避：1s、2s、4s、8s，之后封顶 30s，最多连试 5 次。 */
const RESTART_BACKOFF_MS = [1000, 2000, 4000, 8000, 30000];
const MAX_RESTART_ATTEMPTS = 5;
/** sidecar 日志滚动上限；超过就换成 .1 再写新的。 */
const LOG_MAX_BYTES = 2 * 1024 * 1024;

/** 作业目录注册成 DSH 工作区时的分组标题。 */
const HOMEWORK_WORKSPACE_TITLE = '作业';

export const name = 'qtaskdo-dsh-plugin';
export const inject = ['tools', 'webServer'];

/**
 * 加载 schemastery 来声明 Config。
 *
 * 插件目录是符号链接（`dsh plugin add` 装的是 link），Node 会按真实路径解析依赖，
 * 所以 `import '@deepseek-ai/schemastery'` 在这里解析不到；它只存在于 profile 的
 * node_modules。用锚定 profile 的 createRequire 兼容加载：拿不到就不导出 Config，
 * 插件照常工作，只是 DSH 设置页里没有表单（降级而非崩溃）。
 */
function loadSchemastery() {
  // 候选锚点，从最可能到最兜底：
  //   1. 插件自己（`import.meta.url`）——正常装包时就走这条
  //   2. profile 目录——`dsh plugin add` 装的是符号链接，按 realpath 解析会失败
  //   3. DSH 安装目录——运行期拦截会把 @deepseek-ai/* 路由到这里
  const anchors = [import.meta.url];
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
 * 这些默认值就是「本机自用」的合理默认：qtaskdo 在 8787，源码在 D:\project\qtaskdo，
 * 面板/工具首次请求时自动拉起 sidecar。
 */
export const Config = z === null
  ? undefined
  : z.object({
      baseUrl: z.string().default(DEFAULT_BASE_URL).description('qtaskdo 服务地址'),
      qtaskdoDir: z.string().default('').description('qtaskdo 源码目录；autoStart 时用它启动 sidecar'),
      autoStart: z.boolean().default(true).description('sidecar 不在时自动启动它'),
      requestTimeoutMs: z.natural().min(1000).default(120000).description('单次请求超时（毫秒）'),
      httpPassword: z.string().default('').description('qtaskdo 的 HTTP_PASSWORD；留空表示未设置'),
      workspaceId: z.string().default('').description('「交给 agent 作答」时新会话所属工作区 id；留空按 qtaskdoDir 分组'),
      agentPreset: z.string().default('').description('作业会话的 agent 预设 id；留空用默认预设（保留全部工具，实验作业需要操作电脑）'),
      homeworkDir: z.string().default('').description('作业会话的工作目录；留空用 <插件安装目录>/homework。不要指向 qtaskdo 源码目录'),
      dataDir: z.string().default('').description('qtaskdo 数据目录（SQLite + 面板保存的账号）；留空用 DSH_HOME/storages/qtaskdo'),
      runtimeDir: z.string().default('').description('内嵌运行时目录；留空用插件包内的 runtime/'),
    });

/**
 * 从插件自身位置推导 qtaskdo 源码目录。
 *
 * 只在**开发布局**下成立：插件在 `<qtaskdo>/dsh-plugin`，父目录的父目录就是
 * 源码目录。`dsh plugin add` 装的是符号链接，Node 会把 `import.meta.url`
 * 解析到真实路径，所以开发时这条也照样命中。
 *
 * **安装形态下必须返回空。** 装进 profile 后路径是
 * `.../node_modules/qtaskdo-dsh-plugin/index.js`，父目录的父目录是
 * `node_modules`——把它当 qtaskdoDir 会让 `.env` 兜底和报错文案指向一个
 * 根本不是源码的地方。判据是那个目录里真的有 `src/main.ts`。
 *
 * 为什么要推导而不是写死：换电脑后盘符/路径都会变，写死的源码绝对路径
 * 会让 autoStart 直接失效，而用户不会想到要去改插件配置。
 */
function deriveQtaskdoDir() {
  try {
    const candidate = dirname(dirname(fileURLToPath(import.meta.url)));
    return existsSync(join(candidate, 'src', 'main.ts')) ? candidate : '';
  } catch {
    return '';
  }
}

function configOf(ctx, config) {
  const raw = config && typeof config === 'object' ? config : {};
  // 配置优先，其次从插件位置推导。这样换电脑不用改配置。
  const qtaskdoDir = raw.qtaskdoDir ? String(raw.qtaskdoDir) : deriveQtaskdoDir();
  return {
    baseUrl: String(raw.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    qtaskdoDir,
    autoStart: raw.autoStart !== false,
    requestTimeoutMs: Number.isFinite(Number(raw.requestTimeoutMs)) ? Number(raw.requestTimeoutMs) : 120000,
    httpPassword: raw.httpPassword ? String(raw.httpPassword) : (process.env.QTASKDO_HTTP_PASSWORD || ''),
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

function headersFor(cfg, extra = {}) {
  const headers = { accept: 'application/json', ...extra };
  if (cfg.httpPassword) headers.authorization = 'Bearer ' + cfg.httpPassword;
  return headers;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function requestJson(cfg, path, options = {}) {
  const url = cfg.baseUrl + path;
  const init = {
    method: options.method || 'GET',
    headers: headersFor(cfg, options.headers || {}),
  };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
    init.headers['content-type'] = 'application/json';
  }
  const res = await fetchWithTimeout(url, init, cfg.requestTimeoutMs);
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    // qtaskdo 的错误体统一是 { error, message }；把 message 单独提出来，
    // 否则 agent 只会看到一串 JSON。
    const message = data && typeof data.message === 'string'
      ? data.message
      : data && data.error
        ? JSON.stringify(data.error)
        : ('HTTP ' + res.status);
    throw new Error('qtaskdo ' + res.status + ': ' + message);
  }
  return data;
}

/** sidecar 日志文件路径：与数据库同目录，即数据目录下。 */
function logPathOf(cfg) {
  return join(dataDirOf(cfg), 'sidecar.log');
}

/**
 * qtaskdo 的数据目录。
 *
 * 优先显式配置；否则 DSH_HOME/storages/qtaskdo。**不能放插件包里**：
 * 升级会整个替换包目录，SQLite 和 settings.json 一起没了。
 */
function dataDirOf(cfg) {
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
function embeddedRuntime(cfg) {
  // 显式配置优先：测试与特殊部署可以指向别处。
  const root = cfg.runtimeDir ? cfg.runtimeDir : join(pluginDirOf(), 'runtime');
  // 兼容两种产物：编译后的 .js（正式包），以及开发时可能留下的 .ts。
  for (const entry of [join(root, 'src', 'main.js'), join(root, 'src', 'main.ts')]) {
    if (existsSync(entry)) return { root, entry };
  }
  return null;
}

/**
 * 追加写 sidecar 日志。
 *
 * 为什么自己写而不是 pipe 到 console：DSH 的宿主进程输出会被吞掉，
 * 用户出问题时根本没有线索。写到文件里，面板和用户都能直接看。
 */
function createLogSink(cfg) {
  let path = logPathOf(cfg);
  let disabled = false;

  function rollIfNeeded() {
    if (path === null) return;
    try {
      if (statSync(path).size > LOG_MAX_BYTES) {
        renameSync(path, path + '.1');
      }
    } catch {
      // 文件还不存在，无需滚动
    }
  }

  return {
    path: () => path,
    write(line) {
      if (path === null || disabled) return;
      try {
        mkdirSync(dirname(path), { recursive: true });
        rollIfNeeded();
        appendFileSync(path, `[${new Date().toISOString()}] ${line}\n`);
      } catch {
        // 写日志失败不能影响 sidecar 本身：一次就够了，之后静默。
        disabled = true;
      }
    },
    /** 读回最近 N 行，供面板/工具排障 */
    tail(maxLines = 40) {
      if (path === null) return [];
      try {
        const text = readFileSync(path, 'utf8');
        const lines = text.trimEnd().split('\n');
        return lines.slice(Math.max(0, lines.length - maxLines));
      } catch {
        return [];
      }
    },
  };
}

/**
 * 启动 sidecar 用哪个 Node。
 *
 * 不能只写 `node`：别人装了 DSH 不等于装了 Node，而 qtaskdo 要求 Node 24+
 * （`node:sqlite`、`--env-file-if-exists`）。只依赖 PATH 的话，换台机器就是
 * 「插件装上了但服务永远起不来」，而且错误只是 ENOENT。
 *
 * 兜底顺序：
 *   1. `QTASKDO_NODE` —— 显式覆盖，测试也用它
 *   2. 宿主自己的 Electron 运行时（`process.execPath` +
 *      `ELECTRON_RUN_AS_NODE=1`）—— 实测 node 24.x，`node:sqlite` 可用，
 *      装完 DSH 就一定存在，不需要用户另外装 Node
 *   3. PATH 里的 `node` —— 最后兜底（例如 web profile 跑在普通 Node 上）
 */
function resolveNodeRunner() {
  const override = process.env.QTASKDO_NODE;
  if (override) return { command: override, args: [], env: {} };

  // 宿主跑在 Electron 里时，同一个可执行文件加上这个环境变量就是纯 Node。
  if (process.versions.electron) {
    return { command: process.execPath, args: [], env: { ELECTRON_RUN_AS_NODE: '1' } };
  }

  return { command: 'node', args: [], env: {} };
}

function makeSidecar(cfg) {
  const log = createLogSink(cfg);
  let child = null;
  let startedByUs = false;
  let starting = null;
  let restartAttempts = 0;
  let restartTimer = null;
  /** 用户主动 dispose 之后不再自动重启 */
  let disposed = false;

  /**
   * 探测 sidecar。
   *
   * 三种状态要分开，否则用户只能看到「超时」这种无用信息：
   *   - up：/api/status 通
   *   - starting：有子进程但还没应答（或端口还没监听）
   *   - down：没有任何进程在应答
   */
  async function probe() {
    try {
      const res = await fetchWithTimeout(cfg.baseUrl + '/api/status', { headers: headersFor(cfg) }, 2500);
      return res.ok ? 'up' : 'down';
    } catch {
      return 'down';
    }
  }

  async function waitUp(deadlineMs) {
    const end = Date.now() + deadlineMs;
    while (Date.now() < end) {
      if ((await probe()) === 'up') return true;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return false;
  }

  function scheduleRestart() {
    // 不要在这里要求 cfg.qtaskdoDir：插件自带 runtime 时它本来就是空的，
    // 那个条件会让自包含安装永远不自动重启。
    if (disposed || !cfg.autoStart) return;
    if (restartAttempts >= MAX_RESTART_ATTEMPTS) {
      log.write(
        `sidecar 连续退出 ${String(restartAttempts)} 次，停止自动重启；` +
          `下次请求会再试。端口被占用（EADDRINUSE）通常等对方退出就好`,
      );
      return;
    }
    const delay = RESTART_BACKOFF_MS[Math.min(restartAttempts, RESTART_BACKOFF_MS.length - 1)];
    restartAttempts += 1;
    log.write(`sidecar 已退出，${String(delay)}ms 后第 ${String(restartAttempts)} 次重启`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void ensure().catch((error) => {
        log.write(`自动重启失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }, delay);
    // 定时器不应阻止宿主进程退出
    if (typeof restartTimer.unref === 'function') restartTimer.unref();
  }

  function spawnSidecar() {
    const runner = resolveNodeRunner();
    const embedded = embeddedRuntime(cfg);
    const dataDir = dataDirOf(cfg);

    // 两种启动方式：
    //   1. 内嵌 runtime/ —— 插件包自带服务代码，装完即用（正常情况）
    //   2. 回退到 cfg.qtaskdoDir/src/main.ts —— 开发者本地链接装法
    //
    // **cwd 不能设在插件包里。** Windows 上进程的当前目录会锁住那个目录，
    // pnpm 升级时要整个替换插件包，rename 会直接 EPERM 失败——实测装不上新版。
    // 服务不依赖 cwd（代码用 import.meta.url 定位，数据走 DATA_DIR），
    // 所以把 cwd 放到包外的数据目录。
    let cwd;
    let script;
    if (embedded !== null) {
      cwd = dataDir;
      script = embedded.entry;
    } else if (cfg.qtaskdoDir) {
      cwd = dataDir;
      script = join(cfg.qtaskdoDir, 'src', 'main.ts');
    } else {
      throw new Error('找不到 qtaskdo 运行时：插件包缺 runtime/，也没有配置 qtaskdoDir');
    }

    // `.env` 是高级覆盖（账号密码、端口、时区）。从多个候选位置找：
    //   1. 数据目录 —— 装好后的规范位置，用户想改就放这儿
    //   2. qtaskdo 源码目录 —— 从本地 clone 迁移过来的旧位置
    // 找到哪个用哪个，并在日志里写明，省得用户猜为什么账号没生效。
    const envFile = [join(dataDir, '.env'), cfg.qtaskdoDir ? join(cfg.qtaskdoDir, '.env') : null]
      .filter((p) => p !== null && existsSync(p))
      .at(0);
    if (envFile !== undefined) log.write(`读取 .env：${envFile}`);

    // cwd 用数据目录，所以它必须先在。日志写入通常已经建过，但不依赖那个副作用。
    mkdirSync(dataDir, { recursive: true });

    log.write(`启动 sidecar：${runner.command} ${script}（cwd=${cwd}）`);
    const spawned = spawn(
      runner.command,
      [
        ...runner.args,
        envFile === undefined ? '--env-file-if-exists=.env' : `--env-file-if-exists=${envFile}`,
        script,
      ],
      {
        cwd,
        env: {
          ...process.env,
          ...runner.env,
          // 数据落在插件包外面，升级不会丢
          DATA_DIR: dataDir,
        },
        // 用 pipe 而不是 ignore：日志要能落到文件，否则出问题无从查起。
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    const pipe = (stream, label) => {
      if (stream === null) return;
      stream.setEncoding('utf8');
      let buffer = '';
      stream.on('data', (chunk) => {
        buffer += chunk;
        // 按行落盘：不把半行拆开，否则日志读起来很难受。
        let index = buffer.indexOf('\n');
        while (index !== -1) {
          log.write(`${label} ${buffer.slice(0, index)}`);
          buffer = buffer.slice(index + 1);
          index = buffer.indexOf('\n');
        }
      });
      stream.on('end', () => {
        if (buffer !== '') log.write(`${label} ${buffer}`);
      });
    };
    pipe(spawned.stdout, 'out');
    pipe(spawned.stderr, 'err');

    return spawned;
  }

  async function ensure() {
    if ((await probe()) === 'up') {
      // 已经在跑（可能是用户自己启动的）：重启计数归零。
      restartAttempts = 0;
      return;
    }
    // 额度用完之后，用户手动触发一次（点面板、调工具）应当重新给机会：
    // 否则端口占用这类暂时问题会让插件永久失效，只能重启 DSH。
    if (restartAttempts >= MAX_RESTART_ATTEMPTS) {
      log.write('手动触发，重置 sidecar 重启计数');
      restartAttempts = 0;
    }
    if (!cfg.autoStart) {
      throw new Error('qtaskdo 不在运行。请先启动 qtaskdo，或在插件设置里打开 autoStart。');
    }
    // 注意：这里**不能**要求 cfg.qtaskdoDir。插件自带 runtime/ 时它是空的，
    // 那种情况下 sidecar 从插件包内启动，照样能自包含运行。
    if (embeddedRuntime(cfg) === null && !cfg.qtaskdoDir) {
      throw new Error('找不到 qtaskdo 运行时：插件包缺 runtime/，也没有配置 qtaskdoDir。');
    }

    // 端口不通但进程还活着：说明它卡住了（例如登录卡在验证码页），
    // 杀掉重来比干等 20 秒报超时更有用。
    if (child !== null) {
      log.write('sidecar 进程存在但 /api/status 不通，重启它');
      try { child.kill(); } catch {}
      child = null;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    if (child === null) {
      // 面板可能同时发出多个请求；只允许一个 spawn，避免重复拉起 sidecar。
      if (starting === null) {
        starting = new Promise((resolve, reject) => {
          const spawned = spawnSidecar();
          let spawnedOk = false;
          spawned.once('spawn', () => { spawnedOk = true; resolve(); });
          spawned.once('error', (error) => {
            log.write(`sidecar 启动失败：${error.message}`);
            if (!spawnedOk) reject(error);
            if (child === spawned) child = null;
          });
          child = spawned;
          startedByUs = true;
          spawned.once('exit', (code, signal) => {
            if (child === spawned) child = null;
            log.write(`sidecar 退出（code=${String(code)} signal=${String(signal)}）`);
            // 用户主动 dispose 时 disposed=true，不会再排重启。
            if (!disposed) scheduleRestart();
          });
        }).finally(() => { starting = null; });
      }
      try {
        await starting;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error('qtaskdo 启动失败：' + message);
      }
    }

    if (!(await waitUp(20000))) {
      const tail = log.tail(12);
      const hint = tail.length === 0 ? '' : '\n最近日志：\n' + tail.join('\n');
      throw new Error(
        'qtaskdo 启动超时；请检查 qtaskdoDir、Node 版本和 .env。' + hint,
      );
    }
    restartAttempts = 0;
  }

  function dispose() {
    disposed = true;
    if (restartTimer !== null) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (child && startedByUs) {
      try { child.kill(); } catch {}
    }
    child = null;
    startedByUs = false;
  }

  return {
    ensure,
    dispose,
    logPath: log.path,
    logTail: (lines) => log.tail(lines),
    /** 让调用方（如宿主启动钩子）也能写一行日志，便于排障 */
    logLine: (line) => log.write(line),
    /** 供工具与面板展示：sidecar 是否由插件启动、重启了几次 */
    state() {
      return {
        running: child !== null,
        startedByUs,
        restartAttempts,
        logPath: log.path(),
      };
    },
  };
}

/**
 * 创建一个新会话，并把「请做这份作业」投给它。
 *
 * 为什么用 sessionController 而不是 agents.create：
 *   - 它走完整的 Host 路径（建会话 + 挂 preset + 装模型选择 + 绑工作区），
 *     不用插件自己 import `@deepseek-ai/dsh-llm`（那在本机会解析失败）；
 *   - 插件卸载不会连带销毁用户会话；
 *   - 会话出现在 Web GUI 的会话列表里，用户能看见 agent 的作答过程。
 *
 * 必须真的发一条 prompt：新建但空白的会话在列表里对用户是隐藏的
 * （blank 只有在 turn/start 之后才变 false）。
 */
function registerAgentRoute(ctx, cfg, sidecar) {
  /** 正在交给 agent 的作业 id，防止连点派两遍活 */
  const pending = new Set();
  return ctx.webServer.register({
    kind: 'prefix',
    path: AGENT_ROUTE,
    handler: async (req, res) => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };

      if (req.method !== 'POST') {
        send(405, { ok: false, error: { code: 'method-not-allowed', message: 'POST only' } });
        return;
      }

      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString('utf8');
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch {
          send(400, { ok: false, error: { code: 'invalid-json', message: 'body must be JSON' } });
          return;
        }

        const assignmentId = Number(body.assignmentId);
        if (!Number.isInteger(assignmentId) || assignmentId <= 0) {
          send(400, {
            ok: false,
            error: { code: 'invalid-assignment-id', message: 'assignmentId 必须是正整数' },
          });
          return;
        }

        // sessionController 是可选的 Host 能力：没有它时明确报错，
        // 而不是让用户点了按钮什么都没发生。
        const sessionController = ctx.get('sessionController');
        if (sessionController === undefined || sessionController === null) {
          send(503, {
            ok: false,
            error: {
              code: 'agent-unavailable',
              message: '当前 DSH 没有会话服务，无法唤醒 agent；请用「取题作答」手动完成。',
            },
          });
          return;
        }

        // 同一份作业连点两次不应该派两遍活：第一次还没送完 prompt 时直接拒绝。
        if (pending.has(assignmentId)) {
          send(409, {
            ok: false,
            error: { code: 'agent-busy', message: '这份作业正在交给 agent，请稍候。' },
          });
          return;
        }
        pending.add(assignmentId);

        try {
          // 先把作业题目取回来塞进 prompt：agent 一睁眼就有题目，不必自己再查一次。
          await sidecar.ensure();
          let questionsBlock = '';
          try {
            const questions = await requestJson(
              cfg,
              '/api/assignments/' + String(assignmentId) + '/questions',
            );
            const list = Array.isArray(questions.questions) ? questions.questions : [];
            questionsBlock = list
              .map((q) => {
                const options = (q.options || [])
                  .map((o) => String(o.label) + '. ' + String(o.text))
                  .join('\n   ');
                return (
                  String(q.index) +
                  '. [' +
                  String(q.typeLabel || q.type) +
                  '] ' +
                  String(q.stem) +
                  (options === '' ? '' : '\n   ' + options)
                );
              })
              .join('\n');
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            send(502, {
              ok: false,
              error: { code: 'questions-unavailable', message: '取题失败：' + message },
            });
            return;
          }

          const prompt = [
            '请完成这份学习通作业（qtaskdo 作业 ID：' + String(assignmentId) + '）。',
            '',
            '题目已经取好在下面，不必再调 qtaskdo_get_questions 查一遍：',
            '',
            questionsBlock === '' ? '（题目为空，请先用 qtaskdo_get_questions 读取。）' : questionsBlock,
            '',
            '要求：',
            '1. 直接逐题作答。题型格式：单选写字母（A），多选写字母逗号分隔（A,C），判断写 对/错，',
            '   简答/填空写答案正文。',
            '2. 答完调用 `qtaskdo_save_draft` 保存为学习通草稿，answers 数组每项形如',
            '   { questionId: <题目的 externalId>, index: <题号>, answer: "<答案>" }。',
            '3. 如果这是实验作业、需要真的操作电脑（跑脚本、处理文件、做图），就去做——',
            '   产物放在当前工作目录下，再在答案里写清楚你做了什么、结果在哪。',
            '   不需要操作电脑的作业，直接答题即可。',
            '4. 不要尝试正式提交——正式提交只能由用户在作业面板里二次确认。',
            '5. 完成后简短说明每题答案要点，以及（如适用）产出的文件路径。',
          ].join('\n');

          // 会话要落到 qtaskdo 这个工作区分组下，否则会掉进 Ungrouped。
          // 传 workspaceId 时 Host 会自动 attachSession；拿不到才退回 cwd。
          const target = await resolveSessionTarget(ctx, cfg);
          // 默认不指定预设：作业可能要求操控电脑（实验作业），限制工具会直接废掉那类作业。
          // 只有用户显式配了 agentPreset 才用。
          if (cfg.agentPreset) target.agentPreset = cfg.agentPreset;
          const created = await withTimeout(
            sessionController.create(target),
            cfg.requestTimeoutMs,
            '创建会话超时',
          );

          try {
            await withTimeout(
              sessionController.prompt(
                {
                  requestId: 'qtaskdo-' + String(assignmentId) + '-' + String(Date.now()),
                  sessionId: created.sessionId,
                  mode: 'queue',
                  content: [{ type: 'text', text: prompt }],
                },
                // prompt 的第二个参数是必需的 AbortSignal：不传会在内部
                // `signal.throwIfAborted()` 上炸成 "Cannot read properties of undefined"。
                AbortSignal.timeout(Math.max(1000, cfg.requestTimeoutMs)),
              ),
              cfg.requestTimeoutMs,
              '送入提示超时',
            );
          } catch (error) {
            // create 成功但 prompt 失败会留下一个 blank 会话：它在 GUI 里不可见，
            // 但日志已落盘。必须把 sessionId 报出来，用户才知道发生了什么。
            const message = error instanceof Error ? error.message : String(error);
            send(502, {
              ok: false,
              error: {
                code: 'agent-prompt-failed',
                message: '会话 ' + String(created.sessionId) + ' 已创建，但送入提示失败：' + message,
                sessionId: created.sessionId,
              },
            });
            return;
          }

          send(200, { ok: true, sessionId: created.sessionId });
        } finally {
          pending.delete(assignmentId);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        send(500, { ok: false, error: { code: 'agent-wake-failed', message } });
      }
    },
  });
}

/**
 * 新会话该挂到哪。
 *
 * 优先按工作区路径解析出 workspaceId——这样会话会落进 GUI 里
 * `D:\project\qtaskdo` 那一组；解析不到就退回 cwd（会话仍可见，但在 Ungrouped）。
 */
/**
 * 作业会话的工作目录。
 *
 * **不能用 qtaskdoDir，也不能用插件的源码目录。** 两者都在开发者的项目仓库里，
 * 有 `AGENTS.md`（写着「Private project repository」）和一整套开发 skill。
 * agent 一进去就会被注入这些，然后把自己当成仓库维护者：翻源码、写临时脚本、
 * 跑 codegraph，而不是去做作业。这不是 prompt 能压住的——那是它启动时看到的身份。
 *
 * 所以放在**插件安装后的目录**里（`import.meta.url` 的真实路径），
 * 也就是 profile 的 `node_modules/qtaskdo-dsh-plugin/homework/`：
 *
 *   - 别人装完插件，那个目录天然没有 `.git`、没有 `AGENTS.md`、没有开发 skill；
 *   - 不受开发者仓库布局影响，也不污染源码树；
 *   - 位置可推导，换电脑不用改配置。
 *
 * **只换目录还不够。** DSH 判断项目根是「从 cwd 向上找 `.git`」，再把根到 cwd
 * 整条链上的 `AGENTS.md` 都读进上下文。插件装在 profile 下，向上可能碰到别的
 * `.git`。所以还要在作业目录里放一个 `.git` 标记把项目根钉住——见 ensureHomeworkDir。
 */
function homeworkDirOf(cfg) {
  if (cfg.homeworkDir) return cfg.homeworkDir;
  return join(pluginDirOf(), 'homework');
}

/** 插件安装后的真实目录（`dsh plugin add` 装的是符号链接，这里会解析到真实路径）。 */
function pluginDirOf() {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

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
async function resolveSessionTarget(candidates, cfg) {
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

/** Host 的 create/prompt 没有内置超时；不给上限就会一直挂着。 */
function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(label)), Math.max(1000, ms));
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function tool(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: parameters,
      required: Object.entries(parameters).filter(([, v]) => v && v.required === true).map(([k]) => k),
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    timeoutMs: 180000,
    execute,
  };
}

/**
 * UI 代理白名单。
 *
 * 分级：
 *   - 只读：status / assignments 列表与详情 / questions / settings / sync 结果
 *   - 写：draft、批量、settings、sync（打学习通）
 *   - 高风险：正式提交，必须带 x-qtaskdo-ui 标记
 *
 * 跨站表单发不出自定义头，所以这个标记等价于「请求确实来自本应用的界面」。
 */
export function isAllowedProxyRequest(method, path, headers = {}) {
  const fromUi = String(headers['x-qtaskdo-ui'] || '') === '1';

  if (method === 'GET') {
    return path === '/status'
      || path === '/assignments'
      || path === '/settings'
      || /^\/assignments\/\d+$/.test(path)
      || /^\/assignments\/\d+\/questions$/.test(path);
  }
  if (method === 'POST') {
    if (/^\/assignments\/\d+\/draft$/.test(path)) return true;
    // 同步与批量改本地状态：属于界面操作，但仍要求界面标记，
    // 避免任意网页通过表单触发学习通请求。
    if (path === '/sync') return fromUi;
    if (path === '/assignments/batch') return fromUi;
    // 正式提交只允许来自 DSH 的交互界面；agent 工具没有提交入口。
    if (/^\/assignments\/\d+\/submit$/.test(path)) return fromUi;
  }
  if (method === 'PATCH') {
    return /^\/assignments\/\d+$/.test(path) && fromUi;
  }
  if (method === 'DELETE') {
    return /^\/assignments\/\d+$/.test(path) && fromUi;
  }
  if (method === 'PUT') {
    return path === '/settings' && fromUi;
  }
  return false;
}

function registerProxy(ctx, cfg, sidecar) {
  return ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://dsh.internal');
        let rest = url.pathname.slice(ROUTE_PREFIX.length);
        if (!rest) rest = '/';
        if (!rest.startsWith('/')) rest = '/' + rest;
        if (!isAllowedProxyRequest(req.method || 'GET', rest, req.headers || {})) {
          res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: { code: 'qtaskdo-proxy-forbidden', message: 'this route is not exposed to the UI, or the UI confirmation header is missing' } }));
          return;
        }
        // 面板是独立入口，不能只依赖 agent 工具触发 autoStart：先确保 sidecar 在线。
        await sidecar.ensure();
        const target = new URL(cfg.baseUrl + '/api' + rest);
        target.search = url.search;
        const init = {
          method: req.method || 'GET',
          headers: headersFor(cfg),
        };
        const accept = req.headers && req.headers.accept;
        if (accept) init.headers.accept = String(accept);
        const contentType = req.headers && req.headers['content-type'];
        if (contentType) init.headers['content-type'] = String(contentType);
        if (req.method && req.method !== 'GET' && req.method !== 'HEAD') {
          const chunks = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          init.body = Buffer.concat(chunks);
        }
        const upstream = await fetchWithTimeout(target, init, cfg.requestTimeoutMs);
        const buffer = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(buffer);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: { code: 'qtaskdo-proxy-error', message } }));
      }
    },
  });
}

export function apply(ctx, config) {
  const cfg = configOf(ctx, config);
  const sidecar = makeSidecar(cfg);

  ctx.effect(() => registerProxy(ctx, cfg, sidecar), 'qtaskdo: same-origin API proxy');
  ctx.effect(() => registerAgentRoute(ctx, cfg, sidecar), 'qtaskdo: wake agent to answer');
  ctx.effect(() => () => sidecar.dispose(), 'qtaskdo: sidecar lifecycle');

  // 随 DSH 启动就把服务拉起来，不等用户点面板或调工具。
  // 不这么做的话，「装上就能用」是假的：用户打开面板前 8787 是空的，
  // 面板首屏会先闪一次错误。
  // 用 ensure() 而不是 await：插件加载不能被网络/子进程拖住。
  ctx.effect(() => {
    if (!cfg.autoStart) return () => {};
    void sidecar.ensure().catch((error) => {
      // 启动失败不能让插件加载失败；面板会显示状态和日志。
      const message = error instanceof Error ? error.message : String(error);
      sidecar.logLine(`随宿主启动 sidecar 失败：${message}`);
    });
    return () => {};
  }, 'qtaskdo: start sidecar with the host');

  // 装完就把作业目录注册成工作区，用户不用先点「交给 agent 作答」才看得到分组。
  // 注册失败只记日志：工作区是便利性，不该拦住插件加载。
  const logWorkspaceFailure = (error) => {
    const message = error instanceof Error ? error.message : String(error);
    sidecar.logLine(`注册作业工作区失败：${message}`);
  };
  if (typeof ctx.inject === 'function') {
    // apply() 执行时 workspaceRegistry 未必已经就绪（它是带 init 的 Service），
    // 直接取可能拿到 undefined，于是「装完就有分组」变成永远不成立。
    // ctx.inject 会等服务可用后再跑回调，服务换了还会重跑。
    //
    // 回调参数优先，外层 ctx 兜底：DSH 自己的插件两种写法都有
    // （liveshare 用 `scope.remoteAccess` 属性访问，也用外层 `ctx.get(...)`）。
    // 两个都传进去，workspaceRegistryOf 按顺序试，任一可用即可。
    ctx.inject(['workspaceRegistry'], (scope) => {
      void resolveSessionTarget([scope, ctx], cfg).catch(logWorkspaceFailure);
    });
  } else {
    void resolveSessionTarget(ctx, cfg).catch(logWorkspaceFailure);
  }

  const wrap = (label, fn) => async (args, exec) => {
    await sidecar.ensure();
    try {
      return await fn(args || {}, exec);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(label + ': ' + message);
    }
  };

  const tools = [
    tool('qtaskdo_status', '查看 qtaskdo 是否在线，以及当前运行状态（学习通登录状态、账号来源、最近错误等）。', {}, wrap('qtaskdo_status', async () => {
      const status = await requestJson(cfg, '/api/status');
      return JSON.stringify({ ...status, sidecar: sidecar.state() }, null, 2);
    })),
    tool('qtaskdo_list_assignments', '列出 qtaskdo 中的学习通作业。默认只列未完成（pending）的作业；不会修改任何数据。', {
      status: { type: 'string', enum: ['pending', 'done', 'dismissed', 'all'], description: '作业状态，默认 pending' },
      keyword: { type: 'string', description: '按标题/课程关键字过滤，可选' },
      limit: { type: 'number', description: '最多返回条数，默认 50，最大 200' },
    }, wrap('qtaskdo_list_assignments', async (args) => {
      const params = new URLSearchParams();
      const status = args.status === 'ignored' ? 'dismissed' : (args.status || 'pending');
      params.set('status', status);
      if (args.keyword) params.set('keyword', String(args.keyword));
      params.set('limit', String(Math.max(1, Math.min(200, Number(args.limit) || 50))));
      return JSON.stringify(await requestJson(cfg, '/api/assignments?' + params.toString()), null, 2);
    })),
    tool('qtaskdo_get_questions', '只读取一份作业的题目（题干、题型、选项、图片 URL），不调用任何模型、不写学习通。答案由 DSH agent 自己生成。', {
      assignmentId: { type: 'number', required: true, description: 'qtaskdo 作业 ID（列表里的 id 字段）' },
    }, wrap('qtaskdo_get_questions', async (args) => {
      const id = Number(args.assignmentId);
      if (!Number.isInteger(id) || id <= 0) throw new Error('assignmentId 必须是正整数');
      return JSON.stringify(await requestJson(cfg, '/api/assignments/' + id + '/questions'), null, 2);
    })),
    tool('qtaskdo_sync', '立即触发一轮学习通同步（不等轮询周期），返回新增/更新/跳过/忽略的条数。', {}, wrap('qtaskdo_sync', async () => {
      return JSON.stringify(await requestJson(cfg, '/api/sync', { method: 'POST', body: {} }), null, 2);
    })),
    tool('qtaskdo_save_draft', '把答案保存为学习通草稿（tempSave=true），不会正式提交。answers 按题目填写：questionId、index、answer；answer 的格式遵循 qtaskdo answer-format。', {
      assignmentId: { type: 'number', required: true, description: 'qtaskdo 作业 ID' },
      answers: {
        type: 'array',
        required: true,
        description: '答案数组：[{questionId, index, answer}]',
        items: {
          type: 'object',
          properties: {
            questionId: { type: 'string', description: '题目 externalId' },
            index: { type: 'number', description: '题目序号（从 1 开始）' },
            answer: { type: 'string', description: '答案文本' },
          },
          required: ['index', 'answer'],
          additionalProperties: true,
        },
      },
    }, wrap('qtaskdo_save_draft', async (args) => {
      const id = Number(args.assignmentId);
      if (!Number.isInteger(id) || id <= 0) throw new Error('assignmentId 必须是正整数');
      if (!Array.isArray(args.answers) || args.answers.length === 0) throw new Error('answers 不能为空');
      return JSON.stringify(await requestJson(cfg, '/api/assignments/' + id + '/draft', {
        method: 'POST',
        body: { confirm: true, answers: args.answers },
      }), null, 2);
    })),
  ];

  for (const definition of tools) ctx.tools.register(definition);
}
