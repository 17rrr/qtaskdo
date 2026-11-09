// NapCat 接入引导与进程控制。
//
// 四种状态对应四组操作：未安装 → 给下载指引；未登录 → 提示扫码；
// 未配置 → 给「一键写入配置」；已连接 → 收起操作，只显示地址。
// 本程序不下载、不打包 NapCat，只操作它的配置文件与启动/停止。

const STAGE_LABELS = {
  not_installed: '未检测到',
  no_account: '待登录',
  not_configured: '待配置',
  configured_offline: '待连接',
  connected: '已连接',
};

const STAGE_CLASS = {
  not_installed: 'muted',
  no_account: 'warn',
  not_configured: 'warn',
  configured_offline: 'warn',
  connected: 'ok',
};

export function createNapCatPanel({ els, api, setStatus }) {
  // 两个渲染函数各自只拿到一半信息：二维码兜底需要「阶段」+「登录阶段」同时成立
  let view = null;
  let process = null;
  // qrcode.png 可能只有 0 字节或写了一半（就是它刚被创建的那一刻），
  // hasQrcode 只查存在性与 mtime，拦不住。解码出来是空图，<img> 会渲染成破图框。
  // 记住「哪一张坏过」而不是一个布尔：同一张坏图不该每轮轮询弹一下，
  // 但换了一张新图就必须重新给它机会。
  let brokenQrcodeSrc = null;

  async function load() {
    try {
      const next = await api('/api/napcat');
      render(next);
    } catch (error) {
      els.napcatStage.textContent = '检测失败';
      els.napcatStage.className = 'stage-chip muted';
      els.napcatHint.textContent = error.message;
      els.napcatConfigure.hidden = true;
    }
  }

  function render(next) {
    view = next;

    els.napcatStage.textContent = STAGE_LABELS[next.stage] ?? next.stage;
    els.napcatStage.className = `stage-chip ${STAGE_CLASS[next.stage] ?? 'muted'}`;
    els.napcatHint.textContent = next.hint;

    // 只有「已安装 + 有账号 + 还没配」时才给一键按钮：其它状态下点了也没意义
    els.napcatConfigure.hidden = next.stage !== 'not_configured';
    els.napcatConfigure.className = 'primary';
    els.napcatConfigure.textContent =
      next.accounts.length > 1 ? `写入配置（${String(next.accounts.length)} 个账号）` : '一键写入配置';

    // 没装 NapCat 时连「启动」都不该给
    els.napcatStart.hidden = next.stage === 'not_installed';

    // 已连接后把地址收起来，减少噪音；未连接时展开，方便用户复制到 NapCat 里
    els.napcatDetail.hidden = next.stage === 'not_installed';
    els.napcatDetail.open = next.stage !== 'connected';
    els.napcatTarget.textContent = next.targetUrl;

    refreshWebuiLink();
  }

  async function configure() {
    els.napcatConfigure.disabled = true;
    els.napcatConfigure.textContent = '写入中…';
    try {
      const result = await api('/api/napcat/configure', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const failed = result.results.filter((item) => item.error !== null);
      if (failed.length > 0) {
        const detail = failed.map((item) => `${item.qq}（${item.error}）`).join('、');
        setStatus(`部分账号写入失败：${detail}`, true);
      } else {
        setStatus(result.message);
      }
      render(result.status);
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      els.napcatConfigure.disabled = false;
    }
  }

  async function loadProcess() {
    try {
      const status = await api('/api/napcat/process');
      renderProcess(status);

      // 有二维码且还没登录时才去取图，避免每轮都传一遍 base64
      if (status.hasQrcode && status.loginPhase !== 'logged_in') {
        await loadQrcode();
      }
    } catch {
      // 进程接口失败不该打断整个面板刷新
      els.napcatStart.disabled = false;
    }
  }

  function renderProcess(status) {
    process = status;

    const running = status.state === 'running' || status.state === 'starting';

    els.napcatStart.hidden = running;
    els.napcatStop.hidden = !running;
    els.napcatStart.disabled = status.state === 'starting';

    // 日志：有内容才显示折叠区，避免空占位
    const hasLog = status.logTail.length > 0;
    els.napcatLogBox.hidden = !hasLog;
    if (hasLog) els.napcatLog.textContent = status.logTail.join('\n');

    // 进程没在跑时二维码没有意义：NapCat 一停，那张图就是上一轮的残影。
    // 单看 loginPhase 不够 —— 停止后它可能仍停在 waiting_qrcode。
    const showQrcode =
      running && (status.loginPhase === 'waiting_qrcode' || status.loginPhase === 'qrcode_scanned');
    // 图没落盘时只藏图、不藏整块：cache/qrcode.png 的真实路径可能因版本而异，
    // 而且有 5 分钟新鲜度门槛。但「已扫描，请在手机上确认登录」这句提示与图在不在无关，
    // 藏掉整块会把用户唯一的确认提示一起吞掉。
    els.napcatQrcode.hidden = !showQrcode;
    const broken = isQrcodeBroken();
    els.napcatQrcodeImg.hidden = !status.hasQrcode || broken;
    els.napcatQrcodeTip.textContent = qrcodeTipText(status, broken);

    // 提示停止会一并关掉 QQ —— NapCat 会把 QQ 拉成独立进程，
    // 不说清楚的话用户会以为「停止」只是关了面板上的按钮。
    if (running && status.spawnedAuxCount > 0) {
      els.napcatStop.title = `停止会一并关闭 NapCat 拉起的 ${String(status.spawnedAuxCount)} 个进程（含 QQ）`;
    } else {
      els.napcatStop.title = '';
    }

    refreshWebuiLink();
  }

  /**
   * 决定「打开 NapCat WebUI」这条兜底链接是否显示、说什么。
   *
   * 两处都要调：配好但没连上时它是用户改网络配置的入口；等扫码却读不到
   * qrcode.png 时，它是唯一一定能扫码的地方。
   */
  function refreshWebuiLink() {
    const url = webuiUrl();
    const available = url !== null;

    els.napcatWebui.hidden = !available;
    if (url === null) return;

    // 没有二维码可扫的两种情况：图没找到，或者找到了但读不出来。
    // 坏图时 hasQrcode 依然是 true，所以不能只看它。
    // 还必须要求进程在跑：loginPhase 在崩溃后会保留日志里推断出来的值，
    // 此时 NapCat 的 WebUI 端口已经死了，高亮一个必然 ECONNREFUSED 的链接只会误导。
    // 二维码区域用的是同一个判断（running &&），两处必须一致。
    const processRunning =
      process !== null && (process.state === 'running' || process.state === 'starting');
    const fallback =
      processRunning &&
      process.loginPhase === 'waiting_qrcode' &&
      (process.hasQrcode === false || isQrcodeBroken());

    els.napcatWebui.href = url;
    els.napcatWebui.textContent = fallback ? '在 NapCat WebUI 里扫码登录' : '打开 NapCat WebUI';
    els.napcatWebui.className = fallback ? 'napcat-webui primary' : 'napcat-webui';
  }

  /**
   * 能打开的那条 WebUI 地址；没有就 null。
   *
   * 单独抽出来是因为文案也得用同一个判断：如果链接因为缺 webui.json 而隐藏，
   * 提示里就绝不能叫用户去点「上方」那条不存在的链接。
   */
  function webuiUrl() {
    const webui = view === null ? null : view.webui;
    const usable =
      view !== null &&
      view.stage !== 'not_installed' &&
      webui !== null &&
      webui !== undefined &&
      webui.enabled === true &&
      typeof webui.url === 'string' &&
      webui.url !== '';
    return usable ? webui.url : null;
  }

  /** 二维码区域的提示语。四种情况分开写，避免嵌套三元表达式难读。 */
  function qrcodeTipText(status, broken) {
    if (status.loginPhase === 'qrcode_scanned') return '已扫描，请在手机上确认登录';

    const linked = webuiUrl() !== null;
    if (status.hasQrcode && !broken) return '用手机 QQ 扫描上面的二维码';
    if (broken) {
      return linked
        ? '登录二维码读不出来，请用上方「在 NapCat WebUI 里扫码登录」'
        : '登录二维码读不出来，请在 NapCat 的 WebUI 或控制台里扫码登录';
    }
    return linked
      ? '没找到登录二维码（面板只会去猜 cache/qrcode.png 的位置），请用上方「在 NapCat WebUI 里扫码登录」'
      : '没找到登录二维码，请在 NapCat 的 WebUI 或控制台里扫码登录';
  }

  /** 当前这张图是不是坏过。记 src 而不是布尔：同一张坏图不该每轮轮询都闪一下。 */
  function isQrcodeBroken() {
    return (
      brokenQrcodeSrc !== null && brokenQrcodeSrc === els.napcatQrcodeImg.getAttribute('src')
    );
  }

  async function loadQrcode() {
    try {
      const result = await api('/api/napcat/qrcode');
      // 只负责 src。整块与 <img> 的显隐一律由 renderProcess 按阶段决定：
      // 这里写 hidden 会在「停止」之后把已结束进程的二维码重新挂出来。
      els.napcatQrcodeImg.src = result.qrcode;
    } catch {
      // 还没生成二维码：清掉旧图，免得上一次的图留着误导人
      els.napcatQrcodeImg.removeAttribute('src');
    }
  }

  async function control(action) {
    const button = action === 'start' ? els.napcatStart : els.napcatStop;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = action === 'start' ? '启动中…' : '停止中…';
    try {
      const status = await api('/api/napcat/process', {
        method: 'POST',
        body: JSON.stringify({ action }),
      });
      renderProcess(status);
      setStatus(action === 'start' ? 'NapCat 已启动' : 'NapCat 已停止');

      // 启动后要再拉几次状态。
      //
      // 原因：start() 返回时 launcher 可能还在起（state=starting），
      // 而它拉起的 QQ 也要过一会儿才被追踪到。真实 NapCat 的 launcher
      // 是「拉起 QQ 后自己退出」，那一刻 state 会短暂变成 exited，
      // 若只渲染一次，面板就会把「停止」按钮藏起来。
      // 后续的轮询是 15 秒，等它太慢，所以这里自己补几次。
      if (action === 'start') {
        for (const delay of [800, 1500, 2500]) {
          await new Promise((resolve) => setTimeout(resolve, delay));
          try {
            renderProcess(await api('/api/napcat/process'));
          } catch {
            // 补拉失败不重要，轮询还会再来
          }
        }
      }
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  function mount() {
    els.napcatRefresh.addEventListener('click', () => void load());
    els.napcatConfigure.addEventListener('click', () => void configure());
    els.napcatStart.addEventListener('click', () => void control('start'));
    els.napcatStop.addEventListener('click', () => void control('stop'));

    // 空 base64 的 data URL 不会报错，只会渲染成一个破图框。
    els.napcatQrcodeImg.addEventListener('error', () => {
      brokenQrcodeSrc = els.napcatQrcodeImg.getAttribute('src');
      els.napcatQrcodeImg.hidden = true;
      els.napcatQrcodeTip.textContent = qrcodeTipText(
        process === null ? { loginPhase: 'unknown', hasQrcode: false } : process,
        true,
      );
      refreshWebuiLink();
    });

    // 换成一张能用的图了：清掉「坏过」的记录并立即重画。
    // 不重画的话，半张图刚被写完的那一刻，面板会顶着「读不出来」和高亮的 WebUI
    // 按钮一直等到下一轮 15 秒轮询 —— 而 loadProcess 是先渲染、后取图的。
    els.napcatQrcodeImg.addEventListener('load', () => {
      brokenQrcodeSrc = null;
      if (process !== null) renderProcess(process);
    });
  }

  return { load, loadProcess, mount };
}
