import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findQrcodeFile,
  inferLoginPhase,
  readQrcodeDataUrl,
  resolveLaunchCommand,
} from './process.ts';

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-proc-'));
  try {
    run(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄延迟释放
    }
  }
}

// ── 启动命令解析 ───────────────────────────────────────────

test('Windows 优先用 napcat.bat（一键安装包布局）', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'napcat.bat'), '@echo off');
    writeFileSync(join(dir, 'launcher.bat'), '@echo off');
    const cmd = resolveLaunchCommand(dir, { platform: 'win32' });
    assert.ok(cmd);
    assert.equal(cmd.command, 'napcat.bat');
    assert.equal(cmd.useShell, true, 'Windows 下必须用 shell 解析 .bat');
  });
});

test('只有 launcher.bat 时用它', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'launcher.bat'), '@echo off');
    const cmd = resolveLaunchCommand(dir, { platform: 'win32' });
    assert.ok(cmd);
    assert.equal(cmd.command, 'launcher.bat');
  });
});

test('Win10 专用启动脚本也能识别', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'launcher-win10.bat'), '@echo off');
    const cmd = resolveLaunchCommand(dir, { platform: 'win32' });
    assert.ok(cmd);
    assert.equal(cmd.command, 'launcher-win10.bat');
  });
});

test('传了 QQ 号时作为快登参数追加', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'launcher.bat'), '@echo off');
    const cmd = resolveLaunchCommand(dir, { platform: 'win32', quickLoginQq: '123456789' });
    assert.ok(cmd);
    assert.deepEqual(cmd.args, ['123456789']);
  });
});

test('没传 QQ 号时不追加参数（走扫码）', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'launcher.bat'), '@echo off');
    const cmd = resolveLaunchCommand(dir, { platform: 'win32', quickLoginQq: null });
    assert.ok(cmd);
    assert.deepEqual(cmd.args, []);
  });
});

test('Linux 用 bash 执行 napcat.sh，且不需要 shell', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'napcat.sh'), '#!/bin/bash');
    const cmd = resolveLaunchCommand(dir, { platform: 'linux' });
    assert.ok(cmd);
    assert.equal(cmd.command, 'bash');
    assert.deepEqual(cmd.args, ['napcat.sh']);
    assert.equal(cmd.useShell, false);
  });
});

test('找不到启动脚本时返回 null 而不是抛错', () => {
  withTempDir((dir) => {
    assert.equal(resolveLaunchCommand(dir, { platform: 'win32' }), null);
    assert.equal(resolveLaunchCommand(dir, { platform: 'linux' }), null);
  });
});

// ── 二维码定位 ─────────────────────────────────────────────

test('能从 cache/qrcode.png 找到二维码', () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, 'cache'), { recursive: true });
    writeFileSync(join(dir, 'cache', 'qrcode.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const found = findQrcodeFile(dir);
    assert.ok(found);
    assert.ok(found.endsWith('qrcode.png'));
  });
});

test('能在一层子目录里找到二维码（版本号目录）', () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, 'v4.18.41', 'cache'), { recursive: true });
    writeFileSync(join(dir, 'v4.18.41', 'cache', 'qrcode.png'), Buffer.from([1, 2, 3]));
    assert.ok(findQrcodeFile(dir));
  });
});

test('没有二维码时返回 null', () => {
  withTempDir((dir) => {
    assert.equal(findQrcodeFile(dir), null);
    assert.equal(readQrcodeDataUrl(dir), null);
  });
});

test('二维码读成 data URL 供前端直接显示', () => {
  withTempDir((dir) => {
    mkdirSync(join(dir, 'cache'), { recursive: true });
    writeFileSync(join(dir, 'cache', 'qrcode.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const dataUrl = readQrcodeDataUrl(dir);
    assert.ok(dataUrl);
    assert.match(dataUrl, /^data:image\/png;base64,/);
  });
});

// ── 登录阶段推断 ───────────────────────────────────────────

test('识别「请扫描二维码」', () => {
  assert.equal(inferLoginPhase(['请扫描下面的二维码，然后在手Q上授权登录：']), 'waiting_qrcode');
  assert.equal(inferLoginPhase(['二维码解码URL: https://xxx']), 'waiting_qrcode');
});

test('识别「二维码已被扫描」', () => {
  assert.equal(inferLoginPhase(['[Core] [Login] 二维码已被扫描，等待确认...']), 'qrcode_scanned');
});

test('识别登录成功', () => {
  assert.equal(inferLoginPhase(['QQ 登录成功']), 'logged_in');
});

test('「无法重复登录」不算登录成功', () => {
  // 这句也含「已登录」，但语义是报错，不能误判为成功
  const phase = inferLoginPhase(['当前账号(123456)已登录,无法重复登录']);
  assert.notEqual(phase, 'logged_in');
});

test('识别登录失败', () => {
  assert.equal(inferLoginPhase(['[Core] [Login] Login Error,ErrType: 1']), 'error');
  assert.equal(inferLoginPhase(['登录失败: {}']), 'error');
});

test('识别启动阶段', () => {
  assert.equal(inferLoginPhase(['NapCat Shell App Loading...']), 'launching');
});

test('以最后一条相关日志为准，而不是第一条', () => {
  // 先扫二维码，后登录成功：应判定为已登录
  const lines = ['请扫描下面的二维码，然后在手Q上授权登录：', '二维码已被扫描，等待确认...', 'QQ 登录成功'];
  assert.equal(inferLoginPhase(lines), 'logged_in');
});

test('完全无相关日志时返回 unknown，不瞎猜', () => {
  assert.equal(inferLoginPhase([]), 'unknown');
  assert.equal(inferLoginPhase(['一些无关的输出']), 'unknown');
});

test('进程退出后 loginPhase 不应还显示 launching', async () => {
  const { createNapCatProcess } = await import('./process.ts');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-exit-'));
  try {
    // 打印一行启动日志后立刻退出的脚本
    writeFileSync(join(dir, 'launcher.bat'), '@echo off\r\necho NapCat Shell App Loading...\r\nexit /b 1\r\n');
    const proc = createNapCatProcess({ installDir: dir });
    await proc.start();
    await new Promise((r) => setTimeout(r, 800));
    const status = proc.status();
    assert.equal(status.state, 'exited');
    assert.notEqual(status.loginPhase, 'launching', '进程已退出，不该还显示「启动中」');
    assert.equal(status.loginPhase, 'error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('进程正常停止后状态为 stopped', async () => {
  const { createNapCatProcess } = await import('./process.ts');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-stop-'));
  try {
    writeFileSync(join(dir, 'launcher.bat'), '@echo off\r\nping -n 60 127.0.0.1 >nul\r\n');
    const proc = createNapCatProcess({ installDir: dir });
    await proc.start();
    assert.equal(proc.status().state, 'running');
    await proc.stop();
    assert.equal(proc.status().state, 'stopped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
