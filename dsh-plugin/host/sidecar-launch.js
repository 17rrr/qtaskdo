import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { dataDirOf, embeddedRuntime } from './paths.js';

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

export function spawnSidecar(cfg, log, password) {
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
        // 仅对子进程设置；独立运行的服务仍由其部署自身配置。
        ...(password ? { HTTP_PASSWORD: password } : {}),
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
