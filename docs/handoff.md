# qtaskdo DSH 插件 · 交接文档

> 写给接手的人（或 AI agent）。读完这份就能继续干活，不用翻聊天记录。
> 最后更新：2026-11-14 02:10，对应提交 `df2ba0c`。
>
> **2026-11-19 补注**：分层、依赖校验和测试入口已调整（见 `docs/architecture.md`、ADR 0012）。
> 当前统一命令是 `npm run check`（typecheck + dependency-cruiser + tests）；
> 本页表格里的「主 550/550、插件 29/29」是 2026-11-14 的快照，不是当前数字。
>
> **2026-11-30 补注**：架构拆分与草稿预览已随 `2df74a9` 推送到 `origin/main`，
> `dsh-plugin/` 现在在远端；本机桌面 profile 已安装 `qtaskdo-dsh-plugin@0.4.0`。
> 测试数量以 `npm run check` 和 `cd dsh-plugin && npm test` 的实际输出为准。

---

## 一、这个项目是什么

**qtaskdo** 是本地优先的学习通（Chaoxing）作业工具，定位是 **AI agent 与学习通之间的通信层**——类比 `gh` CLI 之于 GitHub。

它**不持有任何模型密钥，不内置 AI**。答案由 agent 生成，qtaskdo 只负责：连学习通、存本地作业、把答案写回草稿或（人工确认后）提交。

技术形态：Node 24+、零运行时第三方依赖（`node:sqlite` / `node:http` / `node:test` 全内置）、零构建步骤、TypeScript 靠类型剥离运行。

**DSH 插件**（`dsh-plugin/`）把 qtaskdo 接进 DeepSeek Harness：左侧栏一个「作业」面板 + 5 个 agent 工具 + 一个「交给 agent 作答」按钮。

### 用户原话（定位，勿改）

> 「你没搞清qtaskdo的定位,这个是为了准备给各个ai agent连接学习通准备的,便于方便拉取作业一键完成,实现ai agent与学习通之间的通信.所以qtaskdo不需要存api,但是可以存学习通账户密码,类似于github插件,githubcli等」

---

## 二、当前状态：能用

**2026-11-14 02:08 验证通过**（真实安装环境，不是源码目录）：

```
DSH 启动        : 02:08:15
sidecar 自动启动 : 02:08:18   ← 3 秒，无需任何请求
8787 /api/status: 200 {"credentialSource":"env","login":{"kind":"ok"}}
```

插件装成**真实目录**，自带服务代码，随 DSH 启动自动拉起，数据在包外。

| 项 | 值 |
|---|---|
| 插件安装位置 | `C:\Users\ssqqrr\.dsh\profiles\desktop\node_modules\qtaskdo-dsh-plugin`（REALDIR） |
| 数据目录 | `C:\Users\ssqqrr\.dsh\storages\qtaskdo`（`.env`、`qtaskdo.db`、`sidecar.log`） |
| 作业会话目录 | `<插件目录>/homework`（内含空 `.git` 标记） |
| 服务端口 | 8787 |
| 测试 | 主 550/550、插件 29/29 |

---

## 三、架构

```
┌─────────────────────────────────────────────┐
│ DSH Host                                     │
│  dsh-plugin/index.js                         │
│   ├─ 同源代理 /qtaskdo-plugin/api/*  ──┐      │
│   ├─ /qtaskdo-plugin/agent（唤醒 agent）│      │
│   ├─ 5 个 agent 工具                   │      │
│   └─ sidecar 生命周期（启动/自愈/日志） │      │
│       └─ runtime/src/main.js ──────────┼──┐   │
└─────────────────────────────────────────┼──┼──┘
                                          ↓  ↓
                                   qtaskdo :8787
                                   （SQLite + 学习通）
                                          ↑
┌─────────────────────────────────────────┴───┐
│ DSH Client                                   │
│  dsh-plugin/client.js                        │
│   ├─ sidebar.panellist「作业」                │
│   └─ main slot 作业页（左列表 + 右详情）      │
└──────────────────────────────────────────────┘
```

### 为什么服务代码要打进插件包

插件从 npm/Git 装进 profile 的 `node_modules` 下。**Node 禁止在 `node_modules` 里做 TypeScript 类型剥离**（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`），所以打包时必须用 `tsc` 预编译成 `.js`。

这是踩过的坑：源码目录里 `node xxx.ts` 能跑，装到 `node_modules` 立刻废。**永远在真实安装位置验证**。

### 关键文件

| 文件 | 作用 |
|---|---|
| `src/` | qtaskdo 服务本体（65 个 .ts，461KB，零运行时依赖） |
| `dsh-plugin/index.js` + `host/` | 组合根注册 Host；代理、工具、工作区、agent 唤醒与 sidecar 生命周期分别位于 host 模块 |
| `dsh-plugin/client.js` | Client UI：面板、详情、设置卡 |
| `dsh-plugin/scripts/prepare-runtime.mjs` | **打包时**把 `src/`+`public/` 编译复制进 `runtime/` |
| `dsh-plugin/scripts/tsconfig.runtime.json` | 编译用 tsconfig（`rewriteRelativeImportExtensions: true`） |
| `dsh-plugin/cordis.patch.yml` | bundle 配置（**不含任何绝对路径**） |

---

## 四、必须遵守的边界（红线）

### 1. 正式提交只能人做

本机 `defaultPreset` 是 `danger-full-access` + `approval: never`，被唤醒的 agent 跑工具**完全不问人**。所以：

- agent 只有 5 个工具，**没有提交能力**
- 提交必须带 `x-qtaskdo-ui: 1` 头（跨站表单发不出自定义头）+ 服务端 `confirm=true` + 界面二次点击
- prompt 里明确写「不要尝试正式提交」

**不要为了「方便」给 agent 加提交工具。**

### 2. 不要收紧作业会话的工具

用户明确要求：

> 「不要限制工具,因为有的作业是实验作业,需要操控电脑」

作业分两类：普通题（读题即答）和**实验作业**（要跑脚本、处理文件、做图像处理、生成报告）。砍掉 `pwsh`/`write` 会直接废掉整类作业。

`agentPreset` 默认为空 = 用默认预设（工具齐全）。跑偏用 prompt 约束，不用砍工具解决。

### 3. 作业会话必须有干净工作目录

**踩过的坑**：最初把 `cwd` 设成 qtaskdo 源码目录，agent 一启动就被注入本仓库的 `AGENTS.md`（「Private project repository」）和整套开发 skill，于是它把自己当仓库维护者——翻源码、写临时脚本、跑 codegraph，就是不做作业。

**prompt 压不住这个**，那是它第一次思考之前看到的身份。

更隐蔽的是：DSH 判断项目根是**从 cwd 向上找 `.git`**（`findProjectRoot` + `ancestorChain`），然后把根到 cwd 链上所有 `AGENTS.md` 读进来。所以**只换子目录无效**，必须在作业目录里放一个 `.git` 标记把项目根钉住。实测：

```
cwd = qtaskdo/data/homework        项目根 = D:\project\qtaskdo   ← 污染
cwd = qtaskdo/dsh-plugin/homework  项目根 = D:\project\qtaskdo   ← 还是污染
cwd = 任意目录 + .git 标记          项目根 = 该目录本身            ← 干净
```

现在作业目录是 `<插件安装目录>/homework`，插件会自动建那个空 `.git`。

### 4. 数据不能放插件包内

升级会整个替换包目录，SQLite 和面板存的账号会一起没。数据在 `DSH_HOME/storages/qtaskdo`。

---

## 五、配置

`schemastery` Config，DSH 设置页可改。全部有合理默认值，**换电脑不用改配置**。

| 键 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8787` | qtaskdo 服务地址 |
| `autoStart` | `true` | 不在跑时自动启动（含随宿主启动） |
| `requestTimeoutMs` | `120000` | 单次请求超时 |
| HTTP 认证 | 默认无 | 由 `QTASKDO_HTTP_PASSWORD` 注入或从 DSH 凭据记录读取，不再是普通配置栏；见[旧值迁移说明](../dsh-plugin/README.md) |
| `qtaskdoDir` | 空 | **通常不用配**；只有想用本地源码而非内置运行时才配 |
| `dataDir` | 空 | 留空 = `DSH_HOME/storages/qtaskdo` |
| `runtimeDir` | 空 | 留空 = 插件包内 `runtime/`；测试用 |
| `homeworkDir` | 空 | 留空 = `<插件目录>/homework` |
| `workspaceId` | 空 | 「交给 agent 作答」的会话归组 |
| `agentPreset` | 空 | 留空 = 默认预设（保留全部工具） |

### 凭据

优先级：`.env` > 面板 `data/settings.json`。

`.env` 查找顺序：`<数据目录>/.env` → `<qtaskdoDir>/.env`，实际用了哪个会写进 `sidecar.log`。

`.env` 有账号时面板对应字段**只读**，并说明原因（不静默忽略）。

密码永不进日志 / `recentErrors` / SQLite / API 响应，面板只回 `usernameMasked`。

---

## 六、构建与安装

在仓库的 `dsh-plugin/` 运行 `npm pack`，prepack 会生成内嵌运行时。使用实际输出的包名，按[插件安装说明](../dsh-plugin/README.md#安装)在目标 profile 安装；不要链接源码目录或手动清理 profile 的 `node_modules`。

检查插件管理器的 `application`、`warnings` 和版本，必要时按其提示重启。相同版本可能返回 `already-installed`；仅比较 `index.js` 不能证明 `host/`、Client 和 runtime 都已更新。新会话中打开「作业」并验证所需操作，再判定安装完成。

其他拦截状态：`bundle-in-use`（插件运行中不能卸）、`restart-required`（需重启才替换）。

### 判断 Host 是否真加载了新版

比较进程启动时间：

```powershell
Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" | Select CreationDate
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where CommandLine -like "*main.js*"
```

新版（带随宿主启动钩子）：sidecar 应在 DSH 启动后 **几秒内**自动出现。
旧版：sidecar 要等发请求才出现，或干脆没有。

---

## 七、测试

```powershell
cd D:\project\qtaskdo
npx tsc --noEmit                              # 类型检查
node --test                                   # 550 项
node --test dsh-plugin/test/proxy.test.mjs    # 29 项
```

**不要同时跑两个 `node --test`**——假 sidecar 抢端口会卡住 2 分钟。

插件测试覆盖：代理白名单分级、提交三重确认、sidecar 自愈、随宿主启动、`autoStart=false` 不擅自动手、`.env` 来源、作业目录隔离、agent 唤醒（含 AbortSignal 回归）。

---

## 八、待办

### 必须做

1. **验证「交给 agent 作答」端到端** — 技术链路已证明能通（会话创建、prompt 送达、agent 调 `qtaskdo_get_questions`、19 个 step 连续工作），但**上一次真实测试 agent 跑偏了**（翻源码而非答题）。之后改了 prompt、换了干净工作目录、加了 `.git` 标记，**但还没在真实作业上重测过**。

   验收标准：agent 第一个动作是答题（或跑实验脚本），不是翻 qtaskdo 源码；最后调用 `qtaskdo_save_draft` 存草稿。

### 可选

2. **发布到 npm** — 包名 `qtaskdo-dsh-plugin` 未被占用，`private` 已改 `false`。需要 `npm login` 后 `npm publish`。发布后别人能像装其他插件一样装。

3. **把 `homeworkDir` 挪出插件包** — 新版默认作业目录仍在插件包内（`<插件安装目录>/homework`），升级会整个替换包目录，agent 的作业产物会跟着丢。要长期保留就配 `homeworkDir` 指到包外。

### 已知限制

- **Git 装的插件没有版本号**，更新必须显式给完整 40 位 commit，且必须同一仓库目录。
- **面板「一键完成」目前只到草稿**，正式提交要人点两次。这是设计，不是缺陷。
- 学习通考试模块未接入（会触发访问验证）。

---

## 九、踩过的坑（省得再踩）

| 坑 | 真相 |
|---|---|
| 插件改动「没生效」 | 三种拦路状态：`bundle-in-use` / `already-installed` / `restart-required`。先验 hash |
| 本地 tarball 装成符号链接 | 用 `npm pack` 产物，pnpm 会复制进 profile 的 `.pnpm`。`tar -czf` 会丢 `package/` 前缀导致 `locale/` 扁平化 |
| 源码能跑，装上就废 | `node_modules` 禁止 TS 类型剥离。必须预编译 |
| agent 翻源码不做作业 | cwd 在仓库里 → 被注入 `AGENTS.md` 身份。换目录 + `.git` 标记 |
| `sessionController.prompt` 报 `throwIfAborted` | 第二个参数 AbortSignal 是**必需**的。`create()` 只收一个参数 |
| 面板首屏闪错误 | 插件原本只在被调用时才启服务。要在 `apply()` 里 `ctx.effect` 主动 `ensure()`（不 await、失败只记日志） |
| 端口暂时占用导致插件永久失效 | 重启额度耗尽后，手动触发会重置计数 |
| PowerShell here-string 写模板字符串 | `\n` 会被展开成真换行。用 `edit` 工具，或写 `\\n` |
| ASAR 里的文件不能遍历 | 用 `read` 工具，或 `ELECTRON_RUN_AS_NODE=1` + `DSH_NODE_EXECUTABLE` 跑脚本 |

---

## 十、相关文档

- `dsh-plugin/README.md` — 插件使用说明、配置表、安装方式对比
- `docs/adr/0010-agent-bridge-no-builtin-ai.md` — 为什么删掉内置 AI
- `docs/adr/0011-panel-wakes-agent.md` — 面板唤醒 agent 的机制、安全边界、作业目录隔离
- `docs/migrating-to-another-machine.md` — 换电脑清单
- `docs/agents/external-agent-api.md` — 给外部 agent 用的 HTTP API
- GitHub Issue map **#11**（`17rrr/qtaskdo`）— wayfinder 决策地图，10 张子票中 9 张已关，**#15 仍开**（端到端验证）

---

## 十一、一句话交接

服务能跑、面板能用、插件自包含且随 DSH 自动启动，代码与插件已在 `origin/main`。
**剩下的核心工作只有一件：在真实作业上确认 agent 会老老实实答题而不是研究代码。** 做完就关 #15。
