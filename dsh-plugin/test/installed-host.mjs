import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function npm(command, cwd) {
  // npm test 会导出父包的 prefix、allow_scripts 等；不能让它们改变独立夹具
  // 的安装目录或授权策略。下面的 pack/install 始终 offline 且禁止生命周期脚本。
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)));
  const options = { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 30_000, windowsHide: true };
  // npm test 给出当前 CLI；直接 node --test 时才回退到 PATH。命令只有下面两种固定值。
  if (process.env.npm_execpath) {
    execFileSync(process.execPath, [process.env.npm_execpath, ...command], options);
  } else if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/c', 'npm.cmd', ...command], options);
  } else {
    execFileSync('npm', command, options);
  }
}

/**
 * 从临时 tarball 导入 Host。不能直接把开发仓库当已安装插件：
 * 否则“没有 runtime”的测试会兜底执行真正的 src/main.ts、加载仓库的 .env。
 */
export async function installTestHost(fakeMain) {
  const source = fileURLToPath(new URL('../', import.meta.url));
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const root = await mkdtemp(join(tmpdir(), 'qtaskdo-host-install-'));
  const producer = join(root, 'producer');
  const consumer = join(root, 'consumer');
  const packageDir = join(consumer, 'node_modules', manifest.name);
  const env = {
    DSH_HOME: join(root, 'dsh-home'),
    DSH_PROFILE_DIR: join(root, 'profile'),
    DSH_INSTALL_DIR: join(root, 'install'),
    QTASKDO_NODE: process.execPath,
  };
  const previous = new Map();
  async function dispose() {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  try {
    await mkdir(producer);
    await mkdir(consumer);
    await writeFile(join(producer, 'package.json'), JSON.stringify(manifest));
    // 拷贝发布内容而非整个工作区，之后让真正的 npm pack 应用 files 规则。
    for (const name of ['index.js', 'host', 'client.js', 'locale', 'icon.svg', 'cordis.patch.yml', 'README.md']) {
      await cp(join(source, name), join(producer, name), { recursive: true });
    }
    const fakeRuntime = join(producer, 'runtime', 'src');
    await mkdir(fakeRuntime, { recursive: true });
    await writeFile(join(fakeRuntime, 'main.js'), fakeMain);
    npm(['pack', '--ignore-scripts', '--offline', '--silent'], producer);
    const [archive] = (await readdir(producer)).filter((name) => name.endsWith('.tgz'));
    if (!archive) throw new Error('npm pack 未生成测试用 tarball');
    await writeFile(join(consumer, 'package.json'), JSON.stringify({
      name: 'host-fixture', private: true, dependencies: { [manifest.name]: 'file:../producer/' + archive },
    }));
    npm(['install', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'], consumer);

    // Schemastery 是真实的可选 peer；只链接这一项到夹具 profile，不接触用户的 DSH。
    const scope = join(env.DSH_PROFILE_DIR, 'node_modules', '@deepseek-ai');
    await mkdir(scope, { recursive: true });
    await symlink(fileURLToPath(new URL('../../node_modules/@deepseek-ai/schemastery', import.meta.url)), join(scope, 'schemastery'), 'junction');
    // 此文件独占测试 worker；不把用户启动环境中的服务口令带进假进程。
    delete process.env.QTASKDO_HTTP_PASSWORD;
    delete process.env.HTTP_PASSWORD;
    for (const [key, value] of Object.entries(env)) {
      previous.set(key, process.env[key]);
      process.env[key] = value;
    }
    const host = await import(pathToFileURL(join(packageDir, 'index.js')).href);
    const paths = await import(pathToFileURL(join(packageDir, 'host', 'paths.js')).href);
    return { root, packageDir, host, paths, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
