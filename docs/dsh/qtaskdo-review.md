# qtaskdo DSH 插件合规审查

审查基线：`qtaskdo-dsh-plugin@0.3.1` 工作区，对照 [DSH `0.2.2-rc.3`][release] 的[插件开发规范](plugin-standards.md)。2026-11-24 首次审查发现五项偏差；2026-11-25 已修正并补了回归。**以下是源码、测试及发行包结论，不是对用户当前安装版本的认证。**

| 边界 | 当前实现与证据 |
| --- | --- |
| Bundle | [清单](../../dsh-plugin/package.json)声明 Host、Client、patch、双语元数据、图标、`host/` 及内嵌 runtime。[安装夹具](../../dsh-plugin/test/installed-host.mjs)以 tarball 离线安装，验证相对导入不会退回开发目录。没有 `meta.detail` 时回退 README 是规范允许的。 |
| Host 生命周期 | [`apply`](../../dsh-plugin/index.js)负责 Cordis 接线。路由和 sidecar 绑定 effect，工具注册本身在[该版 DSH][tools-source]中绑定调用方作用域。[进程管理](../../dsh-plugin/host/sidecar.js)合并并发冷启动；卸载后未完成的探测不能再拉起服务。 |
| HTTP 密钥 | 普通 [Config](../../dsh-plugin/host/config.js) 和默认 [patch](../../dsh-plugin/cordis.patch.yml) 均不收密码。[旧值迁移](../../dsh-plugin/host/http-credential.js)按实例和目标地址使用 DSH 凭据记录，独立读回后才通过配置编辑器移除旧行明文；缺服务、冲突、继承或配置已变化时保留旧值并给脱敏提示。`QTASKDO_HTTP_PASSWORD` 是外部部署入口，不是学习通账号密码。 |
| Client、语言与主题 | [Client 工厂](../../dsh-plugin/client.js)从宿主取 React，通过 Slot 的 locale 翻译函数渲染控件及反馈，保留原始题干、课程名和上游消息。控件色使用该版宿主的语义 token。源码与[组件测试](../../dsh-plugin/test/client.test.mjs)覆盖双语、作业切换与确认，不代替实际明暗主题渲染检查。 |
| 安装与展示 | [安装说明](../../dsh-plugin/README.md#安装)区分桌面和 CLI 管理的 profile，`pack:local` 只打包，不修改桌面。[中文元数据](../../dsh-plugin/locale/zh.json)和[英文元数据](../../dsh-plugin/locale/en.json)指向各自的真实侧栏名，并说明禁用只停止插件自己启动的服务。 |
| 操作边界 | [代理](../../dsh-plugin/host/proxy.js)与 sidecar 保留正式提交确认门；[工具集](../../dsh-plugin/host/tools.js)没有正式提交工具。无法确定提交结果时，面板提示去学习通核验，不能把未知当成功或直接重试。 |

## 更新后的手动验收

这是本项目的维护要求，不是 DSH 上游对所有插件的要求。每次更新后，维护者负责重启/重载受影响的服务以便测试，或亲自走完受影响的流程；只制作 tarball、只看到进程启动或只跑组件测试，都不算桌面手测。

- 确认目标 DSH 实际加载的插件版本。需要重启时，使用桌面支持的正常退出/重开或重载，不强杀有任务的会话。
- 在真实 DSH 的「作业」面板用滚轮上下滚动，切换「仅未完成 / 全部」并核对列表，打开已有的作业详情、关闭再打开。涉及主题或语言时，分别检查明/暗、中文/英文；测试后恢复原选项。
- 优先在隔离的桌面实例用测试数据。在日常实例只做不影响作业的查看操作；不为验收触发真实草稿、正式提交或旧密码迁移。
- 记录宿主/插件版本、通过项、未执行项及原因；界面真机、自动回归和打包验收分别记录。

## 怎么复测

1. 根目录运行 `npm run check`；插件目录运行 `npm test`。假上游和临时安装目录是测试边界，不得使用真实帐号、数据目录或 8787。
2. 改了 `src/` 或独立 Web 面板后运行 `npm --prefix dsh-plugin run prepare-runtime`；在插件目录执行 `npm pack`，在干净目录装入产物验证 Host 和内嵌服务可启动。
3. 真实 DSH 验收仍单列：在目标版本安装该 tarball，检查 `application`/`warnings`、Slot、明暗主题、双语、长列表滚轮、详情的关闭/重开。旧版密钥迁移应在专用测试 profile 演练，不在用户的日常 profile 试写。普通浏览器和组件替身均不能替代此步骤。

[release]: https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.3
[tools-source]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/core/tools/src/index.ts#L122-L152
