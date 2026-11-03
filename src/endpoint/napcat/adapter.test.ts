import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNapCatSetup } from './adapter.ts';

const TARGET = 'ws://127.0.0.1:16700';
const TOKEN = 'shared-token';

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-adapter-'));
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

/** 造一个已登录但没配反向 WS 的假安装，可选附带 webui.json */
function fakeInstall(root: string, webui: string | null): void {
  mkdirSync(join(root, 'config'), { recursive: true });
  writeFileSync(join(root, 'config', 'onebot11_123456.json'), '{}');
  if (webui !== null) writeFileSync(join(root, 'config', 'webui.json'), webui);
}

function setupFor(root: string) {
  return createNapCatSetup({
    targetUrl: TARGET,
    token: TOKEN,
    userProvidedDir: root,
    isConnected: () => false,
  });
}

// 这两条守的是「接线」而不是「序列化」：api.test.ts 里的桩会把 webui 原样回显，
// 所以那边的用例在 adapter 没接上时依然是绿的。真正怕的是 adapter 忘了读
// webui.json，面板于是拿不到兜底地址。

test('detect() 把 webui.json 里的地址带给面板', () => {
  withTempDir((root) => {
    fakeInstall(root, '{\n  // NapCat 的配置带注释\n  "host": "0.0.0.0",\n  "port": 6099,\n  "token": "t",\n}\n');

    const view = setupFor(root).detect();

    assert.equal(view.stage.key, 'not_configured');
    assert.deepEqual(view.webui, { url: 'http://127.0.0.1:6099/webui?token=t', enabled: true });
  });
});

test('detect() 在没有 webui.json 时给出 null', () => {
  withTempDir((root) => {
    fakeInstall(root, null);

    const view = setupFor(root).detect();

    assert.equal(view.stage.key, 'not_configured');
    assert.equal(view.webui, null);
  });
});

// 下面四条守的是「接缝」：面板与 API 只认 EndpointAdapter 的通用形状，
// 厂商自己的字段名（qq / loginPhase 字符串 / stage 枚举）不能漏到接缝之外。

test('实现 EndpointAdapter：id / label / capabilities 齐全', () => {
  withTempDir((root) => {
    fakeInstall(root, null);
    const adapter = setupFor(root);

    assert.equal(adapter.id, 'napcat');
    assert.equal(adapter.label, 'NapCat');
    assert.deepEqual(adapter.capabilities, {
      configure: true,
      control: true,
      qrcode: true,
      webui: true,
    });
  });
});

test('detect(): 阶段带中文标签与严重级', () => {
  withTempDir((root) => {
    fakeInstall(root, null);
    const stage = setupFor(root).detect().stage;

    assert.equal(stage.key, 'not_configured');
    assert.equal(stage.label, '待配置');
    assert.equal(stage.severity, 'warn');
  });
});

test('detect(): accounts 的键映射成通用 id', () => {
  withTempDir((root) => {
    fakeInstall(root, null);
    const accounts = setupFor(root).detect().accounts;

    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.id, '123456');
    assert.ok(accounts[0]?.configPath.endsWith('onebot11_123456.json'));
  });
});

test('process(): loginPhase 变成带标签的对象', () => {
  withTempDir((root) => {
    fakeInstall(root, null);
    const proc = setupFor(root).process();

    assert.equal(proc.state, 'stopped');
    assert.equal(proc.loginPhase?.key, 'unknown');
    assert.equal(proc.loginPhase?.label, '未知');
    assert.deepEqual(proc.logTail, []);
  });
});
