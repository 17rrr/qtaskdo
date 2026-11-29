import { fetchWithTimeout, headersFor } from './http.js';
import { embeddedRuntime } from './paths.js';
import { spawnSidecar } from './sidecar-launch.js';
import { createLogSink } from './sidecar-log.js';

const RESTART_BACKOFF_MS = [1000, 2000, 4000, 8000, 30000];

export function makeSidecar(cfg) {
  const log = createLogSink(cfg);
  let child = null;
  let startedByUs = false;
  let readiness = null;
  let restartAttempts = 0;
  let restartTimer = null;
  let disposed = false;

  function requireActive() {
    if (disposed) throw new Error('qtaskdo sidecar 已停止：插件已卸载。');
  }

  async function isOnline() {
    const headers = await headersFor(cfg);
    let res;
    try {
      res = await fetchWithTimeout(cfg.baseUrl + '/api/status', { headers }, 2500);
      await res.body?.cancel();
    } catch { return false; }
    // 可达但鉴权失败不是服务离线；也不该再启动一个争同一端口的进程。
    if (res.status === 401 || res.status === 403) {
      throw new Error('qtaskdo 已运行但 HTTP 鉴权失败；请核对 QTASKDO_HTTP_PASSWORD 与服务端 HTTP_PASSWORD。');
    }
    return res.ok;
  }

  function scheduleRestart() {
    if (disposed || !cfg.autoStart || restartTimer !== null) return;
    if (restartAttempts >= RESTART_BACKOFF_MS.length) {
      log.write(`sidecar 连续退出 ${restartAttempts} 次，停止自动重启；下次手动请求会再试。`);
      return;
    }
    const delay = RESTART_BACKOFF_MS[restartAttempts++];
    log.write(`sidecar 已退出，${delay}ms 后第 ${restartAttempts} 次重启`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      void restartAfterCurrentAttempt().catch((error) => {
        log.write(`自动重启失败：${error instanceof Error ? error.message : String(error)}`);
      });
    }, delay);
    restartTimer.unref();
  }

  async function restartAfterCurrentAttempt() {
    // 退避定时器可能早于旧探测的超时触发。如果上次操作仍在等待，先等它结算，
    // 不把失败的旧 promise 当成一次新的自动重启，也不抢手动请求的新进程。
    if (readiness !== null) {
      try { await readiness; return; } catch { /* 已退出的进程仍需重试。 */ }
    }
    if (!disposed && child === null && restartTimer === null) await ensureOnline();
  }

  function startChild(password) {
    return new Promise((resolve, reject) => {
      const spawned = spawnSidecar(cfg, log, password);
      child = spawned;
      startedByUs = true;
      spawned.once('spawn', () => resolve(spawned));
      spawned.once('error', (error) => {
        log.write(`sidecar 启动失败：${error.message}`);
        if (child === spawned) child = null;
        reject(error);
      });
      spawned.once('exit', (code, signal) => {
        log.write(`sidecar 退出（code=${String(code)} signal=${String(signal)}）`);
        // 已主动替换的旧进程，不能把新进程当成崩溃，再安排一次重启。
        if (child !== spawned) return;
        child = null;
        scheduleRestart();
      });
    });
  }

  async function checkOrStart() {
    const up = await isOnline();
    requireActive();
    if (up) {
      restartAttempts = 0;
      return;
    }
    if (!cfg.autoStart) {
      throw new Error('qtaskdo 不在运行。请先启动 qtaskdo，或在插件设置里打开 autoStart。');
    }
    if (embeddedRuntime(cfg) === null && !cfg.qtaskdoDir) {
      throw new Error('找不到 qtaskdo 运行时：插件包缺 runtime/，也没有配置 qtaskdoDir。');
    }
    // 此处已有的 child 一定不是正在冷启动的 child：所有调用共享一个 readiness。
    if (child !== null) {
      log.write('sidecar 进程存在但 /api/status 不通，重启它');
      child.kill();
      child = null;
      await new Promise((resolve) => setTimeout(resolve, 500));
      requireActive();
    }

    let spawned;
    try {
      const password = await cfg.readHttpPassword?.();
      requireActive();
      spawned = await startChild(password);
    } catch (error) {
      throw new Error('qtaskdo 启动失败：' + (error instanceof Error ? error.message : String(error)));
    }
    const deadline = Date.now() + 20000;
    while (child === spawned && Date.now() < deadline) {
      requireActive();
      const ready = await isOnline();
      requireActive();
      if (ready) {
        restartAttempts = 0;
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    requireActive();
    const tail = log.tail(12);
    const hint = tail.length ? '\n最近日志：\n' + tail.join('\n') : '';
    const reason = child === spawned ? '启动超时' : '启动后在就绪前退出';
    throw new Error(`qtaskdo ${reason}；请检查 qtaskdoDir、Node 版本和 .env。` + hint);
  }

  function ensureOnline() {
    if (disposed) return Promise.reject(new Error('qtaskdo sidecar 已停止：插件已卸载。'));
    // 锁覆盖「探测 → 启动 → HTTP 可用」，不能在 spawn 事件到达时就解锁。
    readiness ??= checkOrStart().finally(() => { readiness = null; });
    return readiness;
  }

  return {
    ensure() {
      // 自动退避用完后，只能由新的用户请求开启下一轮；计时器不重置自己的上限。
      if (restartAttempts >= RESTART_BACKOFF_MS.length && restartTimer === null && readiness === null) {
        restartAttempts = 0;
      }
      return ensureOnline();
    },
    dispose() {
      disposed = true;
      clearTimeout(restartTimer);
      restartTimer = null;
      // child 只保存插件启动的句柄；外部启动或复用的服务没有句柄。
      try { child?.kill(); } catch (error) {
        log.write(`停止 sidecar 失败：${error instanceof Error ? error.message : String(error)}`);
      }
      child = null;
      startedByUs = false;
    },
    logPath: log.path,
    logTail: (lines) => log.tail(lines),
    logLine: (line) => log.write(line),
    state() {
      return { running: child !== null, startedByUs, restartAttempts, logPath: log.path() };
    },
  };
}
