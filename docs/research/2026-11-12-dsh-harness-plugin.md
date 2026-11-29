# DSH（DeepSeek Harness）插件系统调研：形态、API、UI、后台能力与 qtaskdo 接入路线

> 调研日期：2026-11-12（Asia/Shanghai）
> 调研对象：DSH Desktop 0.2.2-rc.1（D:\dsh\resources\app.asar）与本机 desktop profile 的已安装插件。
> 一句话结论：**DSH 的 Cordis bundle 体系足以承载 qtaskdo——Host 插件可以注册 typed tools、定时器和 agent 控制，Client/UI 插件可以通过 slot 挂作业页/侧栏，MCP 配置型 bundle 是最轻的工具化路线；对 qtaskdo 的最优起步是“MCP bundle + 本地 HTTP 代理 MCP server”（零业务改动、最快让 agent 可用），要做 DSH 内作业面板时再上“Host 插件 + qtaskdo sidecar + Client UI”，而跨重启的定时/提醒应交给 DSH 内置 schedule 任务。**

## 附：本次调研用到的关键文件索引

- 官方 skill：app.asar: dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/cordis-plugin-development/SKILL.md（本笔记引用其 1-50 行）；.../references/host-plugin.md、ui-plugin.md、practices.md、user-actions.md、verification.md、mcp-bundle.md；.../cordis-composition-reference/SKILL.md 与 references/packages.md。
- 官方包 README：dsh-tools、dsh-agent、dsh-plugin-manager、dsh-client-ui-jobs、dsh-client-ui-sidebar、dsh-client-ui-sidebar-right、dsh-client-ui-layout、dsh-client-ui-conversation、dsh-schedule、dsh-tool-schedule、dsh-mcp-client、dsh-credentials、dsh-client-locale、dsh-client-ui-theme、dsh-jobs、dsh-jobs-local、dsh-session、dsh-session-projection、dsh-system-prompt、dsh-tool-cordis。
- 真实插件：C:\Users\ssqqrr\.dsh\profiles\desktop\node_modules\dsh-mattpocock-skills-deck、dsh-computer-use-win、dsh-mobile、dshmarket、dsh-better-sidebar、dsh-pet。
- qtaskdo：src/main.ts、src/web/api.ts、src/web/server.ts、src/config.ts、src/store/index.ts、docs/agents/external-agent-api.md、docs/adr/0004-0007。

## A. 插件 / bundle 的形态与最小文件结构

DSH 的插件分发单位是 **bundle**：一个 npm 包在 package.json 里声明 dsh.bundle.patch（字符串或数组），安装时 Loader 把该 YAML 补丁层叠到当前 profile 的 entry 列表。补丁是顶层数组，支持 insert: [rows]、按 id 覆盖已有行（config 整体替换、不是深合并）、group: true 分组、cordis:include、disabled 与 !!js 表达式。一行 entry 的字段是 id、name、可选 config、disabled、inject、intercept、isolate。
（来源：app.asar: dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/cordis-plugin-development/references/host-plugin.md:3-13；.../cordis-composition-reference/SKILL.md:10-25；dsh-web-app/package.json:46-55 证明 dsh.bundle.patch 可以是数组）

### A.1 Host 插件（Host-only bundle）最小结构

最小文件只有 3 个：package.json、cordis.patch.yml、index.js。Host-only bundle 不需要依赖、安装脚本或构建步骤。

    {
      "name": "@local/my-plugin",
      "version": "1.0.0",
      "private": true,
      "type": "module",
      "exports": { ".": "./index.js" },
      "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
    }

    - insert:
        - id: my-plugin
          name: '@local/my-plugin'
          config: {}

index.js 支持两种导出形态（不要混用）：export function apply(ctx, config) {}（可附带 export const inject = ['tools'] 与 export const Config），或默认导出一个 service class。所有资源应在 apply 内通过 ctx.effect / ctx.on 注册并返回 cleanup。
（来源：app.asar: dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/cordis-plugin-development/references/host-plugin.md:7-25；.../references/practices.md:27-30）

如果要在 Plugin Manager / Settings 里有可识别的名称、描述和图标，还要加 locale/en.json（meta.title、meta.description）和 icon.svg，并在 exports 中导出 ./locale/*.json、./icon，在 files 中包含所有运行文件；图标支持 SVG/PNG/JPEG/WebP，不超过 256 KiB 且必须在包目录内。缺少这些字段会退回 package.json 的 name/description 和默认图。
（来源：app.asar: .../references/host-plugin.md:15-25）

### A.2 Client / UI 插件最小结构

Client/UI 插件仍然是一个 bundle，只是在 Host 结构上增加浏览器半侧：

- package.json 增加 dsh.client：platform: "web"、immediately: true、inject: [...]（只用于激活排序，不是模块依赖）；增加 "./client": "./client.js" 导出。
- 保留 index.js（Host 半侧，可只写 export function apply() {}）。
- client.js 用 window.__ModuleLoader__.load({ id: '<包名>', factory(require) { ... } }) 注册一个 lazy factory；factory 返回 { inject: ['slots'], apply(ctx) { ... } }。
- cordis.patch.yml 仍然只插入一行，name 写包名。

    {
      "exports": {
        ".": "./index.js",
        "./client": "./client.js",
        "./locale/*.json": "./locale/*.json",
        "./icon": "./icon.svg"
      },
      "dsh": {
        "bundle": { "patch": "./cordis.patch.yml" },
        "client": { "platform": "web", "immediately": true, "inject": ["@deepseek-ai/dsh-client-ui-conversation"] }
      }
    }

    window.__ModuleLoader__.load({
      id: '@local/my-decoration',
      factory(require) {
        const React = require('react');
        return {
          inject: ['slots'],
          apply(ctx) {
            ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
              name: 'conversation.composer.dock', id: 'my-decoration', order: 5,
            }, () => React.createElement('div', null, 'hello')));
          },
        };
      },
    });

（来源：app.asar: .../references/ui-plugin.md:3-13；.../templates/decoration/package.json:13-20；.../templates/decoration/client.js:1-22；.../templates/decoration/index.js:1-2）

### A.3 MCP 配置型 bundle 最小结构

MCP bundle 是“纯配置”的 bundle：不需要 Host/Client 入口文件，只需要 package.json + cordis.patch.yml（可选 locale/*.json 与 icon 用于 Plugin Manager 显示）。package.json 的 exports 可以只有 locale/icon，files 也只列 patch/locale/icon。

    - insert:
        - id: demo-mcp
          name: '@deepseek-ai/dsh-mcp-client'
          config:
            serverName: demo
            transport: streamable-http
            url: http://127.0.0.1:3000/mcp
            failOnStartupError: true

stdio 则把 transport 换成 stdio，并给 command、可选 args、env、cwd。MCP client 还支持 toolCallTimeoutMs（默认 60,000）、maxInstructionBytes、reconnect.*；工具命名是 mcp__<serverName>__<tool>。
（来源：app.asar: .../references/mcp-bundle.md:1-5；.../templates/mcp/package.json:1-9；.../templates/mcp/cordis.patch.yml:1-8；dsh-mcp-client/README.md:55-71）

### A.4 真实插件形态样例（本机 profile）

| 插件 | 形态 | 关键证据 |
|---|---|---|
| dsh-mattpocock-skills-deck | Host 插件 + 独立的 agent 工具行（两个 entry：主插件和 /tools 行） | package.json:55-63 声明 dsh.bundle.patch 与 dsh.client；cordis.patch.yml:8-15 插入 dsh-mattpocock-skills-deck 与 dsh-mattpocock-skills-deck/tools 两个 row；lib/index.js:2-8 是 {name, inject, apply} |
| dsh-computer-use-win | MCP stdio bundle + Client settings UI（Host 半侧动态创建 MCP 连接） | package.json:4,33-51 描述 MCP stdio server... bridged via @deepseek-ai/dsh-mcp-client，声明 main: mcp/dsh-plugin.mjs、./client、dsh.bundle.patch；cordis.patch.yml:12-16 插入自身 row；mcp/dsh-plugin.mjs:135-150 动态 import @deepseek-ai/dsh-mcp-client 并用 process.execPath + ELECTRON_RUN_AS_NODE=1 启动 server.mjs |
| dsh-mobile | Host 插件 + Client UI | package.json:97-107 声明 dsh.bundle.patch 与 dsh.client（inject dsh-client-connection、ui-sidebar、ui-conversation 等）；cordis.patch.yml:9-29 用 !!js dshHomePath(...) 配置状态文件 |
| dshmarket | Host 插件 + Client UI（设置页/侧栏入口） | package.json:48-59 声明 dsh.bundle.patch 与 dsh.client（inject 包含 dsh-client-locale、ui-settings、ui-theme）；cordis.patch.yml:1-5 只插入自身 |
| dsh-better-sidebar | 大型 Host + Client（插件本身还提供 sidebar service） | package.json 的 dsh.client.inject 包含 @deepseek-ai/dsh-client-ui-slots、@deepseek-ai/dsh-client-ui-sidebar-right；lib/index.js:9096-9103 的 inject = ['webServer','sessions','connection','tools'] |
| dsh-pet | Host + Client + 独立 Electron helper/assets | package.json 的 dsh.bundle.patch、dsh.client、files 与 icon 可作为“重资产插件”的打包参考 |

（来源：上述各文件路径；均为 C:\Users\ssqqrr\.dsh\profiles\desktop\node_modules\<包名>\ 下的实际文件）

**形态不是互斥的**：一个包可以同时是 Host 插件、Client 插件、并带 MCP 配置；dsh-computer-use-win 就是“MCP server + Host adapter + Client settings”的混合体。选型时按“需要 agent 工具 / 需要 Web UI / 需要 MCP 生态”三个需求组合，而不是三选一。

## B. Host 插件如何向 agent 注册工具

### B.1 插件入口与依赖注入

- 入口导出 export function apply(ctx, config) {}，可附带 export const inject = ['tools']、export const Config；也可以默认导出 service class。所有注册用 ctx.effect / ctx.on 包住，返回 disposer。
- inject 是必需服务列表：服务未就绪时插件不激活；可选服务用 ctx.inject([...], cb) 或 ctx.get('service') 读取。
- 真实样例：deck 的 agent 工具行 deck/registration/agent-row.js:16-18 只声明 inject = ['tools']；dsh-better-sidebar/lib/index.js:9096-9103 声明 ['webServer','sessions','connection','tools']；dsh-plugin-manager/lib/types/tools.js:70 声明 ['tools','pluginManager','sandboxPolicy']。
（来源：host-plugin.md:17-25；practices.md:31）

### B.2 工具注册 API（两种等价形态）

**推荐形态（typed definition）**：ctx.tools.register(defineTool({ ... }))。defineTool 负责把作者用的参数 DSL 编译成模型可见的 JSON Schema，并在 execute 前校验参数、在返回后校验输出。

    import { defineTool } from '@deepseek-ai/dsh-tools'

    ctx.tools.register(defineTool({
      name: 'read_file',
      description: 'Read a file from disk.',
      parameters: {
        path: { type: 'string', required: true, description: 'Absolute file path' },
        offset: { type: 'number' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args, exec) {
        return readFile(args.path, { encoding: 'utf8', signal: exec.signal })
      },
    }))

**原始形态（raw registration）**：ctx.tools.register({ name, description, parameters, output, execute, timeoutMs? })，其中 parameters 是完整的 JSON Schema 对象。deck 的 deck/registration/agent-row.js:182-194 构造 {name, description, parameters, timeoutMs, output, execute}，第 478-512 行的 apply 直接调用 ctx.tools.register(raw)。dsh-plugin-manager/lib/types/tools.js:75-152 用 defineTool 注册 plugin_manager。
（来源：dsh-tools/README.md:32-62；上述 deck/plugin-manager 源码）

ctx.tools.register(definition, { when }) 还支持条件工具：when({ agent, modelSelection, signal }) 在每个模型 step 求值一次，false 时该工具从 description、PTC 绑定和执行中消失；条件抛错会变成 TOOL_ACTIVATION_FAILED。ctx.tools.restrict(filter) 可按 agent 收窄可见工具，ctx.tools.guard(guard) 注册单调同步 guard，tools/pre-execute / tools/execute / tools/post-execute / tools/result 是工具流水线事件。
（来源：dsh-tools/README.md:66-94）

### B.3 execute 上下文与返回值

- execute(args, exec) 的第一个参数是已校验参数；第二个参数 exec 在真实插件里至少包含：
    - exec.agent（agent.session 可取当前 Session；plugin_manager 用它解析沙箱策略）
    - exec.callId（plugin_manager 用于审批）
    - exec.signal（AbortSignal，工具必须协作取消）
  （来源：dsh-plugin-manager/lib/types/tools.js:93-99；dsh-mattpocock-skills-deck/deck/registration/agent-row.js:62-65,376-390）
- 返回值必须是 output.schema 声明的 JSON 值；output.render(args, value) 负责把它转成模型/界面可读的内容块（通常 [{type:'text', text}]）。defineTool 内部先校验参数再调用用户 execute，输出 schema 由 valueSchemaSpecToJsonSchema 校验。
  （来源：dsh-tools/lib/types/schema.js:296-321；deck/registration/register-options.js:149-175）
- 工具定义还可以有 timeoutMs（声明式，需配合超时策略）、deferLoading、projectContent、finalizeContent、presentCall/presentResult、isConcurrencySafe。工具注册后 schema 自动进入 system prompt 组装。
  （来源：dsh-tools/README.md:32-62,96-99；schema.js:293-354）

### B.4 声明 Config schema

Host 插件导出一个 Schemastery schema 作为 Config，Loader 在激活时用它对 row 的 config 做校验并填默认值：

    import z from '@deepseek-ai/schemastery'

    export const Config = z.object({
      listLimit: z.number().step(1).min(1).default(1000),
      createTimeoutMs: z.number().step(1).min(5000).max(600000).default(120000),
    })

真实样例：dsh-better-sidebar/lib/index.js:136-142 的 Config = z.object({...})，并在 lib/index.js:10618 与 apply、inject、name 一起导出；dsh-mobile/lib/index.mjs:970-1039 也有完整的 Config。普通字段修改会重载插件（apply 重建状态）；声明 .volatile() 的字段原地更新，用 config.field.get() 读取。Config.listConfigs 可把已安装插件的原生 Config 投影成 JSON Schema，并返回 packageDir 供读取 README。
（来源：host-plugin.md:17-25,43-49；dsh-better-sidebar/lib/index.js:60-68,136-142,10042-10048,10618；dsh-mobile/lib/index.mjs:970-1039；dsh-tool-cordis/README.md:28-32）

### B.5 声明 credentials

凭据不要写进普通配置。@deepseek-ai/dsh-credentials 提供两套 API：

- 引用型：credentialRef('DEEPSEEK_API_KEY')；ctx.credentials.resolve(ref) / describe(ref) / set(ref, value) / unset(ref)。describe 只报告是否配置、来源、是否可写，不返回值。
- 记录型：credentialKey('<owner>', '<id>')；ctx.credentials.readRecord(key) / describeRecord / listRecords / modifyRecord(key, async current => ...) / deleteRecord。记录按 <scope>/<id> 寻址，modifyRecord 是唯一写路径。

在插件里声明 credentials 到 inject，或 ctx.get('credentials')。Host 插件文档也明确要求“secrets 存 ctx.credentials.modifyRecord() records，而不是配置”。
（来源：dsh-credentials/README.md:46-81；host-plugin.md:49-52）

### B.6 配置持久化（不要在插件里改 profile patch）

插件若要修改自己的配置，不要在代码里读取/过滤/重写 profile 的 cordis.patch.yml，也不要从包目录向上查找该文件。正确做法是从 ctx.fiber.entry 拿到当前 entry，再用 ctx.get('configEditor').edit(entry, current => ({...current, field: value}))；editor 会保留其他插件行、校验候选值、串行化写入，并拒绝被更高层覆盖的值。
（来源：host-plugin.md:43-49）

### B.7 UI 动作与 agent 工具共用同一操作

如果插件同时有 UI 操作和 agent 工具，应把业务操作实现为 Host service 的一个方法；UI 通过 Client-callable Host entry（例如 ctx.remote.commands.execute() 的 session command）调用它，工具也调用同一方法。授权/确认类动作（批准工具、回答 agent 问题、放宽策略）只能由用户做，不能暴露成 agent 可调用的工具。
（来源：user-actions.md:7-13）

## C. Client / UI 插件：slot、作业面板、本地化与主题

### C.1 注册到 Web UI 的基本链路

Client 插件由 dsh.client 声明为浏览器插件，DSH 的 Client modules 提供 /plugins/<id>/client.js，页面加载 window.__ModuleLoader__ 的 factory；factory 返回一个 inject: ['slots'] 的 apply，在 apply 里用 ctx.slots.inject(...) + ctx.slots.register(...) 注册 React 组件。不要替换 app root、不要向 document.body 追加第二个应用、不要读别的插件的 DOM/CSS/组件源码来“估算位置”。
（来源：ui-plugin.md:3-13；practices.md:41-47）

### C.2 适合作业列表 / 作业面板的 slot

| Slot | 形态与挂法 | 适合作业场景 | 证据 |
|---|---|---|---|
| sidebar.panellist（list）+ main（keyed slot） | 在左侧栏加一个图标/标题行；点击后由 ctx.layout.selectPanel(id) 选中 main 中同 key 的页面 | **作业列表主页**：像 Plugins 页一样有完整页面、筛选、批量操作 | dsh-client-ui-sidebar/README.md:42-44；dsh-client-ui-layout/README.md:36；真实第三方例子 @linxin666/dsh-client-ui-skill-explorer/lib/client.js:2153-2169：slots.inject('sidebar.panellist', ...) + slots.inject('main', {key: id}) |
| sidebar.right.pane.tab（配合 ctx.sidebarRightTabs.register） | 注册右侧栏 tab 类型（id, kind, patterns, priority, canOpen, title, keepMounted），body 注册到 sidebar.right.pane.tab，可选标题到 sidebar.right.pane.tab.title | **作业详情 / 草稿编辑**：每个 Session 独立右侧面板，适合“列表 + 当前作业详情” | dsh-client-ui-sidebar-right/README.md:83-90；真实例子 dsh-better-sidebar/lib/client.js:34951-35014 |
| conversation.session.header.actions | 会话头部动作带（preset label 之后）加一个按钮/弹层 | **紧凑入口**：显示待办数量、打开作业 popover、跳转 qtaskdo | dsh-client-ui-jobs/lib/client.js:891-892（现有 Jobs 面板就用这个 slot）；dsh-client-ui-jobs/README.md:48 |
| conversation.chat.node | 先向 ctx.uiConversation.events.register() 注册事件定义，再在 conversation.chat.node 以 definition 的 kind 为 key 注册 renderer | **聊天流内联卡片**：每份作业一张卡，支持“取题/存草稿/提交”按钮 | practices.md:44；dsh-client-ui-conversation/README.md:31-51 |
| conversation.composer.dock | composer 附近的 dock 区，适合装饰或小状态条 | **轻量状态**：如“qtaskdo 已连接/待办 3 条”，不适合完整列表 | ui-plugin.md:3；dsh-client-ui-conversation/README.md:109 |
| shell.bottom / shell.overlay | 三列下方的全宽条 / 整个 frame 的 overlay | 全局状态条、全局弹层；不适合作为主作业页 | dsh-client-ui-layout/README.md:38；ui-plugin.md:3 |

补充：conversation.session.header.corner 可放右侧栏开关/角标；dsh-client-ui-sidebar-right/README.md:59 给出该 seat 的用法。选择原则是“选一个已经分配好空间的 slot”，不要自己算坐标或复用宿主控件 DOM（practices.md:41-47）。

### C.3 本地化

- 包级展示文案：在 locale/<lang>.json 的 meta.title / meta.description 写插件名称和说明；Plugin Manager / Settings 不激活插件也能读取。locale/en.json 必填，其他语言按需提供。图标和 locale 都要在 exports/files 中声明。
  （来源：host-plugin.md:15-25）
- Client UI 文案：ctx.locale.register(ns, { zh, en, ja }) 注册字典（必须同时提供基线 zh 与 en，其他语言可选）；用 ctx.locale.bind(ns) 或框架注入的 t seat 翻译。ctx.locale.resolveText() 用于解析 LocalizedText（如已安装插件的标题/描述）。外部语言包用 ctx.locale.addLanguage({id,label,fallback})，fallback 链最终必须到 en。
  （来源：dsh-client-locale/README.md:40-44,46-68）

### C.4 主题

- 容器和控件只用 host 的 --dsw-alias-* 主题 token（cordis_inspect_query 的 Theme provider 可列出实时 token）；字面色只用于 artwork。
- 不要 require('@deepseek-ai/dsh-client-ui-primitives') 或加载其他 Harness Client 包；复制宿主组件的 markup/CSS/行为时，把 class 改成自己的前缀，保留 --dsw-alias-* token 引用。
- 主题切换/明暗模式由 host 的 ctx.theme 快照和文档属性处理，插件不要自己管理。
（来源：practices.md:41-47；dsh-client-ui-theme/README.md:28,44）

### C.5 现成的“Jobs 面板”可复用

DSH 已内置 dsh-client-ui-jobs：它在会话头部显示该 Session 的后台 job 列表（运行/结束分组、实时输出、停止按钮），数据来自 ctx.jobs。如果 qtaskdo 的每次同步/取题/提交可以建模成 DSH job，就不必自己写作业面板的“运行中/输出/停止”部分；只要在 Host 插件里用 ctx.jobs.start(...) 启动并让 job 归属于当前 agent session 即可（但 ctx.jobs.start 需要 dsh-tool-jobs 提供 controller，且签名需运行时核实）。
（来源：dsh-client-ui-jobs/README.md:28-38,48-55；dsh-jobs/README.md:28-53；dsh-jobs-local/README.md:28-67）

## D. 插件能否做后台工作：定时器、session 事件、agent 控制

### D.1 定时器

@deepseek-ai/cordis-plugin-timer 提供 ctx.timeout(callback, delay)、ctx.interval(callback, delay)、ctx.throttle、ctx.debounce；定时器 handle 注册在创建它的 fiber 上，插件卸载时自动清除。base 组合里已有 timer row（@deepseek-ai/cordis-plugin-timer）。
（来源：cordis-plugin-timer/README.md:14-34；dsh-base/cordis.patch.yml:24-25）

### D.2 监听 session / agent 事件与投影

- 原始事件流：session/event 是持久化层订阅的 Session 事件 feed；session/created / session/disposed 是创建/移除通知。
  （来源：dsh-session/README.md:28-34）
- **推荐做法**：不要直接订阅 session/event 再全量重扫；注册 ctx.sessionProjections 的 ProjectionDefinition：key、stateSchema、stateVersion、init(header, inheritedEventCount)、apply(state, event)（纯同步，未命中必须返回同一引用）、可选 wire.view。用 handle.stateOf(session) 读，ctx.sessionProjections.snapshot(session) 取一致切面。
  （来源：dsh-session-projection/README.md:34-64；practices.md:35-37）
- Agent 事件：agent/created、agent/disposed、agent/status、agent/inbox/*、agent/assistant-stream 等；在 agent/created 里拿 agent.ctx 注册 per-agent 的工具/提示/监听，离开时自动清。插件卸载不会自动清 agent.ctx 的注册，所以要把它的 disposer 也放进插件自己的 effect。
  （来源：dsh-agent/README.md:72-80；practices.md:27-30）

### D.3 调用 agent.followup / inject / 创建会话

ctx.agents 提供 create()、resume()、get(id)、list()、roots()，创建/恢复返回 AgentHandle；handle.agent 是真正的 Agent：

- agent.followup({ content: [{type:'text', text:'...'}], source: {kind:'my-plugin'} })：排队一条普通下一轮 prompt，并唤醒 driver。
- agent.steer(...)：提交下一步输入并唤醒。
- agent.inject(...)：加入 model-facing context，**不唤醒** driver，会在下一个 admitted step 进入；适合插件后台发现的变化。
- agent.cancel(cause)、agent.whenIdle()。
- ctx.agents.create({ sessionId, agentOptions }) 创建新 agent，需要 dsh-agent-loop 之类的 driver 以及 dsh-session-projection；也可用 ctx.agents.resume() 恢复已存 session。
（来源：dsh-agent/README.md:30-70；practices.md:35-37）

### D.4 后台 job

ctx.jobs 是抽象 job registry；dsh-jobs-local 实现进程内后台任务，dsh-tool-jobs 提供 job_output/job_list/job_kill 工具和完成通知。Job 归属于启动它的 agent session；别的 agent 不能读/停；job 在 harness 进程退出时消失。启动 job 必须有一个 controller（加载 dsh-tool-jobs 会挂一个），否则 start() 会拒绝并提示“没有 controller”。
（来源：dsh-jobs/README.md:28-53；dsh-jobs-local/README.md:28-67）

### D.5 跨重启的定时/任务：用 DSH 内置 schedule

@deepseek-ai/dsh-schedule 提供 ctx.schedule 服务：create({ title, prompt, timing, target }, actorSessionId?, signal?)、edit(...)、list(...)、view(...)、run(...)。timing.kind 支持 after/at/every/daily/weekly/cron/rrule；target 支持 session（已有未归档 Session）、new_once（首次交付时创建一个 Session 并复用）、new（每次都新建 Session）。newSessionIntervalSeconds 默认 60 秒是 new 目标的下限。Schedule 把任务存在 storage domain（JSON 或 SQLite），进程重启后仍在；这是“后台定时提醒/任务”应该使用的机制。
（来源：dsh-schedule/README.md:28-39,49-75；dsh-tool-schedule/README.md:28-53）

### D.6 小结：能力边界

| 需求 | 插件能否直接做 | 推荐机制 |
|---|---|---|
| 插件加载期间的周期任务 | 能 | ctx.timeout/interval，记得在 effect 中清理 |
| 监听 Session 变化并派生状态 | 能 | ctx.sessionProjections（不要直接扫 session/event） |
| 唤醒/继续一个 agent | 能 | agent.followup() / agent.steer()；agent.inject() 不唤醒 |
| 创建新 agent/session | 能，但需要 driver 与 session projection | ctx.agents.create()，或 schedule 的 new_once/new target |
| 长任务、可停止、可在 Jobs 面板显示 | 能，但需要 job controller | ctx.jobs.start()（dsh-tool-jobs 挂 controller） |
| 跨重启的定时提醒/任务 | **插件自己的 timer 不可靠** | 用 ctx.schedule / schedule_* 工具，任务持久化在 schedule domain |

（来源：以上 D.1-D.5 各条）

## E. 插件安装 / 更新 / 启停与 profile 条件

### E.1 plugin_manager 工具

@deepseek-ai/dsh-plugin-manager/tools 注册一个 agent 工具 plugin_manager，action 枚举为：

list_plugins、list_bundles、set_plugin、set_bundle、install_bundle、remove_bundle、list_version_exemptions、set_version_exemption。

每个 action 都要求 danger-full-access 或当次调用的审批；审批不会改变 session 的权限模式。工具声明 inject = ['tools','pluginManager','sandboxPolicy']。
（来源：app.asar: dsh/node_modules/@deepseek-ai/dsh-plugin-manager/lib/types/tools.js:69-99,102-149；dsh-plugin-manager/README.md:31-33）

### E.2 安装、启停与 profile 层

- install_bundle 执行包安装（pnpm）并选择 bundle；成功后在 profile 的 package.json 的 dsh.profile.bundles 中加入包名。set_bundle 只改 bundle 选择；set_plugin 只改 bundle 的 plugin entry 的 disabled。remove_bundle 删除 bundle。
- set_plugin 的写入规则：把 disabled 更新到 profile cordis.patch.yml 的最后一个匹配 override，或追加一个 override；如果 bundle 层本身已经给出请求的状态，则移除仅有 id+disabled 的 override。set_bundle 改 dsh.profile.bundles 的顺序；禁用时保留 dependency，启用时追加到末尾（可能改变配置优先级）。
- 安装/移除需要 pnpm 在 PATH（或显式 pnpmCommand）；package install 可以执行 build scripts，必须先由用户批准 pendingBuilds，install_bundle 的 approvedBuilds 只能在这之后传。
- plugin_manager 工具没有 updateBundle action；updateBundle 是服务/Web 插件页的“Update”能力（listVersions 找可更新版本，updateBundle 替换）。
（来源：dsh-plugin-manager/README.md:31-58,63-72,165-178）

### E.3 重启语义

- 有 HMR 的 profile：安装新 bundle 可以通过 HMR 激活；替换已安装包需要重启以载入新的 JS module generation。没有 HMR 的 profile：保存变更返回 restart-required，并带 restartReason: 'no-hmr'，重启后生效。
- result 的 application 取值：applied、cancelled、overridden、restart-required、failed。failed 需要诊断；overridden 表示更高优先层（例如 agent preset）覆盖了它；restart-required 表示改动尚未生效。
- 安装新包不代表 Host 已激活；必须看 application 与 warnings，并用 cordis_inspect_query 确认新的 row/能力，而不是只看日志或进程列表。
（来源：dsh-plugin-manager/README.md:31,54-58,126-128,155-160；dsh-plugin-manager/lib/types/tools.js:34-67）

### E.4 本 profile 是否具备安装条件

静态证据表明具备：

- DSH Desktop 版本为 0.2.2-rc.1：app.asar: dsh/package.json:2-5。
- desktop profile 是 profile-backed：C:\Users\ssqqrr\.dsh\profiles\desktop\package.json:4-22 有 dsh.profile.bundles，:25-34 有 dependencies；node_modules 中已有 dsh-mattpocock-skills-deck、dsh-mobile、dshmarket、dsh-computer-use-win 等第三方 bundle。
- pnpm -v 为 11.25.0（本机），profile 下有 .plugin-manager\logs，说明 Plugin Manager 曾运行过安装/管理操作。
- dsh 可执行文件不在当前 shell 的 PATH（本机 D:\dsh\DeepSeek Harness.exe 是 Electron 入口），但 plugin_manager 的安装实现走自己的 pnpm，不依赖 dsh CLI。

（来源：上述文件；本机 Get-Command / pnpm -v 输出）

### E.5 当前会话没有 plugin_manager 意味着什么

- plugin_manager 是 **agent preset 级别的工具**，不是 profile 全局默认工具：dsh-base 把 tool-plugin-manager row 默认 disabled: true；standard 与 cordis preset 把它改写为 disabled: !!js "!ctx.get('profileContext')"（有 profileContext 时启用）；ptc preset 明确 disabled: true；minimal 根本不挂载。
- 同时 plugin-manager 服务 row 在 dsh-base 中仅当 profileContext 存在时启用；dsh-web-app 还挂了 ui-plugin-manager（Web 侧栏 Plugins 页）和 ui-settings-plugin-inventory（只读插件清单页）。
- 因此：**当前子代理会话工具表没有 plugin_manager，不等于 profile 不能装插件**。它只说明本会话的 preset/工具面（或 delegated subagent 的裁剪）没有暴露这个工具；要安装/启停，需父会话（通常 standard/cordis preset）、DSH Web 的 Plugins 页面，或在有 plugin_manager 的会话里操作。且本会话的 approval prompts 已被禁用，即使工具有也可能被自动拒绝，不能把“本会话不可安装”当成 profile 能力缺失。

（来源：app.asar: dsh/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml:16-22；.../dsh-web-app/cordis.patch.yml:311-320；.../dsh-web-app/presets/standard.patch.yml:125-127；.../presets/cordis.patch.yml:133-135；.../presets/ptc.patch.yml:129-131；dsh-plugin-manager/README.md:31）

## F. 把 qtaskdo 包装成 DSH 插件：四条可行路线

### F.0 qtaskdo 当前接入面（先确认事实）

- qtaskdo 是单进程 Node 服务：src/main.ts:39-193 组装 store（SQLite）、学习通 poller、答案服务、草稿/提交服务、HTTP server，并调用 webServer.start()；默认 127.0.0.1:8787（src/config.ts:56-65）。
- HTTP API 的权威路由在 src/web/api.ts:21-29：GET /api/assignments、GET /api/assignments/:id、PATCH/DELETE /api/assignments/:id、GET /api/assignments/:id/questions、POST /api/assignments/:id/answers、POST /api/assignments/:id/draft、POST /api/assignments/:id/submit、GET /api/status。更完整的字段/错误码契约见 docs/agents/external-agent-api.md:1-38,49-299。
- 回环地址默认无口令（HTTP_PASSWORD 未设置时 password=null，server 直接放行；src/web/server.ts:81-85,157-158）；非回环必须设置口令（src/config.ts:151-156）。qtaskdo 不返回 CORS 头（本仓库搜索 access-control|cors|OPTIONS 无结果），所以从 DSH Web 页面直接 fetch('http://127.0.0.1:8787') 会被浏览器跨源限制。
- qtaskdo 当前实际在跑：本机 Test-NetConnection 127.0.0.1:8787 为 True，GET /api/status 返回 200，GET /api/assignments 返回 3 条待办（本次调研实际读取）。src/store/index.ts:1 使用 node:sqlite 的 DatabaseSync。
- 产品边界：ADR-0004/0005/0007 明确 AI 只出草稿/保存草稿，正式提交必须人工确认；任何“全自动提交”都要先改产品决策（docs/adr/0004...、0005...、0007...）。

### 路线 1：原生 Host 插件（工具 + 可选 UI，sidecar 起停 qtaskdo）

**需要写什么**

1. qtaskdo 仓库新增一个 bundle 目录（例如 dsh-plugin/）：
    - package.json：dsh.bundle.patch、exports {".":"./index.js","./client":"./client.js","./locale/*.json":...,"./icon":...}、dsh.client {platform:'web', immediately:true}、files。
    - cordis.patch.yml：一行主插件 row（若 UI 需要 Client 半侧）。
    - index.js：export const inject = ['tools','subprocess','timer']（按实际需要），apply(ctx, config) 中：
        - 用 child_process.spawn('node', ['--env-file-if-exists=.env','src/main.ts'], {cwd: qtaskdoDir}) 或 npm start 启动 qtaskdo sidecar（系统 Node 已存在，版本 v26.7.0；也可参考 dsh-computer-use-win/mcp/dsh-plugin.mjs:135-150 的 process.execPath + ELECTRON_RUN_AS_NODE=1 模式，但 qtaskdo 用系统 node 更简单）；
        - 等待 GET /api/status 成功后再注册工具；用 ctx.effect(() => () => child.kill()) 或 ctx.on('dispose', ...) 做清理；
        - 注册工具：qtaskdo_list_assignments、qtaskdo_get_questions、qtaskdo_save_draft、qtaskdo_submit（submit 工具必须要求显式 confirm，且默认不自动调用）；工具内部用 fetch / http.request 调 127.0.0.1:8787，返回 qtaskdo JSON。
    - client.js（可选）：用 sidebar.panellist + main 注册作业列表页；或用 sidebarRightTabs.register + sidebar.right.pane.tab 注册右侧详情页。
2. Host 侧还需要一个 **同源代理路由**（或让 qtaskdo 增加 CORS）：Client 页面不能直接跨源 fetch 8787；可以用 ctx.webServer 在 DSH 的 /api/qtaskdo/* 下转发到 qtaskdo，或给 qtaskdo 加 CORS 白名单。具体 ctx.webServer route API 需用 cordis_inspect_query 的 Service 查询确认。

**能拿到什么**

- Agent 有 typed tools，可在任意 DSH 会话里查作业、取题、保存草稿/提交（提交仍需用户授权）。
- DSH Web UI 里可以有一个真正的“作业列表/详情”页面（侧栏或右侧栏），与 host 主题/语言一致。
- qtaskdo 仍是独立进程：学习通 Cookie、SQLite、轮询器、AI solver 都在 qtaskdo 进程里，插件不接触学习通凭据；sidecar 崩溃可被宿主发现/重启。

**限制 / 风险**

- 代码量最大：Host 生命周期、sidecar 启停、健康检查、端口冲突（qtaskdo 可能已经在跑）、重复实例、日志/崩溃恢复都要处理。
- Client 页面需要解决跨源（CORS/代理）；不能直接 iframe qtaskdo 的旧页面来冒充 DSH 面板（iframe 拿不到 host 主题 token / ctx.locale，官方不推荐）。
- Slot/组件 props、主题 token、Client 构建工具链都需用 cordis_inspect_query + Slots.listSubTree 验证；插件升级与 DSH 版本可能耦合。
- 安装/替换可能需要重启，开发迭代慢于 MCP 方案。

**对 qtaskdo 现有仓库改动量**

- 小到中：新增 dsh-plugin/ 约 5-8 个文件；qtaskdo 核心业务代码基本不改。可选在 src/main.ts 增加 --headless/健康检查或导出 start/stop（若不改，直接 spawn npm start 也可）。不需要改数据库/学习通模块。

### 路线 2：MCP bundle + 一个小 MCP server（把 qtaskdo HTTP API 暴露成 MCP tools）

**需要写什么**

1. 在 qtaskdo 仓库新增 dsh-mcp/（或 dsh-plugin-mcp/）：
    - package.json：只声明 dsh.bundle.patch、files、可选 locale/icon；无需 Host/Client 入口。
    - cordis.patch.yml：insert 一行 @deepseek-ai/dsh-mcp-client，config serverName: qtaskdo、transport: stdio、command: node、args: ["D:/project/qtaskdo/dsh-mcp/server.mjs"]（本地绝对路径；若打包分发则改成包内相对路径/动态解析）；或 transport: streamable-http 指向 qtaskdo 新加的 /mcp 端点。
    - server.mjs：一个最小 MCP stdio server，实现 initialize、tools/list、tools/call，工具映射到 qtaskdo REST：
        - qtaskdo_list_assignments(status?, limit?) → GET /api/assignments
        - qtaskdo_get_questions(id) → GET /api/assignments/:id/questions
        - qtaskdo_save_draft(id, answers) → POST /api/assignments/:id/draft（带 confirm: true）
        - qtaskdo_submit(id, answers) → POST /api/assignments/:id/submit（要求调用方显式传 confirm: true，并在工具描述里写明“不可撤回、需用户确认”）
        - 可选 qtaskdo_status → GET /api/status
    - 可用 @modelcontextprotocol/sdk（Node）或手写 JSON-RPC（只实现 tools 相关方法即可）；如果不想给 qtaskdo 增加依赖，手写更轻。

**能拿到什么**

- 最快的 agent 工具化：装好 bundle 后模型看到 mcp__qtaskdo__list_assignments 等工具；MCP client 自动处理 server 启动、工具发现、重连（reconnect.*）、超时（默认 60s）。
- qtaskdo 业务代码零改动（server 只是 HTTP 代理），也不需要改 qtaskdo 的 Web UI。
- 可独立测试 MCP server（直接用 stdio 发 JSON-RPC 或用 MCP inspector），失败不影响 qtaskdo 主进程。

**限制 / 风险**

- 没有 DSH 内的作业面板，只有 agent 工具；用户仍用 qtaskdo 原 Web 页面看列表。
- 多一个进程/一个 server 文件要维护；stdio server 的路径/Node 版本/工作目录要固定；command: node 依赖 PATH 上的 Node（本机 v26.7.0 可用）。
- MCP 工具结果是文本，不能直接渲染成 rich UI；错误码/大 JSON 需要 server 做摘要，否则模型上下文消耗大。
- 工具调用需要 Content-Type: application/json；如果 qtaskdo 设置了 HTTP_PASSWORD，server 必须读环境变量/凭据并加 Bearer；不要把它写进 bundle patch。
- “自动提交”仍受 qtaskdo ADR 的人工确认边界约束。

**对 qtaskdo 现有仓库改动量**

- 最小：新增 dsh-mcp/ 约 2-4 个文件（package/patch/server，可选 README）；qtaskdo 核心代码 0 改动。若想用 streamable-http，则需在 src/web/server.ts 增加一个 MCP 端点/适配层，改动中等。

### 路线 3：不写插件，DSH 技能 + 内置定时任务驱动 agent 调 qtaskdo HTTP API

**需要写什么**

1. 一个 DSH 技能文件（例如 skills/qtaskdo/SKILL.md，或放进用户技能目录），内容包括：qtaskdo 默认地址/口令处理、GET /api/assignments?status=pending、GET /api/assignments/:id/questions、POST /draft、POST /submit 的调用格式、错误码与“提交必须人工确认、502 unknown 不得重试”等规则（可直接引用 docs/agents/external-agent-api.md）。
2. 用现有 schedule_create 建一个周期任务：例如每天 08:30 给当前会话/新会话发送 prompt“按 qtaskdo 技能检查待办作业并列出需要人工处理的项”。可用 this_session（同一会话）、new_once（首次新建并复用）或 new（每次新建）。
3. 可选：一个小的 Node/PowerShell 脚本封装 Invoke-RestMethod，让技能里的命令更短。

**能拿到什么**

- 零插件安装：qtaskdo 已经在 8787 运行，agent 用 shell/HTTP 工具就能读写；可立即验证“定时提醒 + 自动取题/生成草稿”的流程。
- 使用 DSH 的持久 schedule store：任务在重启后仍在，按 new_once 还能固定一个“作业机器人”会话。
- 不需要动 qtaskdo 或 DSH 的任何打包配置。

**限制 / 风险**

- 没有 typed tools/UI；依赖 agent 严格按技能文本执行，模型可能忘记调用或格式错。
- 定时任务只是“把 prompt 投递到 Session”，实际执行仍需 agent 在线并消耗模型 token；qtaskdo 的作业变化不会主动推送给 agent。
- 不能提供按钮/表格/提交流程；提交仍需用户确认，且错误处理全靠 agent。
- schedule 只保证“投递 prompt”，不保证 prompt 执行完成或重试；无法替代真正的服务级队列。

**对 qtaskdo 现有仓库改动量**

- 最小：新增一个 skills/qtaskdo/SKILL.md（+ 可选脚本）；0 行业务代码改动。适合作为 MVP 验证/兜底，而不是最终产品形态。

### 路线 4：把 qtaskdo 业务代码嵌进 Host 插件

**需要写什么**

1. 把 src/main.ts 的组合根重构成可复用的 src/runtime.ts：createQtaskdoRuntime(config) 返回 start()/stop() 以及 store/answer/draft/submit 服务；不启动独立 HTTP server（或可选启动）。
2. Host 插件 index.js 直接 import 这个 runtime（打包为 ESM/JS，处理 node:sqlite、node:fs 等 Node builtins），在 apply 中创建 runtime；注册工具直接调用 service 方法，不再走 HTTP。
3. 把 qtaskdo 作为插件依赖（file:../qtaskdo 或打包进 bundle），处理 .env 读取、logger、dataDir、进程退出清理；可能需要 esbuild/tsup 构建，把 TypeScript 编译成 DSH 能加载的 JS。

**能拿到什么**

- 单进程：没有 sidecar、端口、CORS、HTTP 认证；工具直接拿到 store/service，延迟最低、错误最直接。
- UI 页面可以直接通过 Host service 提供数据，不用再写 HTTP 代理；部署最简单（一个 DSH 安装即可）。

**限制 / 风险**

- 改动最大：qtaskdo 的 main.ts 当前是“启动即跑”的组合根，要拆出 runtime、处理 async start/stop、测试；很容易破坏现有 npm start/测试。
- 运行时耦合：DSH Desktop 的 Electron/Node 版本、node:sqlite ABI、ESM/TS 编译、全局 process.env 与 qtaskdo 的 .env 可能冲突；DSH 升级/打包可能破坏插件。
- 生命周期绑定：qtaskdo 崩溃会拖垮 DSH；没有独立重启；学习通长轮询和 DSH agent loop 共享事件循环，可能互相影响。
- 凭据/日志/数据目录都要重新设计；测试成本高。

**对 qtaskdo 现有仓库改动量**

- 大：至少重构 src/main.ts、新增 runtime/插件包/构建配置，可能改 store/index.ts 的初始化方式；10+ 文件。除非明确要求“单进程、无 sidecar”，不建议作为 MVP。

### F.5 路线对比总表

| 维度 | 1. 原生 Host + sidecar + UI | 2. MCP bundle + MCP server | 3. 技能 + schedule | 4. 业务嵌入 Host |
|---|---|---|---|---|
| 需要写的文件 | 5-8 个（Host/Client/patch/locale/icon） | 2-4 个（MCP server + package/patch） | 1-2 个（技能/脚本） | 10+ 个（runtime 重构 + 插件 + 构建） |
| 给 agent 的工具 | 原生 typed tools | mcp__qtaskdo__* | 无（靠 shell/HTTP） | 原生 typed tools |
| DSH Web UI | 有（侧栏/右侧栏页面） | 无 | 无 | 可选（需另写 Client） |
| qtaskdo 业务代码改动 | 基本 0 | 0（或加 MCP HTTP 端点） | 0 | 大 |
| 进程模型 | qtaskdo 独立 sidecar | 独立 MCP server + qtaskdo | qtaskdo + agent | 全部并入 DSH |
| 主要风险 | slot/生命周期/端口/CORS | MCP server 维护/路径 | prompt 依从性/无 UI | 运行时耦合/崩溃域 |
| 适合阶段 | 产品化 UI 阶段 | MVP/快速验证 | 零安装兜底/运营提醒 | 明确要求单进程时 |

### F.6 对 qtaskdo 的初步建议路线

1. **先做路线 2（MCP bundle + MCP server）作为最小可行原型**：qtaskdo 已经有稳定 HTTP API（docs/agents/external-agent-api.md 是现成契约），只需一个 server.mjs 做映射，qtaskdo 业务代码零改动；可以最快验证“DSH agent 能查作业、取题、存草稿”的核心价值。
2. **如果产品目标包含 DSH 内作业面板，再上路线 1**：Host 插件 + qtaskdo sidecar + Client UI。优先用 sidebar.panellist + main 做作业列表页，用 sidebar.right.pane.tab 做详情/草稿编辑；Host 侧用同源代理避免 CORS。注意 qtaskdo 现有 Web UI 已经很完整，初期也可以让用户继续用 8787 的页面，DSH 只做 agent 工具。
3. **路线 3 作为零安装兜底**：先用技能 + schedule_create 做“每天检查待办”的自动化，验证用户频率和提示词质量；不替代插件。
4. **路线 4 暂缓**：只有在明确要求“单进程、无 sidecar、无端口”且愿意承担重构和运行时耦合时才做；它不是当前最低风险路径。

## G. 测试 / 验证插件的方式与本机验证条件

### G.1 官方文档中的验证方式

- **运行时 API 检查**：cordis_inspect_list 先列出 inspection providers，cordis_inspect_query 按 provider 查询 Service、Event、Config.listConfigs、Tool、Slots、Theme。其中 Slots.listSubTree 查 live Client slots 及其 props/options，Theme 查主题 token；Client 查询需要已连接的页面。
  （来源：app.asar: .../cordis-plugin-development/SKILL.md:30-32；dsh-tool-cordis/README.md:28-32,71-72；practices.md:3）
- **安装结果检查**：看 plugin_manager 返回的 application、warnings、nextStep；application: applied 后实际调用能力或检查 live Client registration，不要从日志/进程列表/页面 boot payload 推断成功；新 row 用 cordis_inspect_query 确认，不要只看 list_plugins。
  （来源：.../SKILL.md:24-25；dsh-plugin-manager/README.md:155-160）
- **页面/面板检查**：只用 --dsw-alias-* token；不 import @deepseek-ai/dsh-client-ui-primitives 等 Harness Client 包；console 不能出现 slot entry crashed in '<slot>'；在明暗主题和相邻 host 页面对比下读取。没有浏览器控制时，只做 JS 语法、manifest 校验和 live Client slot 检查，并报告“视觉未验证”；不要做 mock 页面/自定义渲染器截图。
  （来源：app.asar: .../references/verification.md:1-7；practices.md:41-47）
- **不要做**：不要为预览启动独立浏览器、改 HOME、查个人浏览器 profile 或找 token；不要伪造截图。
  （来源：verification.md:1-3）

### G.2 本机桌面环境能否验证

- 本机确实运行着 DSH Desktop：Get-Process 显示多个 DeepSeek Harness 进程，其中一个主窗口标题为“DeepSeek Harness [#2] qtaskdo × DSH 插件：自动做作业路线图”；安装位置 D:\dsh\DeepSeek Harness.exe，app.asar 版本 0.2.2-rc.1。
- DSH Web GUI URL 是 http://127.0.0.1:57559，但直接 web_fetch 返回 401（“dsh web authentication required; reopen the URL printed by dsh web”），需要启动器打印的带 token URL 或已登录的浏览器。
- mcp__wincu__windows_computer_use_list_windows 的 browserLane.browsers 为空，attachUser.available=false；虽然 user-browser attachment 功能启用，但当前没有已连接的浏览器页。UIA 窗口列表也没有列出 DSH 主窗口（可能在另一个虚拟桌面/被隐藏）。
- 本子代理会话的工具表没有 plugin_manager、cordis_inspect_list、cordis_inspect_query，且按任务要求不能安装/运行插件；因此**本会话只能做文档/源码/静态验证，不能完成安装后 slot 视觉验证**。真正的 live 验证要由父会话（带 plugin_manager、cordis_inspect_query）在用户允许安装后，打开 DSH Web UI 用 Slots.listSubTree 检查并截图。

### G.3 已验证 / 未验证清单

**本次已验证（静态/环境层面）**

- 官方 skill 文档、6 个 references、2 个 templates 均已从 app.asar 提取并阅读（D:\temp\dsh-skill-fresh）。
- Host/Client/MCP 三种 manifest 形态及真实插件样例（deck、computer-use-win、mobile、dshmarket、better-sidebar、pet）。
- ctx.tools.register 的 raw 形态（deck 源码）与 defineTool 形态（dsh-tools README/schema.js）。
- Config 的 Schemastery 形态（better-sidebar、dsh-mobile 源码）。
- ctx.credentials API（dsh-credentials README）。
- timer、session projections、agent followup/inject、jobs、schedule 的文档层能力。
- plugin_manager 的 action 列表、install/set/remove 语义、restart 状态。
- 本机 DSH Desktop 进程、profile、pnpm 可用性；qtaskdo 8787 正在运行且 /api/status、/api/assignments 可读。

**未验证 / 未知（实现前必须确认）**

1. **live Slots 列表与 props**：本文的 sidebar.panellist、main、sidebar.right.pane.tab、conversation.session.header.actions 等名称来自 DSH 0.2.2-rc.1 的 package README/真实 client bundle；但实际 profile 的 slot 注册表需用 cordis_inspect_query 的 Slots.listSubTree 确认（slot 可能按插件版本变化）。
2. **ctx.tools.register 在 0.2.2-rc.1 的准确 schema**：raw 形态来自 deck 1.9.0-beta.33（与当前 DSH 兼容），defineTool 来自 dsh-tools 0.2.2-rc.1 README/源码；两者是否完全等价、output.schema 的 required 表达需实测。
3. **ctx.agents.create/resume、agent.followup/steer/inject 的运行时签名**：来自 dsh-agent README，未在当前 profile 调用验证；特别是 subagent/普通 session 的 agentOptions 与 preset 行为。
4. **ctx.jobs.start 的准确签名与 owner 参数**：README 只描述 start() 语义；需要 cordis_inspect_query 查 Service 或读 dsh-jobs-local/lib/index.js。
5. **ctx.schedule.create 从 Host 插件调用时的服务可用性**：dsh-web-app/cordis.patch.yml:135-136 确实挂了 dsh-schedule；但插件是否应在 inject 中声明 schedule、new target 的 Session 创建 provider 是否可用，需实测。
6. **ctx.sessionProjections 的注册返回值/生命周期**：文档完整，但未写示例插件测试。
7. **ctx.credentials.modifyRecord 的 scope key 与存储 provider**：本 profile 有 credentials-local，但 record 的 <scope>/<id> 具体取值未验证。
8. **plugin_manager 本地目录安装与 pnpm 行为**：本 profile 具备 pnpm/profile 条件，但当前会话没有 plugin_manager 工具；无法实测 install_bundle 的 application/重启结果。dsh CLI 不在 PATH，若走 CLI 需找到 Desktop 内置 CLI 入口。
9. **HMR/重启**：dsh-base 的 hmr row 在 profileContext 下启用（dsh-base/cordis.patch.yml:27-32），但 Desktop 实际是否对本地 bundle 走 HMR、替换 Client JS 是否需重启，未实测。
10. **Client 构建工具链**：templates/decoration/client.js 是手写 plain JS；如果 qtaskdo 的 UI 用 React/TSX 编写，需要按部署的 Client build tooling 生成 window.__ModuleLoader__ 格式；本次未构建。
11. **主题 token 与 locale 运行时**：--dsw-alias-* token 名称和 ctx.locale 的 t seat 在 0.2.2-rc.1 的实际可用集合需 cordis_inspect_query 的 Theme/Service 验证。
12. **qtaskdo 的 CORS**：静态搜索无 CORS 处理，浏览器直连 8787 会被同源策略挡；需要代理或加 CORS。是否影响 fetch 实测未做（只读检查）。
13. **路线 4 的 Node/Electron 兼容性**：qtaskdo 使用 node:sqlite，DSH Electron 内置 Node 版本与 DatabaseSync ABI 未验证；不要直接假设可运行。
14. **DSH Web UI 认证**：http://127.0.0.1:57559 直接访问 401；需要用启动器输出 token 的 URL。当前无已连接浏览器，视觉验证不可用。

