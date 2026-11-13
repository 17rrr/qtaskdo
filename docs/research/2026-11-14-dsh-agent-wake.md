# DSH：程序化创建/唤醒 agent 会话并送入初始提示

调研日期：2026-11-14
调研对象：本机运行中的 DeepSeek Harness `0.2.2-rc.2`（Electron 打包，源码在 `D:\dsh\resources\app.asar\dsh\`）
用途：给 `dsh-plugin/index.js` 的「交给 agent 作答」按钮选实现路径。

## 结论

用 **`ctx.get('sessionController')`**，先 `create({ workspaceId })` 拿 `sessionId`，
再 `prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] })`。

这就是 GUI 里「点新建会话 + 敲一条消息发送」的同款代码路径：会话创建、预设挂载、
模型选择、workspace 归组、GUI 可见性、`followup` 唤醒全部自动正确，
且**不需要插件 import 任何 `@deepseek-ai/dsh-*` 包**。

## 三种路径对比

| 路径 | 结论 |
| --- | --- |
| `sessionController.create` + `prompt` | **首选**。owner 是 controller 自己的 fiber，插件重载不影响会话 |
| `agents.create` + `handle.agent.followup` | 能用，但 owner 是插件 fiber，插件 unload 会连带销毁会话；还得自己挂预设、绑工作区 |
| `subagents` | **排除**。子会话 `origin === 'subagent'`，在 GUI 会话列表里永久隐藏 |
| `schedule.create` + `run` | 内部就是 `sessionController` 的封装，但要伪造 `rrule`，语义变成定时任务 |

## 关键 API

```ts
// 创建
interface SessionCreateRequest {
  workspaceId?: WorkspaceId   // 与 cwd 二选一，同时给 → gateway/bad-request
  cwd?: string
  sessionId?: SessionId       // 省略 = 每次 mint 新的
  agentPreset?: string
}
interface SessionCreateValue { sessionId: SessionId; agentPreset?: string }

// 送提示
interface SessionPromptRequest {
  requestId: SessionRequestId   // 幂等键
  sessionId: SessionId
  mode: 'queue' | 'steer'
  content: readonly PromptContentPart[]   // { type:'text', text } | image | file
  clientTimeZone?: string
}
```

`prompt` 内部：`resolveAgent`（冷会话自动 resume）→ 幂等检查 → `createUserMessage` →
`agent.followup(message)`。**`createUserMessage` 和 `MessageSource` 全由 Host 内部处理**，
所以插件不用 import `@deepseek-ai/dsh-llm`——这一点很关键，见下面「模块解析」。

## 两个必须遵守的约束

### 1. 必须真的发一条 prompt

`dsh-client-ui-workspace/src/client/tree.ts`：

```ts
if (session.origin === 'subagent') return false              // 子会话永久隐藏
if (session.blank && session.id !== current) return false    // 空白会话对非选中隐藏
```

`blank` 只在 `turn/start` 之后才变 false。所以**只 create 不 prompt，用户看不到这个会话**——
按钮看起来就像坏了。一旦 `followup` 让它跑起来，行就出现在列表里。

### 2. 传 `workspaceId` 而不是 `cwd`

`commands.ts` 里只有 `workspace !== undefined` 时才 `await workspace.attachSession(sessionId)`。
传 `cwd` 会话仍可见，但会掉进 "Ungrouped" 组。想落进 `D:\project\qtaskdo` 分组必须传 `workspaceId`
（用 `workspaceRegistry.resolveByPath()` 拿）。解析不到再退回 `cwd`——分组不理想好过交活失败。

`attachSession` 的硬条件：session header 有 `cwd`、`realpath` 能解析、必须是目录、
且严格等于 `workspace.path`。传 `workspaceId` 时 `cwd = workspace.path`，天然满足。

## 错误处理

| 情形 | 错误码 | 处理 |
| --- | --- | --- |
| 没有 sessionController | — | `ctx.get` 返回 undefined，自己抛明确错误 |
| `workspaceId` + `cwd` 同时给 | `gateway/bad-request` | 二选一 |
| `workspaceId` 不存在 | `workspace/not-found` | 退回 cwd |
| 预设冲突 | `agent-preset/conflict` | 不传 `agentPreset` |
| workspace 挂载失败 | `session/workspace-attach-failed` | **会话已创建**，details 里带 sessionId |
| prompt 时会话不存在 | `session/not-found` | — |
| prompt 被拒 | `session/agent-busy` | 重试或改 `mode:'steer'` |
| **无内置超时** | — | create/resume 只受 signal 与 owner fiber 约束，必须自己加超时 |

**清理语义**：sessionController 路径没有 handle 需要 dispose——会话属于 controller 的 fiber。
唯一要处理的是「create 成功但 prompt 失败」留下的 blank 会话：没有公开 API 删除，
只能把 `sessionId` 报给用户。

## 审批与沙箱（重要）

本机 `~/.dsh/profiles/desktop/cordis.patch.yml`：

```yaml
- id: permission
  config:
    presets:
      read-only:          { sandbox: read-only,          approval: ask }
      workspace-write:    { sandbox: workspace-write,    approval: ask }
      danger-full-access: { sandbox: danger-full-access, approval: never }
    defaultPreset: danger-full-access
```

新建会话按 `defaultPreset` 钉权限（`pinInitialPermission` 在 `agent/created` 上 prepend 写入
`permission/preset` + `setSandboxMode` + `setApprovalPolicy`）。

`never` 在 `ApprovalService.decide()` 里**先于** waterfall 直接返回 `'rejected'`，
后注册的 listener 绕不过。也就是说——**本机默认配置下，agent 跑工具根本不问人**：
文件系统随便写，不弹确认。这是真实风险，不是理论风险。

对比：subagent 子会话被硬钉 `approvalPolicy: 'never'`，永远不问人。

**对本需求的判断**：现有设计是对的，不要改。agent 只有读题 + 存草稿，
正式提交锁在「必须带 `x-qtaskdo-ui: 1` 头」之后，而 agent 没有能伪造这个头的工具。
如果将来真要让 agent 提交，必须先 `setApprovalPolicy(session, 'ask')` 并确认有 answerer
接管——但即便设成 `ask`，若该会话没被任何 UI 订阅，waterfall 无 answerer 会返回
`unavailable`，工具调用同样被拒。不建议走这条路。

## 模块解析的坑

插件 import `@deepseek-ai/dsh-llm` 会失败（`ERR_MODULE_NOT_FOUND`），因为：

- 插件目录是**符号链接**（`dsh plugin add` 装的是 link），Node 按 realpath 解析依赖；
- 运行期有拦截（`dsh-app-boot/src/profile-resolution/resolver.ts` 的 `installRuntimeInterception`），
  但它对 linked root 按 **importer 各祖先的 `peerDependencies`** 路由到 installation scope；
- qtaskdo 插件的 `package.json` 原本没有任何 `peerDependencies`，拿不到这条路由。

`sessionController.prompt` 在 Host 内部造消息，完全绕开这个问题。
（声明 `Config` 需要 schemastery，那条走的是 `createRequire` 锚定 profile 目录，见 ADR 0011。）

## 未实测项

- `ctx.get('sessionController').create()` 在真实 Host 里调通（签名与实现都读过，未实跑）。
  依据：`@Remote` 装饰器只写 marker，不改方法语义。
- 「create 成功但 prompt 失败」留下的 blank 会话确实不可见（依据 `tree.ts` 与 `list.ts`，未在 GUI 实测）。
- `requestId` 幂等在跨进程重启后仍生效（依据 session log 的 receipts 恢复，未实测）。
- `uiWorkspace.openSession()` 能否从插件 client 侧调用（只读了签名，未实测）。
