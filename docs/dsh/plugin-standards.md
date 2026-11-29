# DSH 插件开发规范

适用版本：DeepSeek Harness **`0.2.2-rc.3`**。这是按[同版官方文档][dsh-doc]整理的开发速查，不是上游原文；升级 DSH 后，先用目标版本的 `dsh-doc` 和服务契约复核，再沿用本文。qtaskdo 的实际符合情况见[插件审查](qtaskdo-review.md)。

## 1. 包与入口

- 在工作区编写一个 npm bundle。`package.json` 的 `dsh.bundle.patch` 指向包内的 `cordis.patch.yml`；patch 用 `insert` 声明 Cordis 插件行，`name` 指向可解析的包入口，`id` 在配置中唯一。Bundle 的 patch 和用户 profile 的 patch 是两份不同的文件。
- Host 使用 ESM，通过 `exports["."]` 暴露入口。入口选择命名导出 `apply(ctx, config)`（可声明 `inject`、`Config`）或默认导出服务类，不混用。
- 有 Web UI 时增加 `exports["./client"]` 和 `dsh.client`（`platform`、`immediately`、`inject`）。通过 `dsh.client.inject` 声明加载顺序不代表允许导入内部 Client 包。发布前确认入口、patch、locale、图标及所有运行资源都在实际包清单中。

依据：[Host 插件][host]、[UI 插件][ui]。

## 2. Host：生命周期、工具与配置

- 在 `apply` 里注册资源；用 `ctx.effect`、`ctx.on` 或 API 自带的作用域绑定清理路由、监听器、计时器和子进程。关闭、重载和配置更新时应验证旧资源已释放。需要的服务通过 `inject` 声明；有条件挂接的服务可用 `ctx.inject`，避免服务尚未就绪时崩溃。
- 工具声明有明确的参数约束和用途；`execute` 返回值须符合 `output.schema`，同时提供 `output.render`。约束失败要给出可操作的错误。`0.2.2-rc.3` 的 `ctx.tools.register()` 自身绑定调用方作用域并返回注销函数；不要再注册第二次，也不要把每个调用都要求套一层空 effect。
- 普通配置用 `Config` 声明。插件运行时需要保存自己的普通配置时，用 `ctx.get('configEditor').edit(ctx.fiber.entry, change)`，由编辑器校验并保留其他配置行；不要自行定位或改写 profile 的 `cordis.patch.yml`。普通配置更新会重新激活插件；确需原地更新的字段可声明 `.volatile()`，通过 `.get()` 读取。
- 插件管理的密码、Token 不进入普通配置。通过 `credentials` 服务的 `modifyRecord()` 存储，按该服务的键契约读取；不把密钥写入默认 patch、日志或 Client 响应。

依据：[配置与密钥][config]、[工具设计][tools]、[工具注册实现][tools-source]。

## 3. Client：Slot、文案与主题

- 浏览器产物调用 `window.__ModuleLoader__.load({ id, factory })`，`id` 等于包名。从宿主模块表加载 React，不重复打包 React，不引用 `@deepseek-ai/dsh-client-*` 等 Harness Client 内部模块。Factory 保持无副作用；全局资源在 `apply` 注册且可释放。
- 先选已有空间的 Slot，再用 `ctx.slots.inject(ownerKey, () => ctx.slots.register(...))` 注册 React 组件。通过 Slot props 读宿主状态；不另挂应用根节点、不改其他插件 DOM、不在 iframe 中装载 Host 页面。
- 按钮、标签、状态提示等插件提供的可见文案统一走 `ctx.locale.register()` / `ctx.locale.bind()`；双语验证时区分插件文案与用户数据（例如作业题目）。
- 容器和控件只用宿主的 `--dsw-alias-*` 主题 token；字面颜色仅用于图稿。用目标版本的 `Theme` 查询结果选 token，不沿用未经确认的旧名字。参照同类原生页面的间距、字号和控件交互。

依据：[UI 插件][ui]、[官方实践][practices]。

## 4. 展示资源

- `locale/en.json` 和支持语言的 locale 提供真实的 `meta.title`、`meta.description`，同时导出 `./locale/*.json`。说明在哪里打开、做什么、会读写哪些数据、关闭插件会怎样。英文标签使用句首大小写。
- 图标用包根相对路径的 `icon` 或 `./icon` 导出。范围限定在包内，支持 SVG、PNG、JPEG、WebP，最多 256 KiB。使用原创或许可允许分发的素材；SVG 不包含脚本、事件处理器、`<style>`、动画、`<image>`、`foreignObject` 或依赖系统字体的 `<text>`。
- 不要求提供功能预览图。不设 `meta.detail` 时详情回退到 README；若声明该字段，则必须打包其指向的包内 Markdown 和所引用的图片。详情只放一张功能图，使用说明留在 `meta.description`；无效路径不会回退到 README。

依据：[展示元数据][host]、[详情页][details]、[图稿][artwork]。

## 5. 安装与验收

1. 有 `cordis_inspect_list` / `cordis_inspect_query` 时，先核对目标版本的服务、Slot、Theme 与 Config；没有时读对应包的 README 和源码，记录尚未做 live 检查。
2. 安装前检查 JS 语法、manifest、patch、locale、图标及包清单。官方流程用 `plugin_manager` 的 `install_bundle`；缺少工具时，桌面从 **Plugins → Add plugin** 安装。由 DSH 管理安装和启停，不用手改 profile 或在 profile 中直接运行包管理器。
3. 本仓库发行 qtaskdo 时用 `npm pack` 生成 tarball，避免链接开发工作区。若安装入口不接受本地 tarball，使用该入口支持的已发布包地址；不要把另一个 profile 的 CLI 命令当作当前桌面安装已成功。
4. 安装后读取 `application` 和 `warnings`；显示 `applied` 后，在新会话实际调用工具或检查 live Slot，测试禁用和重新启用的清理行为。UI 在已连接的真实宿主中检查明暗主题、语言、滚轮与窄宽布局，确认无 `slot entry crashed`。新插件或 UX 变更还须检查功能可发现性、主流程和反馈。
5. 静态、单元、集成和真实宿主验证分别记录。假 ctx 或组件测试能定位回归，不能代替真实 Slot 和渲染验收。

依据：[插件开发流程][development]、[验收规范][verification]。

[dsh-doc]: https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc
[host]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc/references/host-plugin.md
[ui]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc/references/ui-plugin.md
[config]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc/references/configuration.md
[tools]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc/references/tool-design.md
[tools-source]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/core/tools/src/index.ts
[practices]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc/references/practices.md
[details]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc/references/plugin-details.md
[artwork]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc/references/artwork.md
[development]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc/references/plugin-development.md
[verification]: https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/preset/agent-preset/skills/dsh-doc/references/verification.md
