/**
 * DSH Host 组合根。插件通过 HTTP 使用 qtaskdo，工具最多写草稿；
 * 正式提交只由带 UI 标记的代理转发，仍需界面和服务端确认。
 */
import { createHttpAccess } from './host/http-credential.js';
import { configOf } from './host/config.js';
import { makeSidecar } from './host/sidecar.js';
import { registerProxy } from './host/proxy.js';
import { registerAgentRoute } from './host/agent-route.js';
import { resolveSessionTarget } from './host/workspace.js';
import { registerTools } from './host/tools.js';

export { Config } from './host/config.js';
export { isAllowedProxyRequest } from './host/proxy.js';
export const name = 'qtaskdo-dsh-plugin';
export const inject = ['tools', 'webServer'];

export function apply(ctx, config) {
  const settings = configOf(config);
  const access = createHttpAccess(ctx, config, settings.baseUrl);
  const cfg = { ...settings, readHttpPassword: access.read };
  const sidecar = makeSidecar(cfg);
  access.installMigration(sidecar.logLine);

  ctx.effect(() => registerProxy(ctx, cfg, sidecar), 'qtaskdo: same-origin API proxy');
  ctx.effect(() => registerAgentRoute(ctx, cfg, sidecar), 'qtaskdo: wake agent to answer');
  ctx.effect(() => () => sidecar.dispose(), 'qtaskdo: sidecar lifecycle');

  // 随 DSH 启动就把服务拉起来，不等用户点面板或调工具。
  // 不这么做的话，「装上就能用」是假的：用户打开面板前 8787 是空的，
  // 面板首屏会先闪一次错误。
  // 用 ensure() 而不是 await：插件加载不能被网络/子进程拖住。
  ctx.effect(() => {
    if (!cfg.autoStart) return () => {};
    void sidecar.ensure().catch((error) => {
      // 启动失败不能让插件加载失败；面板会显示状态和日志。
      const message = error instanceof Error ? error.message : String(error);
      sidecar.logLine(`随宿主启动 sidecar 失败：${message}`);
    });
    return () => {};
  }, 'qtaskdo: start sidecar with the host');

  // 装完就把作业目录注册成工作区，用户不用先点「交给 agent 作答」才看得到分组。
  // 注册失败只记日志：工作区是便利性，不该拦住插件加载。
  const logWorkspaceFailure = (error) => {
    const message = error instanceof Error ? error.message : String(error);
    sidecar.logLine(`注册作业工作区失败：${message}`);
  };
  if (typeof ctx.inject === 'function') {
    // apply() 执行时 workspaceRegistry 未必已经就绪（它是带 init 的 Service），
    // 直接取可能拿到 undefined，于是「装完就有分组」变成永远不成立。
    // ctx.inject 会等服务可用后再跑回调，服务换了还会重跑。
    //
    // 回调参数优先，外层 ctx 兜底：DSH 自己的插件两种写法都有
    // （liveshare 用 `scope.remoteAccess` 属性访问，也用外层 `ctx.get(...)`）。
    // 两个都传进去，workspaceRegistryOf 按顺序试，任一可用即可。
    ctx.inject(['workspaceRegistry'], (scope) => {
      void resolveSessionTarget([scope, ctx], cfg).catch(logWorkspaceFailure);
    });
  } else {
    void resolveSessionTarget(ctx, cfg).catch(logWorkspaceFailure);
  }

  registerTools(ctx, cfg, sidecar);
}
