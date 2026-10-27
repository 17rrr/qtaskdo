import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OUR_CLIENT_NAME,
  describeStage,
  detectNapCat,
  ensureOurClient,
  findOurClient,
  listAccounts,
  locateConfigDir,
  readOneBotConfig,
} from './setup.ts';

const TARGET = 'ws://127.0.0.1:16700';
const TOKEN = 'shared-token';

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-napcat-'));
  try {
    run(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上文件句柄可能稍后才释放
    }
  }
}

/** 造一个假的 NapCat 安装目录 */
function fakeInstall(root: string): { installDir: string; configDir: string } {
  const installDir = join(root, 'NapCat.Shell');
  const configDir = join(installDir, 'config');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(installDir, 'launcher.bat'), '@echo off\n');
  return { installDir, configDir };
}

// ── 检测 ───────────────────────────────────────────────────

test('用户指定的路径优先于自动探测', () => {
  withTempDir((root) => {
    const { installDir } = fakeInstall(root);
    const paths = detectNapCat({ userProvided: installDir, home: join(root, 'nobody') });
    assert.equal(paths.installDir, installDir);
    assert.equal(paths.configDir, join(installDir, 'config'));
  });
});

test('用户指定了不存在的路径时返回 null，不去猜别的', () => {
  withTempDir((root) => {
    fakeInstall(root);
    const paths = detectNapCat({ userProvided: join(root, 'no-such-dir'), home: root });
    assert.equal(paths.installDir, null, '明确指定了错误路径时不该静默改用其它目录');
  });
});

test('自动探测能找到 home 下的 NapCat.Shell', () => {
  withTempDir((root) => {
    const { installDir } = fakeInstall(root);
    const paths = detectNapCat({ home: root });
    assert.equal(paths.installDir, installDir);
  });
});

test('没有任何安装时返回 null 而不是抛错', () => {
  withTempDir((root) => {
    const paths = detectNapCat({ home: join(root, 'empty') });
    assert.equal(paths.installDir, null);
    assert.equal(paths.configDir, null);
  });
});

test('config 目录可以位于嵌套路径（Linux 安装脚本布局）', () => {
  withTempDir((root) => {
    const installDir = join(root, 'napcat');
    const nested = join(installDir, 'resources', 'app', 'app_launcher', 'napcat', 'config');
    mkdirSync(nested, { recursive: true });
    assert.equal(locateConfigDir(installDir), nested);
  });
});

// ── 账号发现 ───────────────────────────────────────────────

test('只识别 onebot11_<QQ>.json，忽略其它文件', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    writeFileSync(join(configDir, 'onebot11_123456.json'), '{}');
    writeFileSync(join(configDir, 'onebot11_789101.json'), '{}');
    writeFileSync(join(configDir, 'onebot11.json'), '{}');
    writeFileSync(join(configDir, 'napcat_123456.json'), '{}');
    writeFileSync(join(configDir, 'webui.json'), '{}');

    const accounts = listAccounts(configDir);
    assert.deepEqual(
      accounts.map((a) => a.qq).sort(),
      ['123456', '789101'],
    );
  });
});

test('config 目录不存在时返回空数组', () => {
  assert.deepEqual(listAccounts(null), []);
  assert.deepEqual(listAccounts('/no/such/dir'), []);
});

// ── 配置写入 ───────────────────────────────────────────────

test('写入配置会加上指向本程序的 WS 客户端', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    writeFileSync(configPath, '{}');

    const result = ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    assert.equal(result.changed, true);

    const written = readOneBotConfig(configPath);
    assert.ok(written);
    const client = findOurClient(written, TARGET);
    assert.ok(client, '应能找回来我们写的客户端');
    assert.equal(client.name, OUR_CLIENT_NAME);
    assert.equal(client.url, TARGET);
    assert.equal(client.token, TOKEN);
    assert.equal(client.enable, true, '必须默认启用，否则用户还得去 NapCat 里勾一次');
  });
});

test('写入时保留用户原有配置与其它客户端', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    const original = {
      network: {
        httpServers: [{ name: 'userHttp', enable: true, port: 3000 }],
        websocketClients: [{ name: 'userClient', enable: true, url: 'ws://example.com:9999' }],
      },
      musicSignUrl: 'keep-me',
      parseMultMsg: true,
    };
    writeFileSync(configPath, JSON.stringify(original));

    ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    const after = readOneBotConfig(configPath);
    assert.ok(after);

    // 用户的东西一个都不能丢
    assert.equal(after.musicSignUrl, 'keep-me');
    assert.equal(after.parseMultMsg, true);
    assert.equal(after.network?.httpServers?.length, 1);
    const clients = after.network?.websocketClients ?? [];
    assert.equal(clients.length, 2, '原有客户端 + 我们新增的一条');
    assert.ok(clients.some((c) => c.name === 'userClient'));
    assert.ok(clients.some((c) => c.name === OUR_CLIENT_NAME));
  });
});

test('重复写入不重复添加，且第二次不重写文件', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    writeFileSync(configPath, '{}');

    ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    const first = readFileSync(configPath, 'utf8');

    const second = ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    assert.equal(second.changed, false, '配置已一致时不该重写');
    assert.equal(readFileSync(configPath, 'utf8'), first);

    const clients = readOneBotConfig(configPath)?.network?.websocketClients ?? [];
    assert.equal(clients.length, 1, '不应重复添加');
  });
});

test('token 变了会更新，而不是新增一条', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    writeFileSync(configPath, '{}');

    ensureOurClient(configPath, { targetUrl: TARGET, token: 'old-token' });
    ensureOurClient(configPath, { targetUrl: TARGET, token: 'new-token' });

    const clients = readOneBotConfig(configPath)?.network?.websocketClients ?? [];
    assert.equal(clients.length, 1);
    assert.equal(clients[0]?.token, 'new-token');
  });
});

test('写入前会备份原文件', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    const before = JSON.stringify({ network: { httpServers: [] } });
    writeFileSync(configPath, before);

    const result = ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    assert.ok(result.backupPath);
    assert.ok(existsSync(result.backupPath));
    assert.equal(readFileSync(result.backupPath, 'utf8'), before, '备份应是写入前的内容');
  });
});

test('用户手工改过客户端名字，按 url 仍能识别为已配置', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        network: { websocketClients: [{ name: '我改的名字', enable: true, url: TARGET }] },
      }),
    );

    ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    const clients = readOneBotConfig(configPath)?.network?.websocketClients ?? [];
    assert.equal(clients.length, 1, '不应因为改过名就再加一条');
  });
});

test('配置是非法 JSON 时不会崩溃，也不会毁掉原文件', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    writeFileSync(configPath, '{ this is not json');

    assert.equal(readOneBotConfig(configPath), null, '解析失败应返回 null');

    // 写入会把它当成空配置重写，但原内容已备份
    const result = ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    assert.equal(result.changed, true);
    assert.ok(result.backupPath && existsSync(result.backupPath));
    assert.equal(readFileSync(result.backupPath, 'utf8'), '{ this is not json');
  });
});

// ── 阶段判定 ───────────────────────────────────────────────

test('未安装时提示去下载，并说明不装也能用', () => {
  const result = describeStage({
    paths: { installDir: null, configDir: null },
    accounts: [],
    connected: false,
    targetUrl: TARGET,
  });
  assert.equal(result.stage, 'not_installed');
  assert.match(result.hint, /NapCat/);
  assert.match(result.hint, /手动录待办/, '应告诉用户这不是必装项');
});

test('已安装但没账号时提示先登录', () => {
  const result = describeStage({
    paths: { installDir: '/napcat', configDir: '/napcat/config' },
    accounts: [],
    connected: false,
    targetUrl: TARGET,
  });
  assert.equal(result.stage, 'no_account');
  assert.match(result.hint, /登录/);
});

test('有账号但未配置时提示写入配置', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    writeFileSync(configPath, '{}');

    const result = describeStage({
      paths: { installDir: root, configDir },
      accounts: [{ qq: '123456', configPath }],
      connected: false,
      targetUrl: TARGET,
    });
    assert.equal(result.stage, 'not_configured');
    assert.match(result.hint, new RegExp(TARGET.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

test('已配置但未连接时提示检查 NapCat 是否在运行', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });

    const result = describeStage({
      paths: { installDir: root, configDir },
      accounts: [{ qq: '123456', configPath }],
      connected: false,
      targetUrl: TARGET,
    });
    assert.equal(result.stage, 'configured_offline');
    assert.match(result.hint, /运行|启用/);
  });
});

test('配置齐全且已连接时为 connected', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });

    const result = describeStage({
      paths: { installDir: root, configDir },
      accounts: [{ qq: '123456', configPath }],
      connected: true,
      targetUrl: TARGET,
    });
    assert.equal(result.stage, 'connected');
  });
});

test('多账号时任一账号配好即视为已配置', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const a = join(configDir, 'onebot11_111.json');
    const b = join(configDir, 'onebot11_222.json');
    writeFileSync(a, '{}');
    ensureOurClient(b, { targetUrl: TARGET, token: TOKEN });

    const result = describeStage({
      paths: { installDir: root, configDir },
      accounts: [
        { qq: '111', configPath: a },
        { qq: '222', configPath: b },
      ],
      connected: false,
      targetUrl: TARGET,
    });
    assert.equal(result.stage, 'configured_offline');
  });
});
