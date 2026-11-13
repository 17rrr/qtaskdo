# ADR 0011：面板按钮唤醒 agent 作答

- 状态：已采纳
- 日期：2026-11-14
- 相关：ADR 0010（qtaskdo 不内置 AI）

## 背景

ADR 0010 把内置 AI 删掉之后，qtaskdo 只剩「取题」和「写回答案」两件事，
答案从哪来变成了一个缺口。用户要的是「一键完成」：在作业面板上点一下，
agent 就去把这份作业做了。

问题在于插件怎么把一个已经存在的 agent 拉起来干活。

## 决策

用 **`sessionController.create()` + `sessionController.prompt()`**，
在 Host 插件里新建一个普通会话，把题目和作业 ID 一起投给它。

```js
const created = await sessionController.create({ workspaceId });
await sessionController.prompt({
  requestId, sessionId: created.sessionId, mode: 'queue',
  content: [{ type: 'text', text: prompt }],
});
```

## 为什么不是别的

- **`agents.create()` + `followup()`**：能跑，但 owner 是插件的 fiber——
  插件重载会把用户的会话一起销毁。还得自己挂 preset、自己绑工作区。
- **`subagents`**：子会话 `origin === 'subagent'`，在 GUI 会话列表里**永久隐藏**。
  用户看不到 agent 在干什么，等于没有「一键完成」。
- **`schedule`**：内部就是 `sessionController.create` + `attachSession` + `followup` 的封装，
  但要伪造 `rrule`，语义上变成「定时任务」。
- **让插件自己 `import '@deepseek-ai/dsh-llm'` 造消息**：本机解析不到——
  插件目录是符号链接，Node 按 realpath 解析依赖；运行期的拦截按 `peerDependencies`
  路由，而本插件没有声明。`sessionController.prompt` 在 Host 内部造消息，绕开了这个问题。

## 两个必须遵守的约束

1. **必须真的发一条 prompt。** 只 `create` 不 `prompt` 会留下一个 blank 会话，
   而 blank 会话在列表里对用户是隐藏的（`blank` 只在 `turn/start` 之后才变 false）。
   用户会以为按钮坏了。
2. **传 `workspaceId` 而不是 `cwd`。** 只有前者会触发 `attachSession`，
   会话才会落进 `D:\project\qtaskdo` 这一组；传 `cwd` 会掉进 Ungrouped。
   解析不到工作区时退回 `cwd`——分组不理想好过交活失败。

## 安全边界不变

本机 `defaultPreset` 是 `danger-full-access + approval: never`，
所以 agent 跑工具完全不问人。这对「读题 + 存草稿」可以接受，对「正式提交」不行。

因此：

- agent 只有 5 个工具，**没有提交入口**；
- 提交必须走带 `x-qtaskdo-ui: 1` 的 UI 代理（跨站表单发不出自定义头），
  服务端还要 `confirm=true`，界面上还要二次点击确认；
- prompt 里明确写了「不要尝试正式提交」。

如果将来真要让 agent 提交，必须先给那个会话 `setApprovalPolicy(session, 'ask')`
并确认有 answerer 接管——但这不是现在的目标。

## 不收紧作业会话的工具

一开始想过注册一个只含「读题 + 存草稿」的专用预设，把 `pwsh` / `write` 砍掉，
避免 agent 去翻源码而不是答题。**这个想法被否掉了。**

原因：作业里有一类是**实验作业**——要真的跑脚本、处理文件、做图像处理、生成报告。
砍掉工具，这类作业就直接做不了。用「防跑偏」的收益换掉「实验作业不可用」，
是明显的亏本买卖。

所以 `agentPreset` 默认为空，作业会话拿到完整工具集。
「agent 过度研究」用 prompt 约束解决（明确写「不需要操作电脑的作业，不要翻源码或建临时脚本」），
不用砍工具解决。真想收紧时才配 `agentPreset`。

## 一个真实的坑：prompt 的 signal 参数

`sessionController.prompt(request, signal)` 的第二个参数是**必需**的 AbortSignal，
源码第一行就是 `signal.throwIfAborted()`。只传 request 会抛
`Cannot read properties of undefined (reading 'throwIfAborted')`。

这个错误的位置很迷惑：会话**已经建好了**，才在 prompt 阶段炸，所以表现为
`agent-prompt-failed` 并带着 `sessionId`，看起来像是 prompt 内容有问题。
传 `AbortSignal.timeout(ms)` 即可。注意 `create(request)` 只收一个参数，不需要 signal。

## 作业会话必须有自己干净的工作目录

最初把会话的 `cwd` 设成了 `qtaskdoDir`（即 `D:\project\qtaskdo`）。结果第一次真实
测试就翻车：agent 不去答题，而是翻 qtaskdo 源码、写临时脚本、跑 codegraph。

根因在会话日志里一眼可见——agent 启动时被注入了这些：

```
<system-reminder>
The following workspace instructions may be relevant to your work...
Instructions from: AGENTS.md

# qtaskdo

Private project repository.

## Agent skills

### Issue tracker

Issues live as GitHub Issues in this repo...
```

它拿到的是「你是这个私有仓库的维护者」这套身份，自然会去维护仓库。
**这不是 prompt 能压住的**——那是它在第一次思考之前就看到的东西。

所以作业会话现在跑在**插件安装目录下的 `homework/`**：
`~/.dsh/profiles/<profile>/node_modules/qtaskdo-dsh-plugin/homework/`。

用插件安装目录而不是源码目录，是为了**对别人也成立**：别人装完插件，那个目录
天然没有 `.git`、没有 `AGENTS.md`、没有开发 skill，也不受开发者仓库布局影响。

**只换目录还不够。** DSH 判断项目根是「从 cwd 向上找 `.git`」，再把根到 cwd
整条链上的 `AGENTS.md` 读进上下文（`findProjectRoot` + `ancestorChain`）。
实测三种情况：

```
cwd = qtaskdo/data/homework          项目根 = D:\project\qtaskdo   ← 污染
cwd = qtaskdo/dsh-plugin/homework    项目根 = D:\project\qtaskdo   ← 还是污染
cwd = 任意目录 + .git 标记            项目根 = 该目录本身            ← 干净
```

所以插件会在作业目录里放一个**空的 `.git` 目录**当标记，把项目根钉住。
那不是真仓库，只是个标记。实验作业的产物落在同一目录；要换位置配 `homeworkDir`
（标记会自动创建）。

工作区分组仍尽量挂到那个目录上（传 `workspaceId` 才会 `attachSession`），
解析不到就退回 `cwd`。

## 后果

- 点「交给 agent 作答」会新建一个会话，用户能在会话列表里看到它边做边存草稿。
- 同一份作业连点两次会被 `pending` 集合挡掉（409），不会派两遍活。
- `create` 成功但 `prompt` 失败时，错误信息里会带上 `sessionId`——
  那个 blank 会话用户看不见，必须报出来才知道发生了什么。
- Host 的 `create`/`prompt` 没有内置超时，插件侧用 `requestTimeoutMs` 兜底。
