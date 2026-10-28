import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, copyFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  diffNewProcesses,
  findQrcodeFile,
  inferLoginPhase,
  isNapCatRelatedProcess,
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

test('进程退出后 loginPhase 不应还显示 launching', { concurrency: false }, async () => {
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

test('进程正常停止后状态为 stopped', { concurrency: false }, async () => {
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
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上句柄释放有延迟，删不掉不影响本测试的结论
    }
  }
});

// ── 进程树终止（修复回归锁定）─────────────────────────────
//
// 曾出现的真 bug：Windows 下 shell:true 启动 .bat 时 Node 只持有 cmd.exe，
// 而真实 launcher.bat 用 start 把 QQ 作为分离进程拉起。若只 kill cmd.exe，
// 面板显示「已停止」但 NapCat / QQ 仍在后台跑。
// 这里造一个分离子进程，用「心跳文件是否还在增长」判定它是否真的被终止。


test('重新启动时清空上一轮日志，避免阶段推断被污染', { concurrency: false }, async () => {
  const { createNapCatProcess } = await import('./process.ts');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-stale-'));
  try {
    // 第一轮：报告登录成功后退出
    writeFileSync(join(dir, 'launcher.bat'), '@echo off\r\necho QQ 登录成功\r\nexit /b 0\r\n');
    const proc = createNapCatProcess({ installDir: dir });
    await proc.start();
    await new Promise((r) => setTimeout(r, 1200));
    assert.equal(proc.status().loginPhase, 'logged_in');

    // 第二轮：换成一个完全静默的长命脚本
    // 若不清空日志，这里会读到上一轮的「登录成功」而误报 logged_in，
    // 导致面板不显示二维码，用户以为无需扫码。
    writeFileSync(join(dir, 'launcher.bat'), '@echo off\r\nping -n 600 127.0.0.1 > nul\r\n');
    await proc.start();
    await new Promise((r) => setTimeout(r, 2000));

    const status = proc.status();
    assert.equal(status.state, 'running');
    assert.notEqual(status.loginPhase, 'logged_in', '上一轮的日志不该让本轮误报已登录');
    assert.equal(status.loginPhase, 'unknown');

    await proc.stop();
    await new Promise((r) => setTimeout(r, 500));
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄延迟释放
    }
  }
});

// ── 进程识别与终止 ─────────────────────────────────────────
//
// 这些测试要覆盖真实 NapCat 的形态，不能用「假绿」的脚本。
//
// 之前的教训：测试里的 launcher.bat 末尾挂着 `ping -n 600`，cmd.exe 一直活着，
// 于是分离出来的子进程仍在 cmd.exe 的进程树里，taskkill /T 恰好能杀掉它 ——
// 测试因此「通过」了，但真实 NapCat 的 launcher 拉起 QQ 后**自己就退出**，
// QQ 已不在树里，/T 追不到。这条测试是「因为错误的原因通过」的。
//
// 所以下面用**真实的 QQ.exe**（复制一份可执行文件并改名）来模拟，
// 让进程名与路径判定都被真正检验到。

/** 复制 node.exe 成 QQ.exe，用来模拟真实的 QQ 进程（进程名必须是 QQ.exe）。 */
function makeFakeQq(dir: string, beatPath: string): string {
  const target = join(dir, 'QQ.exe');
  // 复制 node.exe：它是静态可执行文件，复制后仍可运行
  copyFileSync(process.execPath, target);
  // 写一个心跳脚本，用 -e 参数让 QQ.exe 持续写心跳
  const script = `
    const fs = require('fs');
    const t = setInterval(() => { try { fs.appendFileSync(${JSON.stringify(beatPath)}, 'x'); } catch {} }, 300);
    setTimeout(() => { clearInterval(t); process.exit(0); }, 600000);
  `;
  writeFileSync(join(dir, 'qq-behavior.js'), script);
  return target;
}

test('能识别出 NapCat 拉起的 QQ 进程，并在停止时一并终止', { concurrency: false }, async () => {
  const { createNapCatProcess } = await import('./process.ts');
  const { copyFileSync } = await import('node:fs');
  if (process.platform !== 'win32') return;

  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-qq-'));
  const beat = join(tmpdir(), `qtaskdo-qqbeat-${String(Date.now())}.txt`);
  const size = () => {
    try {
      return statSync(beat).size;
    } catch {
      return 0;
    }
  };

  try {
    const qqExe = makeFakeQq(dir, beat);
    // launcher 用 start 分离拉起 QQ，然后**自己立刻退出** —— 真实 NapCat 形态
    writeFileSync(
      join(dir, 'launcher.bat'),
      [
        '@echo off',
        'echo NapCat Shell App Loading...',
        `start "QQ" /b "${qqExe}" "${join(dir, 'qq-behavior.js')}"`,
        'exit /b 0',
      ].join('\r\n'),
    );

    const proc = createNapCatProcess({ installDir: dir });
    await proc.start();
    await new Promise((r) => setTimeout(r, 3500));

    const before = size();
    assert.ok(before > 0, 'QQ 应该已经在写心跳');

    // 关键断言：QQ 必须被识别成「我们启动的配套进程」
    // 若识别不到，stop() 不会杀它，下面的心跳断言就会失败。
    assert.ok(
      proc.status().spawnedAuxCount >= 1,
      `应该识别出 QQ 进程，实际 spawnedAuxCount=${String(proc.status().spawnedAuxCount)}`,
    );

    await proc.stop();
    await new Promise((r) => setTimeout(r, 3000));
    const mid = size();
    await new Promise((r) => setTimeout(r, 2500));
    const end = size();

    assert.equal(proc.status().state, 'stopped');
    assert.equal(end, mid, '停止后 QQ 仍在运行 —— 没有被一并终止');
  } finally {
    try {
      rmSync(beat, { force: true });
    } catch {
      // 忽略
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄延迟释放
    }
  }
});

test('并发调用 start() 只会启动一个进程', { concurrency: false }, async () => {
  const { createNapCatProcess } = await import('./process.ts');
  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-conc-'));
  const countFile = join(tmpdir(), `qtaskdo-conc-${String(Date.now())}.txt`);

  try {
    // 每启动一次就往计数文件追加一行，用它数真实启动次数
    writeFileSync(
      join(dir, 'launcher.bat'),
      ['@echo off', `echo launched >> "${countFile}"`, 'ping -n 600 127.0.0.1 > nul'].join('\r\n'),
    );

    const proc = createNapCatProcess({ installDir: dir });
    await Promise.all([proc.start(), proc.start(), proc.start()]);
    await new Promise((r) => setTimeout(r, 2000));

    const launches = (() => {
      try {
        return readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length;
      } catch {
        return 0;
      }
    })();

    assert.equal(launches, 1, `并发 start() 应该只启动一次，实际启动了 ${String(launches)} 次`);

    await proc.stop();
    await new Promise((r) => setTimeout(r, 2000));
  } finally {
    try {
      rmSync(countFile, { force: true });
    } catch {
      // 忽略
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄延迟释放
    }
  }
});

test('跨 chunk 的中文日志能被正确还原（不被切断）', { concurrency: false }, async () => {
  const { createNapCatProcess } = await import('./process.ts');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-utf8-'));
  try {
    // NapCat 的真实关键句（源码 packages/napcat-shell/base.ts 里的原文）
    writeFileSync(
      join(dir, 'launcher.bat'),
      '@echo off\r\necho 请扫描下面的二维码，然后在手Q上授权登录：\r\nping -n 60 127.0.0.1 >nul\r\n',
    );
    const proc = createNapCatProcess({ installDir: dir });
    await proc.start();
    await new Promise((r) => setTimeout(r, 1500));

    const tail = proc.status().logTail.join('\n');
    assert.ok(
      tail.includes('请扫描下面的二维码'),
      `中文关键句应完整，实际日志：${JSON.stringify(tail)}`,
    );
    assert.ok(!tail.includes('\uFFFD'), '不应出现 U+FFFD（UTF-8 被切断的痕迹）');
    assert.equal(proc.status().loginPhase, 'waiting_qrcode');

    await proc.stop();
    await new Promise((r) => setTimeout(r, 500));
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄延迟释放
    }
  }
});


// ── 进程相关性判定（防止误杀用户进程）────────────────────
//
// 快照差异会把「启动那一瞬间」新出现的任何进程都算进来。
// 这台机器上同时跑着 22 个 node.exe、21 个 cmd.exe、8 个 python.exe，
// 用户随手开个窗口就会被算成我们的进程，stop() 时会被误杀。
// 所以必须收窄到「确实与 NapCat 有关」。

test('只把与 NapCat 相关的进程算作配套进程', () => {
  const installDir = 'D:\\NapCat.Shell';
  const check = (name: string, executablePath: string): boolean =>
    isNapCatRelatedProcess({ pid: 1, parentPid: 0, name, executablePath, startedAtMs: 0 }, installDir);

  // QQ 本体：无论装在哪都要认
  assert.equal(check('QQ.exe', 'C:\\Program Files\\Tencent\\QQ\\QQ.exe'), true);
  assert.equal(check('QQNT.exe', 'C:\\Program Files\\Tencent\\QQNT\\QQNT.exe'), true);
  assert.equal(check('QQ.exe', ''), true, '拿不到路径时按进程名判断');

  // NapCat 目录内的进程：NapCat 自己是多进程架构（NAPCAT_WORKER_PROCESS=1），
  // worker 的可执行文件就在安装目录里
  assert.equal(check('node.exe', 'D:\\NapCat.Shell\\node.exe'), true);
  assert.equal(check('node.exe', 'D:\\NapCat.Shell\\resources\\app\\napcat.exe'), true);

  // 无关进程：不能算进来，否则 stop() 会误杀用户的东西
  assert.equal(check('cmd.exe', 'C:\\Windows\\System32\\cmd.exe'), false);
  assert.equal(check('node.exe', 'C:\\Program Files\\nodejs\\node.exe'), false);
  assert.equal(check('WeChatAppEx.exe', 'C:\\Program Files\\Tencent\\WeChat\\WeChatAppEx.exe'), false);

  // 前缀相同但不是同一个目录：不能误匹配
  assert.equal(check('node.exe', 'D:\\NapCat.Shell2\\node.exe'), false);
});

test('快照差异按 pid 判新增，而不是按时间戳', () => {
  const before = [
    { pid: 100, parentPid: 0, name: 'a.exe', executablePath: '', startedAtMs: 1000 },
    { pid: 101, parentPid: 0, name: 'b.exe', executablePath: '', startedAtMs: 1000 },
  ];
  const after = [
    { pid: 100, parentPid: 0, name: 'a.exe', executablePath: '', startedAtMs: 1000 },
    // 与 before 同时启动（时间戳相同），但 pid 是新的
    { pid: 200, parentPid: 0, name: 'c.exe', executablePath: '', startedAtMs: 1000 },
    { pid: 101, parentPid: 0, name: 'b.exe', executablePath: '', startedAtMs: 1000 },
  ];
  const added = diffNewProcesses(before, after);
  assert.equal(added.length, 1);
  assert.equal(added[0]?.pid, 200);
});

test('cmd 按代码页输出导致 UTF-8 解码失败时，仍能认出中文关键句', { concurrency: false }, async () => {
  const { createNapCatProcess } = await import('./process.ts');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-gbk-'));
  try {
    // cmd 的内建 echo 按控制台代码页（中文系统 936）输出，
    // 经管道后字节不再是合法 UTF-8 —— 实测中文会被破坏、出现替换字符。
    // 真实 NapCat 是 Node 程序（输出合法 UTF-8），但它的启动脚本经过 cmd，
    // 这条路径值得兜住。
    writeFileSync(
      join(dir, 'launcher.bat'),
      [
        '@echo off',
        'echo NapCat Shell App Loading...',
        'echo 请扫描下面的二维码，然后在手Q上授权登录：',
        'ping -n 60 127.0.0.1 > nul',
      ].join('\r\n'),
    );

    const proc = createNapCatProcess({ installDir: dir });
    await proc.start();
    await new Promise((r) => setTimeout(r, 2000));

    assert.equal(
      proc.status().loginPhase,
      'waiting_qrcode',
      '中文关键句应能被识别（UTF-8 认不出时用 GBK 兜底）',
    );

    await proc.stop();
    await new Promise((r) => setTimeout(r, 500));
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄延迟释放
    }
  }
});

test('stop() 不会让子进程变成孤儿（先杀进程树，再等退出）', { concurrency: false }, async () => {
  const { createNapCatProcess } = await import('./process.ts');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execSync } = await import('node:child_process');

  if (process.platform !== 'win32') return;

  const countNode = (): number => {
    try {
      const out = execSync('tasklist /FI "IMAGENAME eq node.exe" /NH', { encoding: 'utf8' });
      return (out.match(/node\.exe/g) || []).length;
    } catch {
      return -1;
    }
  };

  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-orphan-'));
  const childJs = join(dir, 'child.js');
  const proc = createNapCatProcess({ installDir: dir });
  try {
    // launcher 用 start 拉起一个独立的 node 子进程，然后自己也活着。
    // 若 stop() 先杀 cmd.exe 再 taskkill，这个子进程会变成孤儿继续跑。
    writeFileSync(childJs, 'setTimeout(() => {}, 600000);\n');
    writeFileSync(
      join(dir, 'launcher.bat'),
      [
        '@echo off',
        'echo NapCat Shell App Loading...',
        `start /b node "${childJs}"`,
        'ping -n 600 127.0.0.1 > nul',
      ].join('\r\n'),
    );

    const before = countNode();
    await proc.start();
    await new Promise((r) => setTimeout(r, 2500));
    assert.ok(countNode() > before, '子进程应该已经起来了');

    await proc.stop();
    await new Promise((r) => setTimeout(r, 2500));

    assert.equal(
      countNode(),
      before,
      'stop() 之后子进程仍在运行 —— 它成了孤儿（先杀 cmd.exe 再 taskkill 的顺序问题）',
    );
  } finally {
    // 兜底清理：断言失败时上面的 stop() 可能没跑到，
    // 留下的孤儿 node 会一直在后台跑（实测会攒到十几个）。
    await proc.stop().catch(() => undefined);
    try {
      execSync(`taskkill /FI "IMAGENAME eq node.exe" /FI "WINDOWTITLE eq *child.js*" /F`, {
        stdio: 'ignore',
      });
    } catch {
      // 忽略
    }
    // 按命令行再清一次（tasklist 的 WINDOWTITLE 过滤对 node 不生效）
    try {
      const out = execSync(
        'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'node.exe\'\\" | Where-Object { $_.CommandLine -like \'*child.js*\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"',
        { stdio: 'ignore' },
      );
      void out;
    } catch {
      // 忽略
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄延迟释放
    }
  }
});

// ── F1/F2 回归：父子链识别（不依赖 exe 路径）───────────────
//
// 修过的真 bug：
// - F2：只按 exe 路径判定，用【系统 node】跑的 NapCat/QQ 全被漏掉
//       （exe 在 C:\Program Files\nodejs，不在安装目录）；
// - F1：launcher 秒退后 child=null、auxPids 空 → stop() 早退什么都不杀，
//       QQ 变永久孤儿。
// 这两条互为因果，必须一起锁住。

test('用系统 node 拉起的子进程也能通过父子链识别（不靠 exe 路径）', { concurrency: false }, async () => {
  const { createNapCatProcess } = await import('./process.ts');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  if (process.platform !== 'win32') return;

  const dir = mkdtempSync(join(tmpdir(), 'qtaskdo-chain-'));
  const beat = join(tmpdir(), `qtaskdo-chainbeat-${String(Date.now())}.txt`);
  const size = () => {
    try {
      return statSync(beat).size;
    } catch {
      return 0;
    }
  };

  try {
    // 子进程用【系统 node】（exe 不在安装目录、名字也不是 QQ.exe），
    // 只靠 exe 路径的判定会漏掉它 —— 这正是 F2。
    const childJs = join(dir, 'child.js');
    writeFileSync(
      childJs,
      `const fs = require('fs'); setInterval(() => { try { fs.appendFileSync(${JSON.stringify(beat)}, 'x'); } catch {} }, 300); setTimeout(() => process.exit(0), 600000);\n`,
    );
    writeFileSync(
      join(dir, 'launcher.bat'),
      ['@echo off', 'echo NapCat Shell App Loading...', `start "" /b node "${childJs}"`, 'exit /b 0'].join('\r\n'),
    );

    const proc = createNapCatProcess({ installDir: dir });
    await proc.start();
    await new Promise((r) => setTimeout(r, 3500));

    const st = proc.status();
    assert.ok(
      st.spawnedAuxCount >= 1,
      `父子链应能识别出子进程，实际 spawnedAuxCount=${String(st.spawnedAuxCount)}`,
    );
    // launcher 已退出，但子进程还活着 —— 对外必须报 running，
    // 否则面板会隐藏「停止」按钮，用户再也停不掉它。
    assert.equal(st.state, 'running', 'launcher 退出但子进程还活着时，状态应为 running');

    const before = size();
    assert.ok(before > 0, '子进程应已在写心跳');

    await proc.stop();
    await new Promise((r) => setTimeout(r, 3000));
    const mid = size();
    await new Promise((r) => setTimeout(r, 2500));
    const end = size();

    assert.equal(end, mid, '停止后子进程仍在运行 —— 它成了孤儿（F1）');
  } finally {
    try {
      rmSync(beat, { force: true });
    } catch {
      // 忽略
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 句柄延迟释放
    }
  }
});

test('父子链判定：递归追到祖先，且不误认无关进程', () => {
  // 100(cmd) → 200(node) → 300(worker)
  const all = [
    { pid: 100, parentPid: 50, name: 'cmd.exe', executablePath: 'C:\\Windows\\cmd.exe', startedAtMs: 0 },
    { pid: 200, parentPid: 100, name: 'node.exe', executablePath: 'C:\\nodejs\\node.exe', startedAtMs: 0 },
    { pid: 300, parentPid: 200, name: 'node.exe', executablePath: 'C:\\nodejs\\node.exe', startedAtMs: 0 },
    { pid: 400, parentPid: 999, name: 'node.exe', executablePath: 'C:\\nodejs\\node.exe', startedAtMs: 0 },
  ];
  const opts = { launchPid: 100, allProcesses: all };

  // 直接子进程
  assert.equal(isNapCatRelatedProcess(all[1]!, 'D:\\NapCat', opts), true);
  // 孙进程（递归）
  assert.equal(isNapCatRelatedProcess(all[2]!, 'D:\\NapCat', opts), true);
  // 无关进程（祖先是 999）
  assert.equal(isNapCatRelatedProcess(all[3]!, 'D:\\NapCat', opts), false);
  // 不传父子链时退回 exe 路径/名字判定
  assert.equal(isNapCatRelatedProcess(all[1]!, 'D:\\NapCat'), false);
});
