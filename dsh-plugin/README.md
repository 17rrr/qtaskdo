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

```powershell
dsh plugin --profile desktop add D:\project\qtaskdo\dsh-plugin
```

安装后 profile 的 `dsh.profile.bundles` 会自动加入 `qtaskdo-dsh-plugin`。
Client 改动支持 HMR；**Host `index.js` 改动需要重启 DSH** 才生效。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `baseUrl` | `http://127.0.0.1:8787` | qtaskdo HTTP 地址 |
| `qtaskdoDir` | **自动推导** | `autoStart=true` 时启动 qtaskdo 的目录；留空则从插件自身位置推导（插件在 `<qtaskdo>/dsh-plugin`） |
| `autoStart` | `true` | 8787 不在跑时由插件启动 qtaskdo |
| `requestTimeoutMs` | `120000` | HTTP 请求超时（也用作创建会话的超时） |
| `httpPassword` | 空 | 可改用环境变量 `QTASKDO_HTTP_PASSWORD` |
| `workspaceId` | 空 | 「交给 agent 作答」时新会话所属工作区；留空按作业目录解析 |
| `agentPreset` | 空 | 作业会话的 agent 预设；**留空用默认预设**，保留全部工具 |
| `homeworkDir` | `<插件安装目录>/homework` | 作业会话的工作目录；**不要指向 qtaskdo 源码目录** |

### 路径不写死，换电脑不用改配置

`qtaskdoDir` 与 `homeworkDir` 都从插件自身位置推导（`import.meta.url`）：
`dsh plugin add` 装的是符号链接，Node 把它解析到真实路径。

换盘符（`D:` → `E:`）、换用户名、把项目挪到别处，`cordis.patch.yml` 都不用动。
只有把插件目录从 qtaskdo 里拆出去单独放时，才需要显式配 `qtaskdoDir`。

完整迁移清单见 [../docs/migrating-to-another-machine.md](../docs/migrating-to-another-machine.md)。

### 作业会话的工作目录

点「交给 agent 作答」时，新会话的工作目录是**插件安装目录下的 `homework/`**：

```
~/.dsh/profiles/<profile>/node_modules/qtaskdo-dsh-plugin/homework/
```

**不是** qtaskdo 源码目录。这一点踩过坑：最初 `cwd` 设成了 `D:\project\qtaskdo`，
结果 agent 一启动就被注入本仓库的 `AGENTS.md`（「Private project repository」）
和整套开发 skill，于是它把自己当成仓库维护者——翻源码、写临时脚本、跑 codegraph，
就是不做作业。prompt 压不住这个，那是它启动时看到的身份。

用**插件安装目录**而不是源码目录的好处是**对别人也成立**：别人装完插件，那个目录
天然没有 `.git`、没有 `AGENTS.md`、没有开发 skill，也不受开发者仓库布局影响。

#### 那个 `.git` 目录是干什么的

DSH 判断「项目根」是**从 cwd 向上找 `.git`**，再把项目根到 cwd 整条链上的
`AGENTS.md` / `CLAUDE.md` 全部读进上下文
（`@deepseek-ai/dsh-agent-instructions` 的 `findProjectRoot` + `ancestorChain`）。

所以只换目录**不够**——向上仍可能碰到别的 `.git`。插件会在作业目录里放一个
**空的 `.git` 目录**当标记，把项目根钉在这里，向上遍历到此为止。实测：

```
cwd = qtaskdo/data/homework          项目根 = D:\project\qtaskdo   ← 污染
cwd = qtaskdo/dsh-plugin/homework    项目根 = D:\project\qtaskdo   ← 还是污染
cwd = 任意目录 + .git 标记            项目根 = 该目录本身            ← 干净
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
