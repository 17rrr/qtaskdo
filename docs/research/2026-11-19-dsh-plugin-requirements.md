# DSH 插件：要求与实现

> 日期：2026-11-19（Asia/Shanghai）
> 依据：本机运行中的 DSH Desktop **0.2.2-rc.3**（`D:\dsh\DeepSeek Harness.exe`），内置 `dsh-doc` skill（`app.asar` 内 `dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/`）；本仓库 `dsh-plugin@0.3.0` 的实际代码与测试。
> 一句话结论：**DSH 插件 = 一个 npm 包 + 一份 `cordis.patch.yml`；Host 入口用 `apply(ctx, config)` 注册资源，Client 入口用 `window.__ModuleLoader__` 往 slot 里挂 React 组件，MCP 连接只需配置行。硬性要求不多，真正决定成败的是生命周期、主题/本地化、安装形态和“装完是否真的能跑”。**

---

## 0. 先分清三个词

| 词 | 含义 | 在本机的位置 |
|---|---|---|
| **profile** | 一套用户配置层，决定装哪些 bundle、各插件行是否启用 | `C:\Users\ssqqrr\.dsh\profiles\desktop\` |
| **bundle** | 一个 npm 包，`package.json` 里声明 `dsh.bundle.patch`；安装单位 | profile 的 `node_modules/<包名>` |
| **plugin row** | patch 里的一行，`id` + `name`（包名）+ 可选 `config` | 由 bundle 的 patch 插入，最终合成到 profile |

一个 bundle 可以同时是 Host 插件、Client 插件，也可以只做 MCP 配置；**形态不互斥**。qtaskdo 用的是“Host + Client + 自带 sidecar”的混合形态。

---

## 1. 硬性要求

### 1.1 包清单（package.json）

最小 Host-only bundle：

```json
{
  "name": "@local/my-plugin",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./index.js" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

带 Web UI 时增加：

```json
{
  "exports": {
    ".": "./index.js",
    "./client": "./client.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "files": ["index.js", "client.js", "cordis.patch.yml", "locale/*.json", "icon.svg"],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "immediately": true, "inject": [] }
  }
}
```

要求与注意点：

- `name` 必须唯一；`version` 必填。
- `type: "module"`：官方模板的 Host/Client 入口都是 ESM。
- `exports`：
  - `"."` → Host 入口；
  - `"./client"` → 浏览器入口（有 UI 时）；
  - `"./locale/*.json"` 与 `"./icon"` → Plugin Manager / Settings **不激活插件**也要读取展示信息；
  - 已有运行时导出不要删。
- `files`：必须包含 patch、locale、icon、detail 文档目录和**所有运行文件**。打包/发布后要核对实际 tarball 内容；**本地目录安装是 link，`files` 不会过滤链接目录**。
- `dsh.bundle.patch`：指向 YAML 补丁文件。
- `dsh.client`（仅 UI）：`platform: "web"`、`immediately: true`、`inject: [...]`。`inject` 只用于**激活排序**，不是模块依赖；不要把它当 import。
- `dsh.client.external`：非 baseline 的浏览器运行时 import 要在这里声明。
- `private: true` 只影响 npm 发布，不影响本地安装。

### 1.2 cordis.patch.yml

顶层是数组，用 `insert` 追加行：

```yaml
- insert:
    - id: my-plugin
      name: '@local/my-plugin'
      config: {}
```

Loader 方言（必须按这个语义写）：

- `insert: [rows]` 追加；如果 `id` 指向已有的 `group: true` 行，则追加到该组的 `config` 列表里。
- 带 `id`、不带 `insert` 的补丁是**覆盖**已有行：提供的字段替换原字段；**`config` 是整体替换，不是深合并**。覆盖时必须把该行需要的字段全部重述。
- 非 `insert` 且没有非空 `id`、或目标行不存在的补丁：告警并跳过。
- 一行可用字段：`id`、`name`（包名/说明符；相对路径以 patch 文件所在目录为锚点）、`config`、`disabled`、`inject`、`intercept`、`isolate`。
- `disabled` 可以是布尔值、`null` 或 `!!js` 表达式；`!!js` 是 Loader 表达式，不是 `!js`。
- `group: true` + `name: cordis:group` 让 `config` 成为嵌套行列表；`cordis:include` 从 `config.path` 加载 YAML/JSON 行列表。
- 包名和 row id 都要唯一、可识别；不要用模板里未改的占位名。

### 1.3 Host 入口

`index.js` 二选一，**不要混用**：

```js
// 形态 A
export function apply(ctx, config) {}
export const inject = ['tools']        // 可选：必需服务
export const Config = z.object({...})  // 可选：Schemastery 配置 schema

// 形态 B
export default class MyService { ... } // 默认导出 service class
```

要求：

- **所有资源都在 `apply` 内用 `ctx.effect` / `ctx.on` 注册，并返回 cleanup。** 插件卸载、profile patch 变化、agent 销毁时，对应 context 上的注册会被移除。
- `inject` 声明**必需**服务：服务未就绪时插件不激活。可选服务用 `ctx.inject([...], cb)` 或 `ctx.get('service')` 读取，避免在缺少该服务的 profile 里直接抛错。
- 声明 `Config` 后，Loader 会在激活时用它对 row 的 `config` 做校验并填默认值。写已安装插件的配置前，先从 `Config.listConfigs` 读 schema（或读包 README/源码）。
- `.volatile()` 字段原地更新，用 `config.field.get()` 读取；普通字段修改会重启插件，让 `apply` 重建状态。
- 不要把“用户配置”写回 profile 的 `cordis.patch.yml`；需要持久化自己的配置时用 `ctx.fiber.entry` + `ctx.get('configEditor').edit(...)`。密钥用 `ctx.credentials.modifyRecord()`，不要写进配置。

### 1.4 Client / UI 入口

`client.js` 的固定形态：

```js
window.__ModuleLoader__.load({
  id: 'my-plugin',            // 必须等于包名
  factory(require) {
    const React = require('react');
    return {
      inject: ['slots'],      // 可选：locale 等
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'my-decoration',
            order: 5,
          }, () => React.createElement('div', null, 'hello')));
      },
    };
  },
});
```

要求：

- factory 的 `id` **等于包名**；React 从浏览器模块表拿，不要重复安装 React、不要 CDN/UMD。
- factory 本身保持无副作用；样式、定时器、监听器在 `apply` 里用 `ctx.effect` / `ctx.on` 注册并返回 cleanup。
- 通过 slot 贡献 UI：`ctx.slots.inject(ownerKey, () => ctx.slots.register(...))`。不要替换 app root、不要向 `document.body` 追加第二个应用、不要写组件之外的 DOM。
- **不要 `require('@deepseek-ai/dsh-client-ui-primitives')` 或加载其他 Harness Client 包**。复制宿主组件的 markup/CSS/行为时，类名加自己的前缀，只保留 `--dsw-alias-*` 主题 token。
- 容器和控件用主题 token；字面色只用于 artwork。不要自己管理明暗主题。
- 可见文案走 Client locale 服务（`ctx.locale.register` / `ctx.locale.bind`）。
- 不要用 iframe 嵌一个 Host 提供的 HTML 页面来冒充面板：iframe 拿不到宿主主题 token、明暗切换和 `ctx.locale`。
- 组件抛错会让该 slot entry 变空白，控制台出现 `slot entry crashed in '<slot>'`；验证时一定要看控制台。

### 1.5 展示资源：locale、detail、icon

**locale**：

```json
{
  "meta": {
    "title": "My plugin",
    "description": "What it does and how to use it.",
    "detail": "docs/DETAIL.md"
  }
}
```

- `meta.title` / `meta.description` 写在 `locale/en.json`，用户语言再加一份（如 `locale/zh.json`）；英文标题用 sentence case（只首字母和专有名词大写）。
- `meta.description` 要说明功能、用法、关键限制（额外模型请求、数据读写、关闭插件后的变化）；不要只写一句模板文案。
- `meta.detail` **可选**：只在需要“一张功能图”的详情页时声明。指向包内、用 `/`、以 `.md`/`.markdown` 结尾的文档；文档只放一行图片；`files` 要包含 `docs`。没有 `meta.detail` 时详情页回退到包 README。
- detail 文档超过 `pluginManager.detailMaxBytes`（默认 1 MiB）、文件缺失或格式错误会显示失败和 Retry，不会回退 README。
- 图片放在文档旁边；每个 bundle 零或一张功能图；语言变体是替代，不是画廊。SVG 建议 `width="640" height="300" viewBox="0 0 640 300"`，不要字体/远程资源/脚本/动画/`foreignObject`；单图上限 `pluginManager.detailImageMaxBytes`（默认 5 MiB）。

**icon**：

- 支持 SVG/PNG/JPEG/WebP，**≤ 256 KiB**，必须在包目录内；绝对路径、URL、指向包外的符号链接会被拒绝。
- 包根插件可在 `package.json` 顶层写 `icon`，优先级高于 `./icon`；子路径插件（如 `my-plugins/search`）不是包，用 `./search/icon`。
- SVG 要自包含：本地且唯一命名的 gradient/mask/clip；不要脚本、事件处理器、`<style>`、动画、`<image>`、`foreignObject`；文字转路径。
- 图标是“行内小图”，不是卡片：`36×36` viewBox，主体 18–22 单位，不要自己画背景/圆角卡片。
- 缺字段会回退到 `package.json` 的 `name`/`description` 和默认图；格式错误会产生 diagnostic 并保留有效文本。

### 1.6 配置与凭据

- 插件自己的配置持久化：`ctx.fiber.entry` + `ctx.get('configEditor').edit(entry, current => ({ ...current, field: value }))`。editor 会保留其他插件行、校验候选值、串行化写入，并拒绝被更高层覆盖的值。
- 不要读/过滤/重写 profile 的 `cordis.patch.yml`，也不要从包目录向上找它。
- 密钥（登录 token、绑定流程得到的凭据）用 `ctx.credentials.modifyRecord()` 记录；在 `inject` 里声明 `credentials` 或用 `ctx.get('credentials')`，不要写进普通配置。
- 可调参数放进 `Config`，让用户在 `cordis.patch.yml` 里改；用户的 patch 层不会被插件升级覆盖。

### 1.7 安装、启停与升级

- 用 `plugin_manager` 的 `install_bundle` 安装；**不要**手写 profile 的 `package.json`/`cordis.patch.yml`，也不要在 profile 目录里跑 pnpm。
- `install_bundle` 的包安装可以执行 build scripts；只有用户明确批准 pending builds 后，才能传 `approvedBuilds`。
- 没有 `plugin_manager` 工具时：把 bundle 写完放在 workspace，告诉用户 **Plugins → Add plugin** 安装本地目录。
- 安装后看返回的 `application` 与 `warnings`，不要用日志/进程列表/页面 boot payload 判断是否生效：
  - `applied`：已生效；
  - `cancelled`：被取消；
  - `overridden`：更高优先层覆盖；
  - `restart-required`：改动尚未生效；
  - `failed`：需要诊断。
- 新装 bundle 可能通过 HMR 激活；**替换已安装包需要重启**才能加载新的 JS module generation。不要因为 slot id 没变就认为浏览器代码已更新。
- 本地目录安装是 **link**，装出来指向你的开发目录；`files` 不过滤链接目录，依赖解析按 realpath 走。要给别人用或要可靠的依赖解析，装**打包产物**（`npm pack` 出的 tarball / registry / git URL）。
- 安装新包不等于 Host 已激活；用 `cordis_inspect_query`（无审批）确认新 row，而不是只看 `list_plugins`。

### 1.8 MCP 配置型 bundle（最轻形态）

只需要 `package.json` + `cordis.patch.yml`，不需要 Host/Client 入口：

```yaml
- insert:
    - id: demo-mcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: demo
        transport: streamable-http
        url: http://127.0.0.1:3000/mcp
        failOnStartupError: true
```

- stdio：`transport: stdio` + `command`，可选 `args`、`env`、`cwd`。
- 工具命名：`mcp__<serverName>__<tool>`。
- 环境凭据会被清理；用 Loader 的 `!!js` 引用已有凭据，不要把 secret 复制进对话文本。
- 失败时修同一个 bundle，不要新建重复 bundle。

---

## 2. 运行时契约（不是清单，但决定插件能否长期工作）

这些规则来自 Harness 机制，官方文档明确要求；实现前应把用到的 Service 方法、Event 名和 dispatch mode 用 `cordis_inspect_query` 或包 README/源码确认。

### 2.1 生命周期

- **注册即 effect**：插件卸载、agent 销毁、slot 折叠、profile patch 变化，都会移除对应 context 上的注册。要选对 owning context。
- 在别的 context（如 `agent.ctx`）上注册时有两个 owner：把它的 disposer 也放进插件自己的 effect，任一方 teardown 都能清掉。
- 定时器在创建它的 effect 里清理；`agent.inject()` 不唤醒 agent，`agent.followup()` 才唤醒。

### 2.2 状态与事件

- **Session log 是唯一事实来源**：模型看到的东西必须能从已提交的 session events 重建。插件内存只是派生缓存。
- 不要用新的 `type` 追加 session events：未知事件只有在 envelope 带 `ignorable: true` 时才可读，而 live `Session.append()` 设不了这个标记，Session 会拒绝重开。`appendPluginRecord()` 是给 DSH 实验包用的，不适用于第三方插件。
- 每个 session 的派生状态用 `ctx.sessionProjections`，不要订阅 `session/event` 全量重扫。`apply(state, event)` 必须是纯同步函数；忽略的事件返回同一引用。`stateVersion` 在字段/fold 语义变化时递增。
- 等 `turn/end`、`assistant/message`、`tool/result` 这类持久事件；实时 token 用 `agent/assistant-stream`；不要轮询 `agent/status`。

### 2.3 扩展点强弱

从弱到强：

1. `ctx.tools.restrict()`：只能移除工具；
2. `ctx.tools.guard()`：只能拒绝；
3. waterfall listener：能改写，但依赖注册顺序；
4. `system-prompt/assemble`：替换整个装配。

能用的最弱机制就是最好的。不拥有决策的 waterfall listener 必须 `return next()`；改写 `agent/pre-step` 决策时要展开（`{ ...decision, messages }`）保留 `startsRequestSeries` 等字段。给 prompt 加文本用 `ctx.systemPrompt.section()`；给单 agent 加上下文用 `agent.inject()`。

### 2.4 UI

- 页面/面板必须是 slot 里的 React 组件，不要 iframe。
- 只用 `--dsw-alias-*` 主题 token；字面色只用于 artwork。
- 不要加载 Harness Client 包；复制宿主组件时改类名前缀、保留 token 引用、保留用户依赖的行为（Modal focus/Escape、`role="switch"` + `aria-checked`、Tooltip 位置）。
- 通过 slot 贡献；读 session 数据用 slot props 的 selector hook，订阅最小切片。
- 需要由 session 派生的值给 Client 时，在 Host projection 上声明 `wire.view`，Client 不自己 fold session events。

---

## 3. 从零实现一个插件的步骤

1. **定形态**：只需要 agent 工具 → Host 插件；需要 Web 面板 → Host + Client；只是接一个 MCP server → 配置型 bundle；需要改 agent 能力组合 → agent preset（另一套声明，见 `references/compositions.md`）。
2. **查 API**：有 `cordis_inspect_list` / `cordis_inspect_query` 就先列 provider，再查目标 Service/Event/Config/Slots/Theme；没有就按包 README + `src`/`lib` 源码确认，并在报告里注明“未做 live 注册检查”。
3. **建目录**：`package.json` + `cordis.patch.yml`；Host 加 `index.js`；UI 加 `client.js`；再加 `locale/en.json`、`locale/zh.json`、`icon.svg`。
4. **写 Host**：`apply` 里用 `ctx.effect` 注册工具/路由/监听器；参数 schema 写清楚；`execute` 返回 `output.schema` 声明的值；所有失败带可操作的原因。
5. **写 Client**：`__ModuleLoader__.load` + factory；slot 选一个**已经分配好空间**的位置；文案走 locale；样式只用 token；组件抛错要能被控制台发现。
6. **静态检查**：`node --check index.js client.js`；JSON/YAML 能解析；`npm pack --dry-run` 看实际文件列表。
7. **装**：`plugin_manager` `install_bundle`（绝对路径）；没有该工具就让用户用 **Plugins → Add plugin**。不要手改 profile。
8. **验证**：读 `application`/`warnings`；在新会话里实际调用工具；检查 live slot、控制台无 `slot entry crashed`；明暗主题各看一遍；跑一次 UX review（发现性、主流程、反馈、视觉一致性）。
9. **报告**：位置、验证状态、未验证项、展示资源例外原因；不要用 mock 截图冒充验证。

---

## 4. 本仓库实例：qtaskdo 插件（0.3.0）

### 4.1 文件与形态

| 文件 | 角色 |
|---|---|
| `dsh-plugin/package.json` | bundle 清单：`dsh.bundle.patch`、`dsh.client`、exports/files、icon |
| `dsh-plugin/cordis.patch.yml` | 插入一行 `qtaskdo-dsh-plugin`，带默认 config |
| `dsh-plugin/index.js` | Host：5 个工具、同源代理、唤醒 agent、sidecar 生命周期、工作区注册 |
| `dsh-plugin/client.js` | Client：左侧栏「作业」面板 + 作业详情 |
| `dsh-plugin/runtime/` | 预编译的 qtaskdo 服务代码（sidecar），随包提交 |
| `dsh-plugin/locale/{zh,en}.json` | `meta.title` / `meta.description` |
| `dsh-plugin/icon.svg` | 插件图标 |
| `dsh-plugin/test/*.test.mjs` | 用假 ctx 测代理白名单、sidecar 自愈、会话创建等 |

它同时是 Host 插件、Client 插件，并自带一个独立进程（sidecar）。这对应官方说的“形态不互斥”。

### 4.2 Host 侧怎么实现的

**入口与依赖**：`index.js:37` 声明 `inject = ['tools', 'webServer']`；`index.js:84-97` 用 Schemastery 声明 `Config`（baseUrl、autoStart、requestTimeoutMs、httpPassword、workspaceId、agentPreset、homeworkDir、dataDir、runtimeDir）。因为插件可能以符号链接安装，schemastery 通过 `createRequire` 锚定 profile 目录加载；拿不到就不导出 `Config`，插件照常工作，只是设置页没有表单——**降级而不是崩溃**（`index.js:47-76`）。

**agent 工具**：`index.js:922-939` 用 raw registration 形态构造 `{ name, description, parameters, output, execute, timeoutMs }`；`parameters` 是完整 JSON Schema，`output.schema` 是 string，`render` 转成 `[{type:'text', text}]`。工具在 `index.js:1083-1138` 注册：

| 工具 | 作用 |
|---|---|
| `qtaskdo_status` | 是否在线、登录状态、账号来源、sidecar 状态 |
| `qtaskdo_list_assignments` | 列作业（默认 pending，limit 上限 200） |
| `qtaskdo_get_questions` | 只读取题，不调模型、不写学习通 |
| `qtaskdo_sync` | 立即触发一轮同步 |
| `qtaskdo_save_draft` | 答案保存为学习通草稿（`confirm: true`） |

**同源代理**：Client 页面不能跨源 fetch 8787，所以 Host 在 `ctx.webServer.register({ kind: 'prefix', path: '/qtaskdo-plugin/api' })` 上转发到 qtaskdo（`index.js:982-1028`）。白名单分级在 `index.js:951-980`：

- 只读 GET 不需要标记；
- `sync`、批量、`PATCH`、`DELETE`、`settings` 需要 `x-qtaskdo-ui: 1`；
- `submit` 需要该标记；跨站表单发不出自定义头，所以标记等价于“请求确实来自本应用界面”。

**唤醒 agent**：`/qtaskdo-plugin/agent`（`index.js:576-742`）先取题，再用 `ctx.get('sessionController')` 的 `create({ workspaceId | cwd, agentPreset? })` + `prompt({ requestId, sessionId, mode: 'queue', content })` 新建会话并投喂 prompt。走 `sessionController` 而不是 `ctx.agents.create`：会话出现在 GUI 列表里，owner 是 controller 的 fiber，插件卸载不会连带销毁用户会话。必须真的发一条 prompt，否则 blank 会话在列表里不可见。

**工作区**：`index.js:798-908` 通过 `ctx.inject(['workspaceRegistry'], scope => ...)` 等服务就绪后调用 `workspaceRegistry.create(dir, '作业')`；`create` 对同一路径幂等。三级兜底：自己的「作业」工作区 → DSH 默认工作区 → `cwd`，目标是永不掉进 Ungrouped。取服务时同时尝试 `ctx.get(name)` 和属性访问，兼容不同加载路径（`workspaceRegistryOf`，`index.js:808-827`）。

**sidecar 生命周期**：`index.js:319-562`。要点：

- 先 `probe()` `/api/status`；在跑就复用，只停止自己启动的进程；
- 不在跑就 `spawn`；并发请求只允许一个 spawn；
- 崩溃后按 1s/2s/4s/8s/30s 退避，最多 5 次；
- 端口不通但进程还在（例如卡在验证码页）就杀掉重来；
- 输出写 `<dataDir>/sidecar.log`，超过 2 MiB 滚动为 `.1`；启动超时把最近几行贴进错误；
- 显式 `dispose()` 后不再自动重启。

**用哪个 Node**：`resolveNodeRunner()`（`index.js:307-317`）优先 `QTASKDO_NODE`，其次宿主 Electron 运行时（`process.execPath` + `ELECTRON_RUN_AS_NODE=1`），最后 PATH 的 `node`。这样“只装 DSH、没装 Node”的机器也能跑。

**目录选择**（每一条都是踩过的坑）：

- `cwd` 用**数据目录**，不用插件包：Windows 上进程当前目录会锁住目录，pnpm 升级替换包时 `rename` 会 `EPERM`（`index.js:388-392`）。
- 数据目录默认 `DSH_HOME/storages/qtaskdo`，**不能放插件包**：升级会整个替换包目录（`index.js:220-224`）。
- 作业会话目录默认 `<插件目录>/homework`，并在里面放一个**空 `.git` 目录**当项目根标记。DSH 从 cwd 向上找 `.git`，把根到 cwd 的 `AGENTS.md`/`CLAUDE.md` 全读进上下文；没有标记时 agent 会读到开发者仓库的指令，把自己当仓库维护者（`index.js:750-796`）。
- `homeworkDir` 默认在包内，**升级会清空作业产物**；要保留就配到包外（README 已明确警告）。

**启动即工作**：`apply` 里除了注册路由/工具，还用 `ctx.effect` 在宿主启动时就 `void sidecar.ensure()`（失败只记日志，不让插件加载失败），并在 `ctx.inject(['workspaceRegistry'])` 回调里注册工作区（`index.js:1030-1071`）。这样用户打开面板前 8787 已经在跑，左侧栏也已经出现「作业」分组。

### 4.3 Client 侧怎么实现的

`client.js:8-627`：

- `window.__ModuleLoader__.load({ id: 'qtaskdo-dsh-plugin', factory(require) { ... } })`，id 与包名一致；
- 只 `require('react')`，不加载任何 Harness Client 包；
- 返回 `{ name, inject: ['slots', 'locale'], apply(ctx) { ... } }`；
- `ctx.locale.register('qtaskdo', { zh, en })`，`ctx.locale.bind('qtaskdo')`；
- `ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name, id: 'qtaskdo', order: 40, label }, QtaskdoIcon))`；
- `ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'qtaskdo' }, QtaskdoPage))`；
- 布局、文本、边框用 `--dsw-alias-*` token 并带字面 fallback；危险/成功/警告状态用了少量字面色（与官方“字面色只用于 artwork”的要求有偏差，主题切换时这些状态色不会跟随）；
- 没有 DOM 外写、没有 iframe；
- 面板请求走同源 `/qtaskdo-plugin/api`，写操作带 `x-qtaskdo-ui: 1`。

### 4.4 打包与安装

**为什么 `runtime/` 要预编译**：插件装在 profile 的 `node_modules` 下，Node 禁止在 `node_modules` 里做 TypeScript 类型剥离（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）。`scripts/prepare-runtime.mjs` 用 tsc 编译 `../../src` 到 `runtime/src`，复制 `public/`，写一个最小 `runtime/package.json`，删掉 `*.test.js`，然后随包提交。改 `src/` 后要重新生成并一起提交，否则“装得上、永远起不来”。

**为什么不能指向本地目录安装**：`dsh plugin add <本地目录>` 装出来是符号链接，指向开发目录；依赖解析按 realpath 走，插件内 `import '@deepseek-ai/*'` 会 `ERR_MODULE_NOT_FOUND`，作业目录会落回源码树，别人也拿不到。正确做法是 `npm pack` 出规范 tarball，再装 tarball / registry / git URL。手工 `tar -czf` 会丢掉 `package/` 根前缀，导致 `locale/` 扁平化，必须用 `npm pack`。

**升级语义**：pnpm 升级是整个替换包目录；`homework/` 产物会没（除非配到包外）；数据目录本来就在包外，不受影响。

### 4.5 边界与已知缺口

- 插件**没有 agent 的正式提交工具**：`POST .../submit` 只存在于 UI 代理白名单，且要求 `x-qtaskdo-ui: 1`；qtaskdo 服务端还要求 `confirm: true`；界面还要在「正式提交」后再点「确认提交」。
- **这个门在插件代理层，不在 sidecar 层。** qtaskdo 自己的 8787 若被同机其他进程直接访问，`src/web/api.ts:491` 只校验 `confirm === true`，不校验 `x-qtaskdo-ui`（该头只在 Host 代理 `index.js:951-980` 里检查）；所以“正式提交只能人工”是插件使用路径上的保证，不是 sidecar 的强制边界。要做强保证，应该把同样的门加在 qtaskdo 的 `submit`/`DELETE`/`batch` 路由上。
- 作业会话默认用完整工具集（`agentPreset` 为空），因为实验作业需要真的操作电脑；代价是 agent 可能“过度研究”。这靠 prompt 约束，不靠砍工具。

---

## 5. 验证清单

**静态**

- [ ] `node --check index.js client.js`
- [ ] `package.json`、`cordis.patch.yml`、locale JSON 可解析
- [ ] `npm pack --dry-run`：patch、locale、icon、runtime、docs 都在
- [ ] icon 是有效图片、≤256 KiB、在包内；SVG 无脚本/`<style>`/`<text>`/`foreignObject`
- [ ] `locale/en.json` 有真实 `meta.title`/`meta.description`；需要详情图时才声明 `meta.detail`

**单元/集成**

- [ ] 用假 ctx 测 `apply`：工具注册、路由注册、effect 清理、错误路径
- [ ] 真实 sidecar 启停/自愈：杀掉进程后能重启；端口占用时错误可操作
- [ ] 代理白名单分级：只读、写、submit 各自是否需要 `x-qtaskdo-ui`
- [ ] 工作区分组：`create` 成功、失败回退默认工作区、再失败回退 cwd

**安装后**

- [ ] `application` / `warnings` 是预期值；`failed`/`restart-required`/`overridden` 要处理
- [ ] 新会话里实际调用每个工具；错误信息包含可操作原因
- [ ] Client slot 真的渲染；控制台无 `slot entry crashed in '<slot>'`
- [ ] 明暗主题各看一遍；文案在 zh/en 下正确；无横向溢出（390 px）
- [ ] 关闭插件后 sidecar 行为符合文案承诺（注意：只停止自己启动的进程）
- [ ] 跑一次 UX review：发现性、主流程、反馈、视觉一致性

**本机当前状态（2026-11-19）**

- DSH Desktop 0.2.2-rc.3；插件 0.3.0 已安装在 `C:\Users\ssqqrr\.dsh\profiles\desktop\node_modules\qtaskdo-dsh-plugin`（真实目录）。
- 本次跑过：`node --check index.js client.js`（通过）、`node --test test/client.test.mjs`（4/4 通过）。
- 本次**没有**跑完 `test/proxy.test.mjs`（240 秒内未完成，已停止），也**没有**在本会话里调用 `plugin_manager`、`cordis_inspect_query` 或打开 DSH Web UI 做 live slot 验证；视觉与 live 注册仍未验证。

---

## 6. 与 2026-11-12 调研的差异（rc.1 → rc.3）

旧文档 `docs/research/2026-11-12-dsh-harness-plugin.md` 依据的是 DSH 0.2.2-rc.1 的 `cordis-plugin-development` skill。当前 rc.3 已经改版为 **`dsh-doc`** skill，主要差异：

1. **文档结构**：`plugin-dev/references/*` 改为 `dsh-doc/references/*`；新增 `plugin-development.md`、`plugin-details.md`、`configuration.md`、`artwork.md`、`upgrading.md`、`tool-design.md`、`compositions.md`、`locate-docs.md`。
2. **展示资源**：新增可选的 `meta.detail` + `docs/DETAIL.md` + 一张功能图；新增 `pluginManager.detailMaxBytes` / `detailImageMaxBytes`；README 回退规则更明确。
3. **安装回退**：没有 `plugin_manager` 时，官方明确让用户用 **Plugins → Add plugin** 安装本地目录，而不是改 preset 去拿工具。
4. **验证**：新增 UX review 要求；无浏览器控制时只做 JS 语法、manifest、live slot 检查，并报告“视觉未验证”；明确不要 mock 页面/截图。
5. **文档定位**：`dsh-doc` 的触发条件更宽（任何 DSH 事实问题），并强调“加载 skill 不等于授权改文件/profile”。
6. **版本**：本机从 rc.1/rc.2 升到 rc.3；旧文档里的 slot/API 结论大多仍成立，但引用前应按当前安装版本重新核对。

---

## 7. 参考

- `dsh-doc` skill（rc.3，`app.asar` 内）：`SKILL.md`；`references/plugin-development.md`、`host-plugin.md`、`ui-plugin.md`、`practices.md`、`verification.md`、`user-actions.md`、`mcp-bundle.md`、`composition-reference.md`、`configuration.md`、`plugin-details.md`、`artwork.md`、`upgrading.md`、`tool-design.md`。
- 本仓库：`dsh-plugin/package.json`、`dsh-plugin/cordis.patch.yml`、`dsh-plugin/index.js`、`dsh-plugin/client.js`、`dsh-plugin/README.md`、`dsh-plugin/scripts/prepare-runtime.mjs`、`dsh-plugin/test/`。
- 旧调研：`docs/research/2026-11-12-dsh-harness-plugin.md`（rc.1）、`docs/research/2026-11-14-dsh-agent-wake.md`（sessionController）。
- 安装/运行位置：`C:\Users\ssqqrr\.dsh\profiles\desktop\node_modules\qtaskdo-dsh-plugin`、`C:\Users\ssqqrr\.dsh\storages\qtaskdo\`。
