import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OUR_CLIENT_NAME,
  discoverShellDirs,
  describeStage,
  detectNapCat,
  ensureOurClient,
  findOurClient,
  parseConfigText,
  listAccounts,
  locateConfigDir,
  readOneBotConfig,
  readWebuiInfo,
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
    // 注入 parentDirs：测试不能受宿主机真实的 /opt、C:\ 影响
    const paths = detectNapCat({ home: root, parentDirs: [root] });
    assert.equal(paths.installDir, installDir);
  });
});

test('没有任何安装时返回 null 而不是抛错', () => {
  withTempDir((root) => {
    const paths = detectNapCat({ home: join(root, 'empty'), parentDirs: [join(root, 'empty')] });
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
    const client = findOurClient(written, TARGET, TOKEN);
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

test('配置是非法 JSON 时拒绝写入，不毁掉原文件', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    const original = '{ this is not json';
    writeFileSync(configPath, original);

    assert.equal(readOneBotConfig(configPath), null, '解析失败应返回 null');

    // 关键：读不懂就**不能**写。
    // 早期实现把它当成空配置重写，实测把用户的 httpServers / musicSignUrl
    // 整个抹掉，只留下我们写的客户端 —— 那是静默的数据丢失。
    assert.throws(
      () => ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN }),
      /无法解析/,
      '解析失败时应当报错而不是覆盖',
    );
    assert.equal(readFileSync(configPath, 'utf8'), original, '原文件必须一字未改');
  });
});

test('配置带 json5 注释时仍能安全写入，并保留用户原有字段', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    // NapCat 官方配置模板就带注释，用户的配置常常如此
    writeFileSync(
      configPath,
      [
        '{',
        '  // 我的 HTTP 服务',
        '  "network": {',
        '    "httpServers": [{ "name": "myHttp", "port": 3000 }],',
        '    "websocketClients": []',
        '  },',
        '  "musicSignUrl": "https://example.com/music"',
        '}',
      ].join('\n'),
    );

    assert.notEqual(readOneBotConfig(configPath), null, '带注释的配置应该能读懂');

    const result = ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    assert.equal(result.changed, true);

    const after = readOneBotConfig(configPath);
    assert.notEqual(after, null);
    // 用户的字段必须还在
    assert.equal(after?.musicSignUrl, 'https://example.com/music');
    const httpServers = after?.network?.httpServers as { name?: string }[] | undefined;
    assert.equal(httpServers?.[0]?.name, 'myHttp');
    // 我们的客户端也写进去了
    assert.equal(after?.network?.websocketClients?.length, 1);
  });
});

test('配置带 UTF-8 BOM 时也能安全写入', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    // 记事本、PowerShell 的 Out-File 都会写 BOM
    writeFileSync(configPath, '\uFEFF{ "musicSignUrl": "keep-me", "network": {} }');

    assert.notEqual(readOneBotConfig(configPath), null, 'BOM 不应导致解析失败');
    const result = ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    assert.equal(result.changed, true);
    assert.equal(readOneBotConfig(configPath)?.musicSignUrl, 'keep-me');
  });
});

test('备份只写一次，不被后续写入覆盖', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    const original = '{ "musicSignUrl": "original" }';
    writeFileSync(configPath, original);

    const first = ensureOurClient(configPath, { targetUrl: TARGET, token: TOKEN });
    assert.equal(first.changed, true);
    assert.ok(first.backupPath);
    assert.equal(readFileSync(first.backupPath, 'utf8'), original, '备份应是用户原始内容');

    // 第二次写入：改 token，触发再次写文件
    const second = ensureOurClient(configPath, { targetUrl: TARGET, token: 'other-token' });
    assert.equal(second.changed, true);
    assert.equal(
      readFileSync(first.backupPath, 'utf8'),
      original,
      '备份不应被「我们改过的版本」覆盖 —— 否则用户按提示恢复会拿到坏副本',
    );
  });
});

// ── 阶段判定 ───────────────────────────────────────────────

test('未安装时提示去下载，并说明不装也能用', () => {
  const result = describeStage({
    paths: { installDir: null, configDir: null },
    accounts: [],
    connected: false,
    targetUrl: TARGET,
    expectedToken: TOKEN,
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
    expectedToken: TOKEN,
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
      expectedToken: TOKEN,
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
      expectedToken: TOKEN,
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
      expectedToken: TOKEN,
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
      expectedToken: TOKEN,
    });
    assert.equal(result.stage, 'configured_offline');
  });
});

test('用户自己的客户端指向同一地址但 token 不同，不算已配置', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    // 用户手工建了一个客户端，url 恰好跟我们要用的一样，但 token 是别人的
    writeFileSync(
      configPath,
      JSON.stringify({
        network: {
          websocketClients: [
            { name: 'my-own-tool', enable: true, url: TARGET, token: 'someone-elses-token' },
          ],
        },
      }),
    );

    const paths = { installDir: root, configDir };
    const result = describeStage({
      paths,
      accounts: [{ qq: '123456', configPath }],
      connected: false,
      targetUrl: TARGET,
      expectedToken: TOKEN,
    });

    // 若判成已配置，面板会隐藏「写入配置」按钮，
    // 但 NapCat 用错 token 连不上我们 —— 用户被卡在死路上，没有任何按钮可点。
    assert.equal(result.stage, 'not_configured', 'token 不对就不算已配置，必须让用户能点「写入配置」');
  });
});

test('token 正确才算已配置', () => {
  withTempDir((root) => {
    const { configDir } = fakeInstall(root);
    const configPath = join(configDir, 'onebot11_123456.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        network: {
          websocketClients: [{ name: 'whatever', enable: true, url: TARGET, token: TOKEN }],
        },
      }),
    );

    const result = describeStage({
      paths: { installDir: root, configDir },
      accounts: [{ qq: '123456', configPath }],
      connected: false,
      targetUrl: TARGET,
      expectedToken: TOKEN,
    });
    assert.equal(result.stage, 'configured_offline');
  });
});

// ── JSON5 兼容（NapCat 的配置实际是 JSON5）─────────────────
//
// NapCat 官方配置模板自带注释，用户也常用单引号、尾逗号、无引号键。
// 解析失败会触发「拒绝写入」保护 —— 数据安全，但这类用户永远无法用面板写配置。
// 所以这些写法都要能读。

test('能解析 JSON5 的各种写法', () => {
  const cases: Array<[string, string, unknown]> = [
    ['行注释', '{\n  // 注释\n  "a": 1\n}', { a: 1 }],
    ['块注释', '{ /* 注释 */ "a": 1 }', { a: 1 }],
    ['单引号字符串', "{ 'musicSignUrl': 'https://a//b' }", { musicSignUrl: 'https://a//b' }],
    ['尾随逗号', '{ "a": 1, "b": [1,2,], }', { a: 1, b: [1, 2] }],
    ['无引号键', '{ network: { websocketClients: [] } }', { network: { websocketClients: [] } }],
    ['单引号内转义', "{ 'a': 'it\\'s fine' }", { a: "it's fine" }],
    ['双引号转义', '{"a": "he said \\"hi\\" // not comment"}', { a: 'he said "hi" // not comment' }],
  ];

  for (const [name, input, expected] of cases) {
    assert.deepEqual(parseConfigText(input), expected, `${name} 应能解析`);
  }
});

test('单引号字符串里的 // 不被当成注释', () => {
  // 这是个真 bug：stripJsonComments 原来只认双引号，
  // 于是 { 'url': 'https://x' } 会被截成 { 'url': 'https:
  const parsed = parseConfigText("{ 'u': 'https://a//b' }") as { u?: string };
  assert.equal(parsed.u, 'https://a//b');
});

test('真正的坏配置仍然解析失败（不掩盖错误）', () => {
  assert.throws(() => parseConfigText('{ this is not json'), '坏配置不该被静默接受');
});

test('webui.json：0.0.0.0 归一成回环地址，token 进查询串', () => {
  withTempDir((root) => {
    writeFileSync(
      join(root, 'webui.json'),
      JSON.stringify({ host: '0.0.0.0', port: 6099, token: 'abc 123' }),
    );
    // token 里的空格必须编码，否则面板拼出的链接打不开
    const expected = `http://127.0.0.1:6099/webui?token=${encodeURIComponent('abc 123')}`;
    assert.deepEqual(readWebuiInfo(root), { url: expected, enabled: true });
  });
});

test('webui.json：:: 也归一成回环地址', () => {
  withTempDir((root) => {
    writeFileSync(join(root, 'webui.json'), JSON.stringify({ host: '::', port: 6099, token: 't' }));
    assert.equal(readWebuiInfo(root)?.url, 'http://127.0.0.1:6099/webui?token=t');
  });
});

test('webui.json：用户明确绑定的非回环地址原样保留', () => {
  withTempDir((root) => {
    writeFileSync(
      join(root, 'webui.json'),
      JSON.stringify({ host: '192.168.1.5', port: 6099, token: '' }),
    );
    assert.equal(readWebuiInfo(root)?.url, 'http://192.168.1.5:6099/webui');
  });
});

test('webui.json：port 为 0 表示官方禁用，返回空 url', () => {
  withTempDir((root) => {
    writeFileSync(join(root, 'webui.json'), JSON.stringify({ host: '0.0.0.0', port: 0, token: 't' }));
    assert.deepEqual(readWebuiInfo(root), { url: '', enabled: false });
  });
});

test('webui.json：注释与 BOM 都能读（JSON5 容忍）', () => {
  withTempDir((root) => {
    writeFileSync(
      join(root, 'webui.json'),
      '\uFEFF{\n  // NapCat 的配置带注释\n  "host": "0.0.0.0",\n  "port": 6099,\n  "token": "t",\n}\n',
    );
    assert.equal(readWebuiInfo(root)?.url, 'http://127.0.0.1:6099/webui?token=t');
  });
});

test('webui.json：缺失 / 损坏 / configDir 为空时返回 null', () => {
  withTempDir((root) => {
    assert.equal(readWebuiInfo(root), null, '文件不存在');
    writeFileSync(join(root, 'webui.json'), '{ 这不是 json');
    assert.equal(readWebuiInfo(root), null, '解析失败');
    writeFileSync(join(root, 'webui.json'), JSON.stringify({ host: '0.0.0.0', port: 'abc' }));
    assert.equal(readWebuiInfo(root), null, 'port 非法');
    assert.equal(readWebuiInfo(null), null, 'configDir 为 null');
  });
});

test('webui.json：::1 保留 IPv6 形式，不能换成 127.0.0.1', () => {
  withTempDir((root) => {
    writeFileSync(join(root, 'webui.json'), JSON.stringify({ host: '::1', port: 6099, token: 't' }));
    // IPv6 的 ::1 与 IPv4 的 127.0.0.1 是两个不同的 socket：
    // NapCat 只监听 ::1 时，指向 127.0.0.1 的链接会 ECONNREFUSED。
    const url = readWebuiInfo(root)?.url ?? '';
    assert.equal(url, 'http://[::1]:6099/webui?token=t');
    assert.doesNotThrow(() => new URL(url), '拼出来的地址必须是合法 URL');
  });
});

test('webui.json：非回环的 IPv6 地址补上方括号', () => {
  withTempDir((root) => {
    writeFileSync(join(root, 'webui.json'), JSON.stringify({ host: 'fe80::1', port: 6099, token: 't' }));
    // 不补方括号的话 `http://fe80::1:6099/webui` 连 `new URL()` 都过不了，
    // 面板上的兑底按钮点了只会报错。
    const url = readWebuiInfo(root)?.url ?? '';
    assert.equal(url, 'http://[fe80::1]:6099/webui?token=t');
    assert.doesNotThrow(() => new URL(url), '拼出来的地址必须是合法 URL');
  });
});

test('webui.json：token 含孤立代理项时不抛错，当作没有 WebUI', () => {
  withTempDir((root) => {
    // 孤立代理项会让 encodeURIComponent 抛 URIError。这个函数承诺
    // 「任何失败都返回 null」，所以这里不能把异常泄漏给调用方。
    writeFileSync(join(root, 'webui.json'), '{"host":"0.0.0.0","port":6099,"token":"\\ud800x"}');
    let result: unknown;
    assert.doesNotThrow(() => {
      result = readWebuiInfo(root);
    });
    assert.equal(result, null);
  });
});

test('一键包的目录名带版本号也能被发现（NapCat.4.8.113.Shell）', () => {
  withTempDir((root) => {
    const installDir = join(root, 'NapCat.4.8.113.Shell');
    mkdirSync(join(installDir, 'config'), { recursive: true });
    writeFileSync(join(installDir, 'napcat.bat'), '@echo off\n');

    const paths = detectNapCat({ userProvided: null, home: root, parentDirs: [root] });
    assert.equal(paths.installDir, installDir);
    assert.equal(paths.configDir, join(installDir, 'config'));
  });
});

test('同一父目录装了多个版本时，版本号大的优先', () => {
  withTempDir((root) => {
    for (const name of ['NapCat.4.9.2.Shell', 'NapCat.4.10.0.Shell', 'NapCat.4.8.113.Shell']) {
      const dir = join(root, name);
      mkdirSync(join(dir, 'config'), { recursive: true });
      writeFileSync(join(dir, 'napcat.bat'), '@echo off\n');
    }

    const paths = detectNapCat({ userProvided: null, home: root, parentDirs: [root] });
    assert.equal(paths.installDir, join(root, 'NapCat.4.10.0.Shell'));
  });
});

test('父目录不存在或没有匹配目录时不抛错', () => {
  withTempDir((root) => {
    assert.doesNotThrow(() => discoverShellDirs([join(root, '不存在'), root]));
    assert.deepEqual(discoverShellDirs([join(root, '不存在')]), []);
  });
});

test('跨父目录时也取版本号最大的那个', () => {
  withTempDir((root) => {
    const stale = join(root, 'NapCat.4.8.113.Shell');
    mkdirSync(join(stale, 'config'), { recursive: true });
    writeFileSync(join(stale, 'napcat.bat'), '@echo off\n');

    const fresh = join(root, 'Desktop', 'NapCat.4.10.0.Shell');
    mkdirSync(join(fresh, 'config'), { recursive: true });
    writeFileSync(join(fresh, 'napcat.bat'), '@echo off\n');

    const paths = detectNapCat({
      userProvided: null,
      home: root,
      parentDirs: [root, join(root, 'Desktop')],
    });
    assert.equal(
      paths.installDir,
      fresh,
      '旧的解压副本留在 home 下，不能因此压过 Desktop 里的新版本',
    );
  });
});

test('无版本号的 NapCat.Shell 排在所有版本化目录之后', () => {
  withTempDir((root) => {
    const legacy = join(root, 'NapCat.Shell');
    mkdirSync(join(legacy, 'config'), { recursive: true });
    writeFileSync(join(legacy, 'launcher.bat'), '@echo off\n');

    const versioned = join(root, 'NapCat.4.10.0.Shell');
    mkdirSync(join(versioned, 'config'), { recursive: true });
    writeFileSync(join(versioned, 'napcat.bat'), '@echo off\n');

    const paths = detectNapCat({ userProvided: null, home: root, parentDirs: [root] });
    assert.equal(paths.installDir, versioned, '留着旧的无版本副本时，面板不该去启停它');
  });
});

// ── Linux 一键脚本布局（~/Napcat/opt/QQ/...）───────────────

test('config 目录可以位于 opt/QQ 层级（Linux 一键脚本布局）', () => {
  withTempDir((root) => {
    const installDir = join(root, 'Napcat');
    const nested = join(
      installDir,
      'opt',
      'QQ',
      'resources',
      'app',
      'app_launcher',
      'napcat',
      'config',
    );
    mkdirSync(nested, { recursive: true });
    assert.equal(locateConfigDir(installDir), nested);
  });
});

test('Linux 布局下整条链路能走到「待配置」而不是「未安装」', () => {
  withTempDir((root) => {
    const installDir = join(root, 'Napcat');
    const configDir = join(
      installDir,
      'opt',
      'QQ',
      'resources',
      'app',
      'app_launcher',
      'napcat',
      'config',
    );
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'onebot11_123456.json'), '{}');

    const paths = detectNapCat({ userProvided: installDir });
    const described = describeStage({
      paths,
      accounts: listAccounts(paths.configDir),
      connected: false,
      targetUrl: TARGET,
      expectedToken: TOKEN,
    });

    assert.equal(paths.installDir, installDir);
    assert.equal(paths.configDir, configDir);
    assert.equal(described.stage, 'not_configured');
  });
});

test('自动探测能认出 ~/Napcat 这个根目录（不靠 NAPCAT_DIR）', () => {
  withTempDir((root) => {
    const installDir = join(root, 'Napcat');
    const configDir = join(
      installDir,
      'opt',
      'QQ',
      'resources',
      'app',
      'app_launcher',
      'napcat',
      'config',
    );
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'onebot11_123456.json'), '{}');

    // parentDirs 注入：不让测试扫宿主机真实的 /opt 与 C:\
    const paths = detectNapCat({ userProvided: null, home: root, parentDirs: [root] });
    assert.equal(paths.installDir, installDir, '~/Napcat 本身就是安装根目录，不是它的子目录');
    assert.equal(paths.configDir, configDir);
  });
});

test('只有 opt/QQ、没有 app_launcher/napcat 的目录不算安装', () => {
  withTempDir((root) => {
    // 有人把 QQ 的安装包/rootfs 解压到 ~/Napcat 下，不应该让面板以为 NapCat 装好了
    mkdirSync(join(root, 'Napcat', 'opt', 'QQ'), { recursive: true });

    const paths = detectNapCat({ userProvided: null, home: root, parentDirs: [root] });
    assert.equal(paths.installDir, null);
  });
});

test('扫到的 NapCat.Shell 优先于 ~/Napcat', () => {
  withTempDir((root) => {
    const shell = join(root, 'NapCat.Shell');
    mkdirSync(join(shell, 'config'), { recursive: true });

    const linux = join(
      root,
      'Napcat',
      'opt',
      'QQ',
      'resources',
      'app',
      'app_launcher',
      'napcat',
      'config',
    );
    mkdirSync(linux, { recursive: true });

    const paths = detectNapCat({ userProvided: null, home: root, parentDirs: [root] });
    assert.equal(paths.installDir, shell, '散装解压的 NapCat.Shell 比 Linux 安装根目录更具体');
  });
});

test('未安装时的指引提到官方一键安装流程与 NAPCAT_DIR', () => {
  const result = describeStage({
    paths: { installDir: null, configDir: null },
    accounts: [],
    connected: false,
    targetUrl: TARGET,
    expectedToken: TOKEN,
  });

  assert.equal(result.stage, 'not_installed');
  // 官方两种 Windows 安装方式都要提到：一键包的目录名带版本号、启动脚本是 napcat.bat，
  // 而手动解压的是 launcher.bat。只说一种会让另一半用户照着做却找不到文件。
  assert.match(result.hint, /OneKey/);
  assert.match(result.hint, /napcat\.bat/);
  assert.match(result.hint, /launcher\.bat/);
  assert.match(result.hint, /NAPCAT_DIR/);
  // 装在不常规位置时唯一的出路
  assert.match(result.hint, /手动录待办/, '不装也能用这件事必须继续说明');
});
