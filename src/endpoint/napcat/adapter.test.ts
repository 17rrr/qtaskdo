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

test('status() 把 webui.json 里的地址带给面板', () => {
  withTempDir((root) => {
    fakeInstall(root, '{\n  // NapCat 的配置带注释\n  "host": "0.0.0.0",\n  "port": 6099,\n  "token": "t",\n}\n');

    const view = setupFor(root).status();

    assert.equal(view.stage, 'not_configured');
    assert.deepEqual(view.webui, { url: 'http://127.0.0.1:6099/webui?token=t', enabled: true });
  });
});

test('status() 在没有 webui.json 时给出 null', () => {
  withTempDir((root) => {
    fakeInstall(root, null);

    const view = setupFor(root).status();

    assert.equal(view.stage, 'not_configured');
    assert.equal(view.webui, null);
  });
});
