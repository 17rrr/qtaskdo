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
| `qtaskdo_sync` | 立即触发一轮同步 |
| `qtaskdo_save_draft` | 把答案保存为学习通草稿（`tempSave=true`） |

### 面板

- **首次配置引导**：没填过账号时，面板首屏就是账号密码表单。
- **账号设置卡**：已配置时显示脱敏账号与来源；`.env` 里有账号时只读。
- **状态条**：学习通登录状态（未配置 / 未验证 / 已登录 / 账号或密码错误 / 需要验证码 / 网络不通）。
- **立即同步**：不等 30 分钟轮询。
- **批量操作**：多选后标记完成 / 忽略 / 删除本地记录。
- **交给 agent 作答**：新建一个会话，把题目和作业 ID 一起投给它，用户在会话列表里
  能看到它逐题作答并保存草稿。

## 安装

**别人拿到这个包，只需要一条命令**，不需要 qtaskdo 源码、不需要 Node：

```powershell
dsh plugin --profile desktop add qtaskdo-dsh-plugin
```

还没发布到 npm 时，从 git 或本地 tarball 装：

```powershell
# 从仓库子目录装（runtime/ 已随包提交，不需要构建）
dsh plugin --profile desktop add github:17rrr/qtaskdo#path:dsh-plugin
# 或
npm pack && dsh plugin --profile desktop add ./qtaskdo-dsh-plugin-0.3.0.tgz
```

安装后 profile 的 `dsh.profile.bundles` 会自动加入 `qtaskdo-dsh-plugin`。
Client 改动支持 HMR；**Host `index.js` 改动需要重启 DSH** 才生效。

**装完应该看到什么**：重启 DSH 后，左侧栏出现「作业」分组，面板显示作业列表。
不需要先点任何按钮，也不需要配任何路径。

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
| `httpPassword` | 空 | 可改用环境变量 `QTASKDO_HTTP_PASSWORD` |
| `workspaceId` | 空 | 「交给 agent 作答」时新会话所属工作区；留空用作业工作区 |
| `agentPreset` | 空 | 作业会话的 agent 预设；**留空用默认预设**，保留全部工具 |
| `homeworkDir` | `<插件安装目录>/homework` | 作业会话的工作目录；**不要指向 qtaskdo 源码目录** |

**全部默认值都可用。** 换电脑、换用户名、换盘符都不用改配置。

## 安装方式：为什么必须用包安装，而不是指向本地目录

**不要用 `dsh plugin add <本地目录>`**，那样装出来是**符号链接**，指向你的开发目录。
结果：装的那份和源码是同一份文件，改代码即时生效（开发方便），但

- 依赖解析按 realpath 走，插件内 `import '@deepseek-ai/*'` 会 `ERR_MODULE_NOT_FOUND`；
- 作业目录（`import.meta.url` 推导）会落回你的源码树；
- **别人拿不到**——链接指向你的机器。

正确做法是装**打包产物**，pnpm 会在 profile 自己的 `.pnpm` 里复制一份，
再建一个**相对**符号链接：

```powershell
cd dsh-plugin
npm pack                                   # 生成 qtaskdo-dsh-plugin-0.3.0.tgz
dsh plugin --profile desktop add ./qtaskdo-dsh-plugin-0.3.0.tgz
```

装完验证形态：

```powershell
(Get-Item "$env:DSH_PROFILE_DIR\node_modules\qtaskdo-dsh-plugin").LinkType
# 期望为空 → 真实目录
```

| 来源 | 装出来 | 别人能用 |
| --- | --- | --- |
| `link:<本地目录>` | 符号链接指向开发目录 | ✗ |
| `file:...tgz`（本地 tarball） | profile 内 `.pnpm` 复制 + 相对链接 | ✓ |
| npm registry | profile 内真实目录 | ✓ |
| git URL（`github:...#path:dsh-plugin`） | profile 内真实目录 | ✓ |

> 注意：用 `tar -czf` 手工打包**会丢掉 `package/` 根前缀**，导致 `locale/` 被扁平化到根目录。
> 必须用 `npm pack` 生成规范 tarball。

发布到 npm 还需要：`private` 改成 `false`（已改）、`npm login`、然后 `npm publish`。
包名 `qtaskdo-dsh-plugin` 在 npmjs 上目前未被占用。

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

- **正式提交只能由人做**：没有 agent 提交工具。`POST .../submit` 必须带
  `x-qtaskdo-ui: 1`（跨站表单发不出自定义头），且 qtaskdo 服务端仍要求 `confirm=true`，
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
