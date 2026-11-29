# qtaskdo DSH 插件

在 DSH 内使用 qtaskdo 的学习通作业能力：填学习通账号、同步作业、取题交给 agent 作答、
保存草稿，以及人工确认后正式提交。

qtaskdo 的定位是 **AI agent 与学习通之间的通信层**（对标 `gh` CLI 之于 GitHub）：
它不持有任何模型密钥，答案由 agent 生成，qtaskdo 只负责连学习通、存本地作业、
把答案写回草稿或提交。

## 组成

- **Host 插件**（`index.js`）注册 5 个 agent 工具，并提供同源代理与「唤醒 agent」路由。
- **Client 插件**（`client.js`）在左侧栏加「作业」面板：账号设置、状态、作业列表、详情。
- **qtaskdo sidecar**：独立进程，通过 `baseUrl`（默认 `http://127.0.0.1:8787`）访问。

### agent 工具

| 工具 | 作用 |
|---|---|
| `qtaskdo_status` | 查看是否在线、学习通登录状态、账号来源、最近错误 |
| `qtaskdo_list_assignments` | 列出作业（默认只列 pending） |
| `qtaskdo_get_questions` | 只读取题，不调用模型、不写学习通 |
| `qtaskdo_sync` | 立即同步；仅成功返回计数，失败或取消不伪装成零新增 |
| `qtaskdo_save_draft` | 把答案保存为学习通草稿（`tempSave=true`） |

### 面板

- **首次配置引导**：没填过账号时，面板首屏就是账号密码表单。
- **账号设置卡**：已配置时显示脱敏账号与来源；`.env` 里有账号时只读。
- **状态条**：学习通登录状态（未配置 / 未验证 / 已登录 / 账号或密码错误 / 需要验证码 / 网络不通）。
- **立即同步**：不等 30 分钟轮询。
- **拉取范围**：列表上方可选「仅未完成」或「全部作业」，选择存在浏览器本地；
  只改变面板读取的本地作业范围，不改变学习通同步只导入可行动作业的规则。
- **显示条数**：列表上方可选全部 / 10 / 50 / 100，选择存在浏览器本地。
  只截断**显示**——作业照常全量入库，agent 工具与 API 不受影响；排序沿用
  截止时间由近到远，所以「10 条」是最紧急的 10 份。截断时会显示
  「显示前 10 条（待办共 47 条）」，被藏起来的作业不会留在批量勾选里。
- **批量操作**：多选后标记完成 / 忽略 / 删除本地记录。
- **操作可用性**：详情按服务端的草稿/正式提交规则显示按钮及禁用原因。无法取得规则时保持只读；保存草稿、启动会写草稿的 agent 和正式提交不会绕过服务端校验。
- **交给 agent 作答**：新建一个会话，把题目和作业 ID 一起投给它，用户在会话列表里
  能看到它逐题作答并保存草稿。
- **预览学习通草稿**：打开待办作业的详情，点击「预览学习通草稿」逐题查看题干、选项和学习通已保存的答案。Agent 保存后可在这里刷新，也可以关闭详情后重新打开。填空题会保留每个空的位置。

## 安装

**DSH Desktop：** 从侧栏打开 **插件 → 添加插件（Plugins → Add plugin）**，输入发布包
`.tgz` 的绝对路径，核对预览中的包名 `qtaskdo-dsh-plugin` 后安装、启用。若桌面版本只接受
已发布的包地址，使用同一产物的 tarball URL 或已发布的 registry 包；不要选择源码目录或
手改 profile。检查安装结果的 `application`/`warnings`；若提示需重启，完全退出并重新打开 DSH。

**从本仓库制作安装包：** 在仓库根目录安装开发依赖后执行：

```powershell
npm --prefix dsh-plugin run pack:local
Get-ChildItem -LiteralPath .\dsh-plugin -Filter 'qtaskdo-dsh-plugin-*.tgz' | Select-Object FullName
```

**CLI 管理的 profile：** 仅在目标 DSH CLI 版本支持 `plugin add` 且你使用的是 CLI 管理的
profile 时使用下面的命令；`$archive` 是上面产物的绝对路径。不要把它作为安装到当前 Desktop
profile 的默认命令，保留的桌面 profile 有初始化和完全退出等前置条件。

```powershell
$profileName = Read-Host 'CLI 管理的 profile 名称'
$archive = (Resolve-Path (Read-Host 'tarball 路径')).Path
dsh plugin --profile $profileName add $archive
```

安装后查看侧栏的「作业」入口。在新会话中测试只读的 `qtaskdo_status`；不需要先触发真实作业写入。
依据：[同版插件管理页](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/client/ui-plugin-manager/README.md)、
[安装来源解析](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/boot/plugin-manager/src/install-spec.ts)。

### 为什么不需要额外安装 Node

sidecar 用宿主自己的 Electron 运行时启动（`process.execPath` +
`ELECTRON_RUN_AS_NODE=1`，实测 node 24.x，`node:sqlite` 可用）。
装了 DSH 就一定有这个运行时。PATH 里的 `node` 只是最后兜底。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8787` | qtaskdo HTTP 地址 |
| `qtaskdoDir` | **自动推导** | 仅开发布局（插件在 `<qtaskdo>/dsh-plugin`）下推导；装进 profile 后为空，走内置 `runtime/` |
| `autoStart` | `true` | 8787 不在跑时由插件启动 qtaskdo |
| `requestTimeoutMs` | `120000` | HTTP 请求超时（也用作创建会话的超时） |
| `workspaceId` | 空 | 「交给 agent 作答」时新会话所属工作区；留空用作业工作区 |
| `agentPreset` | 空 | 作业会话的 agent 预设；**留空用默认预设**，保留全部工具 |
| `homeworkDir` | `<插件安装目录>/homework` | 作业会话的工作目录；**不要指向 qtaskdo 源码目录** |

**全部默认值都可用。** 换电脑、换用户名、换盘符都不用改配置。

### qtaskdo HTTP 认证（不是学习通账号）

默认回环服务不需要密码。需要认证时，在**启动 DSH 的环境**注入 `QTASKDO_HTTP_PASSWORD`，
不要写进插件普通配置。插件自启的子进程会得到相同的 `HTTP_PASSWORD`；若复用独立服务，
请在该服务端另行设置一致的 `HTTP_PASSWORD`。已运行的外部进程不会被修改；鉴权失败不会
误判为离线、另起一个进程。未配置插件凭据时仍保留 sidecar 自己的环境和数据目录 `.env`。

**从旧版本迁移：** 升级并重新加载插件。旧行存在非空 `httpPassword` 时仍使用原口令；
Host 会把它导入当前实例和服务地址专属的 DSH 凭据记录，独立读回核对无误后，才通过
`configEditor` 把同一行的原值替换成非密钥引用。配置编辑可能使本插件重新激活一次。
此后显式的 `QTASKDO_HTTP_PASSWORD` 优先于受管记录；改了地址不能沿用另一地址的记录。
已有受管引用但凭据未能读取时会报错，而不是启动匿名服务。

若现有记录或环境与旧口令冲突、行被修改、口令继承自上层、或服务不可用，原配置不删，
原因记在数据目录的 `sidecar.log`（不含口令）。恢复 DSH 的 credentials/configEditor 后重新
加载即可重试。自行管理部署的用户也可以把同一口令持久放入启动器的秘密环境配置，经
`qtaskdo_status` 验证连通后，从**原来声明该配置的部署源**移除旧字段并重新部署；不要
直接改正在运行的桌面 profile。仅设置环境变量不代表原配置已被清除。学习通凭据不参与这项迁移。

官方契约：[credentials](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/credentials/credentials/README.md)、
[configEditor](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.3/packages/boot/config-editor/README.md)。

### 为什么分发 tarball

本地目录安装链接到开发树，`files` 白名单不会过滤开发文件；换机器后这个链接也不存在。
`npm pack` 生成的 tarball 保持 npm 需要的 `package/` 布局，并内含 Host、Client 和运行时；
安装后不依赖源码目录。开发者发布前可用 `npm pack --dry-run --ignore-scripts` 核对已有产物。

### `runtime/` 为什么在版本库里

`runtime/` 是 qtaskdo 服务代码编译后的产物，**随包提交**。原因是
`prepare-runtime.mjs` 要读插件目录**外面**的 `../../src`——从 git 装的时候
pnpm 只 checkout `dsh-plugin` 这个子目录，那里根本没有 `src/`，也就没有任何
构建步骤能生成它。不提交的话结果是「装得上、永远起不来」。

改动 `src/` 之后要重新生成并一起提交：

```powershell
cd dsh-plugin && npm run prepare-runtime
git add runtime && git commit
```

脚本会做三件事：`tsc` 编译、复制 `public/`、写一个最小 `runtime/package.json`
（**不**复制仓库那份，否则会把 `typescript` 等 devDependencies 带进用户机器），
最后删掉编译出来的 `*.test.js`。

### 作业会话的工作目录

点「交给 agent 作答」时，新会话的工作目录是**插件安装目录下的 `homework/`**：

```
~/.dsh/profiles/<profile>/node_modules/qtaskdo-dsh-plugin/homework/
```

**不是** qtaskdo 源码目录。这一点踩过坑：最初 `cwd` 设成了开发者本机的
qtaskdo 仓库根目录，结果 agent 一启动就被注入那个仓库的 `AGENTS.md`
（「Private project repository」）和整套开发 skill，于是它把自己当成仓库维护者——
翻源码、写临时脚本、跑 codegraph，就是不做作业。prompt 压不住这个，
那是它启动时看到的身份。

用**插件安装目录**而不是源码目录的好处是**对别人也成立**：别人装完插件，那个目录
天然没有 `.git`、没有 `AGENTS.md`、没有开发 skill，也不受开发者仓库布局影响。

#### 这个目录会被注册成 DSH 工作区

插件加载时（以及每次交活前）调用 `workspaceRegistry.create(<作业目录>, '作业')`，
把作业目录注册成一个工作区。所以**装完重启 DSH，左侧栏就能看到「作业」分组**，
不用先点按钮。

为什么必须主动注册：`resolveByPath()` 只查不建。作业目录是插件自己新建的，
注册表里当然没有它，只查的话永远解析不到，会话会掉进 Ungrouped——这正是
0.2.0 的真实行为。`create()` 对同一路径是幂等的，重复调用不会产生重复分组。

三级兜底，**永远不会掉进 Ungrouped**：

1. 自己的「作业」工作区
2. 建不出来（权限、realpath 失败）→ DSH 的默认工作区
3. 连默认工作区都拿不到 → 才传 `cwd`

想直接用 DSH 默认工作区而不建新分组，把 `workspaceId` 配成那个工作区的 id 即可。

> ⚠️ **升级会清空作业产物。** pnpm 升级插件是整个替换包目录，
> `homework/` 里的实验报告、脚本产物会一起没。要长期保留就配 `homeworkDir`
> 指到包外（例如 `DSH_HOME/storages/qtaskdo/homework`）。

#### 那个 `.git` 目录是干什么的

DSH 判断「项目根」是**从 cwd 向上找 `.git`**，再把项目根到 cwd 整条链上的
`AGENTS.md` / `CLAUDE.md` 全部读进上下文
（`@deepseek-ai/dsh-agent-instructions` 的 `findProjectRoot` + `ancestorChain`）。

所以只换目录**不够**——向上仍可能碰到别的 `.git`。插件会在作业目录里放一个
**空的 `.git` 目录**当标记，把项目根钉在这里，向上遍历到此为止。实测：

```
cwd = <仓库>/data/homework          项目根 = <仓库>     ← 污染
cwd = <仓库>/dsh-plugin/homework    项目根 = <仓库>     ← 还是污染
cwd = 任意目录 + .git 标记            项目根 = 该目录本身  ← 干净
```

那不是真的 git 仓库，只是个标记，别在里面跑 git 命令。
实验作业的产物就落在这个目录下；要换位置就配 `homeworkDir`（标记会自动创建）。

### 为什么不收紧作业会话的工具

作业里有一类是**实验作业**：要真的跑脚本、处理文件、做图像处理、生成报告。
把 `pwsh` / `write` 砍掉，这类作业就直接做不了。

所以 `agentPreset` 默认为空，作业会话拿到的是完整工具集。
代价是 agent 可能「过度研究」——比如去翻 qtaskdo 源码而不是直接答题。
这一点靠 prompt 约束（明确写「不需要操作电脑的作业，不要翻源码或建临时脚本」），
不靠砍工具。真想收紧时才配 `agentPreset`。

### sidecar 生命周期

- 8787 已在跑就复用，只停止自己启动的进程。
- 进程崩溃后按 1s / 2s / 4s / 8s / 30s 退避自动重启，最多 5 次。
- 端口不通但进程还在（例如卡在验证码页）时，杀掉重来而不是干等超时。
- 输出写到 `<qtaskdoDir>/data/sidecar.log`，超过 2 MiB 滚动为 `.1`；
  启动超时时会把最近几行贴进错误信息。
- **sidecar 的 cwd 是数据目录，不是插件包。** Windows 上进程的当前目录会锁住
  那个目录，pnpm 升级要整个替换插件包时 `rename` 会直接 `EPERM`——实测装不上
  新版。服务本身不依赖 cwd（代码用 `import.meta.url` 定位，数据走 `DATA_DIR`）。
- **用哪个 Node**：优先 `QTASKDO_NODE`，其次宿主自己的 Electron 运行时
  （`process.execPath` + `ELECTRON_RUN_AS_NODE=1`，实测 node 24.x，
  `node:sqlite` 可用），最后才用 PATH 里的 `node`。所以**只装 DSH、不装 Node
  的机器也能跑**。

## 边界

- **正式提交只能由人做**：没有 agent 提交工具。Host 代理与 qtaskdo 服务端都会要求
  `x-qtaskdo-ui: 1`（跨站表单发不出自定义头），同时还要求 `confirm=true`，
  界面上还要在「正式提交」之后再点「确认提交」。
- 代理白名单按风险分级：只读不需要标记；`sync` / 批量 / `PATCH` / `DELETE` / `settings`
  需要界面标记；`submit` 也需要。
- 学习通账号密码由 qtaskdo 保存在本机 `data/settings.json`，插件不接触明文；
  面板只显示脱敏账号。

## 测试

```powershell
node --test dsh-plugin/test/proxy.test.mjs
```

覆盖：代理白名单分级、submit 需界面标记、sidecar 自动启动、日志落盘、
被外部杀掉后自愈、「交给 agent 作答」的会话创建与 prompt 内容、
工作区分组回退、prompt 失败时回报 sessionId。
