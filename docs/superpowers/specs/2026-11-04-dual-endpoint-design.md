# 双协议端适配设计（NapCat + SnowLuma）

- 日期：2026-11-04
- 状态：待评审
- 前情：`2026-10-27-napcat-detection-design.md` 修好了 NapCat 的检测与接入；本设计把它变成"协议端"这个概念下的一个实现，并接入第二个实现。

## 1. 背景

现在 `src/napcat/` 有 1,806 行，`web/api.ts` 里有 `NapCatSetup` 接口和四条 `/api/napcat/*` 路由，面板里硬编码了五个 NapCat 状态标签。也就是说：**接缝已经存在，但整条缝被 NapCat 塑形了**——方法名、状态枚举、路由、中文文案全是 NapCat 的形状。

要接第二个协议端（SnowLuma），有两种做法：再写一套并列的代码，或者把"协议端"抽象出来。前者在接第三个协议端时会变成第三次复制粘贴。

## 2. 动机：两者到底有多像

| 维度 | NapCat | SnowLuma |
|---|---|---|
| 协议 | OneBot v11（反向 WS） | OneBot v11（反向 WS） |
| 配置形状 | `config/onebot11_<QQ>.json` 的 `networks.websocketClients[]` | `config/onebot{,_<uin>}.json` 的 `networks.wsClients[]` |
| 字段名 | `token` / `messagePostFormat` / `reconnectInterval` | `accessToken` / `messageFormat` / `reconnectIntervalMs` |
| 进程模型 | 我们拉起 NapCat（它能自己起 QQ） | 我们拉起注入器，**QQ 必须由用户先跑** |
| 登录二维码 | 写 `<installDir>/cache/qrcode.png` | **没有**；扫码在它自带 WebUI（5099）或 Docker noVNC（6081）里 |
| 自带管理界面 | WebUI 6099 | WebUI 5099 |
| 状态机 | 五态，含 `waiting_qrcode` / `qrcode_scanned` | 没有登录阶段概念 |
| 许可 | 自有 Limited Redistribution | 自有 Source-Available Non-Commercial v1.0 |

**结论：两者只有"往配置里写一条反向 WS 客户端"这一件事真正同构，其余能力是子集关系。** 因此接口不能假设"每个协议端都有二维码"，也不能假设状态枚举相同。

## 3. 目标与非目标

**目标**

1. 面板同时支持两个协议端；任一时刻只有一个"启用"，避免两份事件流。
2. 新增第三个协议端时，**API 与面板零改动**，只需新增一个目录。
3. NapCat 的现有行为（含刚修好的检测、WebUI 兜底、二维码）不退化。

**非目标**

- 不做"同时启用两个"（见 §4.3 的互斥理由）。
- 不枚举 QQ 进程判断"QQ 没在跑"。跨平台枚举进程成本高、易误判，改为在提示文案里写清 SnowLuma 的前置条件。
- 不支持 Docker / 远程部署形态的起停（配置路径在容器内，我们只管本机）。
- 不改 `src/onebot/`（协议层，322 行，与厂商无关）。

## 4. 架构

```mermaid
flowchart TB
  subgraph main["main.ts（接线）"]
    CFG[config]
  end
  subgraph reg["src/endpoint/registry.ts"]
    R[registry<br/>activeId / list / setActive]
  end
  subgraph adapters["src/endpoint/*（每个协议端一个目录）"]
    N[napcat/adapter]
    S[snowluma/adapter]
  end
  shared["endpoint/spawn.ts<br/>spawn · 收日志 · 停进程树<br/>（第 3 步才抽，两个消费者都出现后）"]
  api["web/api.ts<br/>/api/endpoints/*"]
  panel["public/app.js<br/>按 capabilities + stage 渲染"]

  main --> reg
  reg --> N
  reg --> S
  N --> shared
  S --> shared
  reg --> api
  api --> panel
  meta[(SQLite meta<br/>active_endpoint)]
  reg --> meta
```

### 4.1 接口（`src/endpoint/types.ts`）

```ts
export type Severity = 'ok' | 'warn' | 'muted';

/** 面板只渲染 label 与 severity，不认识 key —— key 仅供测试与日志 */
export interface StageView {
  key: string;
  label: string;
  severity: Severity;
}

/** 能力声明：面板按它决定显示哪些按钮，不做厂商判断 */
export interface Capabilities {
  configure: boolean;
  control: boolean;
  qrcode: boolean;
  webui: boolean;
}

export interface EndpointStatusView {
  stage: StageView;
  hint: string;
  /** 本程序期望它连的地址，面板要显示给用户 */
  targetUrl: string;
  installDir: string | null;
  configDir: string | null;
  /** 键用通用 id（NapCat 是 QQ 号，SnowLuma 是 uin） */
  accounts: Array<{ id: string; configPath: string }>;
  /** 有 webui 能力时的地址；否则 null */
  webui: WebuiInfo | null;
}

export interface ProcessView {
  state: 'stopped' | 'starting' | 'running' | 'exited';
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  logTail: string[];
  /** 该协议端自己的登录阶段；没有这个概念时为 null */
  loginPhase: { key: string; label: string } | null;
  hasQrcode: boolean;
  spawnedAuxCount: number;
}

export interface ConfigureResult {
  account: string;
  configPath: string;
  changed: boolean;
  backupPath: string | null;
  error: string | null;
}

export interface EndpointAdapter {
  readonly id: EndpointId;
  readonly label: string;
  readonly capabilities: Capabilities;
  detect(): EndpointStatusView;
  configure(account: string | null): ConfigureResult[];
  process(): ProcessView;
  control(action: 'start' | 'stop'): Promise<ProcessView>;
  /** 仅在 capabilities.qrcode 为真时有意义 */
  qrcode(): string | null;
}
```

两处偏离现有形状的地方，都是被迫的：`accounts` 的键从 `qq` 改成 `id`（SnowLuma 用 uin）；`loginPhase` 从联合类型改成 `{ key, label } | null`（SnowLuma 没有这个概念，写 `null`）。

`WebuiInfo` 从 `napcat/setup.ts` 移到 `types.ts`——它描述的是"厂商自带 WebUI"，与 NapCat 无关。

### 4.2 注册表与"当前启用"

- `activeId` 存 SQLite meta（键 `active_endpoint`），复用现有 `store.getMeta/setMeta`。**不新增环境变量。**
- 默认选择优先级：**已连接** > **已配置** > **已安装** > NapCat。取第一个命中的；都不命中时仍返回 NapCat 的 `not_installed`（它是最常见的入口）。
- **探测抛错的适配器（stage `error`）不参与这个推断。** 它既不是「已安装」也不是「未安装」，让它参与会让一个崩掉的实现压过干净报告未安装的那个，抢到 active。连 `id` 都读不到的适配器直接跳过、不列入列表——没有 id 就无法寻址。
- "已配置"由 stage 直接判定（`configured_offline` / `connected`），不给接口加方法。
- `registry.list()` 内对每个适配器单独 `try/catch`：一个适配器抛错只会变成一条 `severity: 'warn'` 的 stage，不能拖垮另一个，也不能让 `/api/endpoints` 500。

### 4.3 互斥：为什么只能启用一个

两个协议端同时指向同一个 OneBot 端口会各自推一份事件流。我们按 `messageId` 去重只能挡住同一批内的重复，跨连接的时间差会让同一条消息进两个批次，产出两条待办。

所以：

- 面板上一个"当前启用"的选择，其余适配器仍显示自己的状态（让用户知道"另一个也装好了"），但**不显示"写入配置"按钮**，改为提示"已由 NapCat 接管"。
- 检测到多个已配置时，`/api/endpoints` 返回 `conflicts: ['snowluma']`（非 active 但已配置的 id），面板显示一行警告。
- **切换 active 不会去改对方的配置文件**（不会把另一个协议端的 `wsClients` 条目改成 `enabled:false`）。那是用户的文件，我们只在用户点"写入配置"时动自己那一条。代价是：若用户手工把两边都配好，两边都会真的连上来，此时靠上面那条冲突警告提醒。这是刻意的取舍——静默改写另一个工具的配置比多条警告更糟。

## 5. API 契约（删旧路由，不留别名）

| 方法 | 路径 | 语义 |
|---|---|---|
| GET | `/api/endpoints` | `{ activeId, endpoints: Array<{ id, label, capabilities, status, process, active }>, conflicts: string[] }` |
| PUT | `/api/endpoints/active` | body `{ id }`；非法 id → 400 |
| GET | `/api/endpoints/:id` | 单个 `{ id, label, capabilities, status, process, active }` |
| POST | `/api/endpoints/:id/configure` | body `{ account?: string }` → `ConfigureResult[]`；无 configure 能力 → 405 |
| GET | `/api/endpoints/:id/process` | `ProcessView` |
| POST | `/api/endpoints/:id/process` | body `{ action: 'start' \| 'stop' }`；无 control 能力 → 405 |
| GET | `/api/endpoints/:id/qrcode` | `{ qrcode }`；无 qrcode 能力或没有图 → 404 |

旧的 `/api/napcat*` 四条路由删除。这是内部 API，仓库外没有消费者；保留别名只会留下两套需要同步维护的路径。

两个配置项正名：

- `ApiDeps.napcat`（拉群列表用的 OneBot HTTP API）→ `ApiDeps.onebot`，类型 `OneBotApi`。
- 环境变量 `NAPCAT_HTTP_URL` → `ONEBOT_HTTP_URL`。旧名继续读，启动时打一行提示，**下个大版本删除**。
- 新增 `SNOWLUMA_DIR`（可选，手工指定安装目录），与 `NAPCAT_DIR` 对称。

## 6. SnowLuma 适配器

### 6.1 探测

安装目录判据：同时存在 `index.mjs` 与 `native/snowluma-<platform>-<arch>.*`。

候选位置：`SNOWLUMA_DIR` → `~/SnowLuma` → `~/snowluma` → `~/Downloads/SnowLuma*`（通配，与 NapCat 同款策略）→ `C:\` 下一层。

配置目录固定为 `<dir>/config`；`runtime.json` 的 `webuiPort`（默认 5099）用于 `webui` 能力。

### 6.2 写配置

目标：`config/onebot_<uin>.json`（若存在）否则 `config/onebot.json` 的 `networks.wsClients[]`。

写入条目：

```json
{
  "name": "qtaskdo",
  "enabled": true,
  "url": "<targetUrl>",
  "role": "Universal",
  "accessToken": "<token>",
  "messageFormat": "array",
  "reportSelfMessage": false,
  "reconnectIntervalMs": 5000
}
```

沿用 NapCat 侧已经验证过的安全设计：JSON5 宽容解析、读不懂就拒绝写、写前备份一次且不被二次写入覆盖、临时文件 + `rename` 原子替换、保留其它字段与其它客户端。

### 6.3 起停

`node <dir>/index.mjs`，`cwd = <dir>`。lite 包要求系统 Node ≥ 22；full 包自带运行时，但我们仍然用系统 Node 启动。系统 Node 缺失时，`control('start')` 抛错，API 返回 500 并带错误摘要；随后的 `detect()` 会回到 `not_running`，hint 里说明"用 full 包则无需系统 Node"。

停止走整棵进程树（与 NapCat 共用 `endpoint/spawn.ts`）。

### 6.4 状态机与提示

| stage | 判定 | hint 要点 |
|---|---|---|
| `not_installed` | 找不到目录 | 给下载页；提示 `SNOWLUMA_DIR` |
| `not_running` | 找到目录、没进程 | 提示"先登录 QQ 客户端，再启动 SnowLuma" |
| `no_account` | 在跑但没读到账号配置 | 提示在它自己的 WebUI 里扫码 |
| `not_configured` | 有账号、`wsClients` 里没有指向我们的条目 | 可点"写入配置" |
| `configured_offline` | 配好了、没连上 | 提示检查 QQ 是否在跑 |
| `connected` | 已连上 | 提示发条消息试试 |

**没有 `qq_not_running`**：不枚举 QQ 进程（§3 非目标）。前置条件写在 `not_running` / `no_account` 的 hint 里。

## 7. 错误处理

- 所有探测失败都降级成 stage + hint，永不抛错（沿用 NapCat 侧约定）。
- `configure` 逐账号返回结果，单个失败不影响其它账号。
- `registry.list()` 逐个 `try/catch`，异常转成 `severity: 'warn'` 的 stage，`hint` 带上错误摘要。
- `PUT /api/endpoints/active` 只接受 `list()` 里出现过的 id，否则 400——避免写入一个永远匹配不上的值。

## 8. 测试策略

| 层 | 内容 |
|---|---|
| `endpoint/snowluma/*.test.ts` | 目录探测（含通配）、`wsClients` 写入与字段映射、拒绝覆写坏配置、备份只写一次、`runtime.json` 的 `webuiPort` 归一 |
| `endpoint/registry.test.ts` | 默认选择优先级（连接 > 配置 > 安装 > NapCat）、单适配器抛错不影响其它、冲突检测 |
| `web/api.test.ts` | 桩从单实例改成数组；7 条路由的状态码与能力门禁（无 qrcode 能力 → 404，无 control → 405） |
| `public/`（Playwright） | 两个协议端各跑一遍：能力差异渲染（SnowLuma 无二维码位）、切换生效、冲突警告 |
| 回归 | 现有 331 条必须全绿，尤其 `tests/pipe.e2e.test.ts` 与 `napcat` 那 47 条 |

## 9. 迁移顺序（每步一个提交，全绿才下一步）

1. **纯搬迁**：建 `types.ts` + `registry.ts` 骨架，把 `src/napcat/{setup,process,adapter}.ts` 整目录移进 `src/endpoint/napcat/`，`NapCatSetup` 改成 `EndpointAdapter` 的实现。**不做任何拆分、不改行为**，331 条测试必须仍绿。这一步是验证接缝切对了没有的最便宜方式。
2. **切接口**：路由改成 `/api/endpoints/*`，删旧路由；面板渲染层重写为"按 capabilities + stage 渲染"。
3. **加 SnowLuma**：先 `detect` + `configure`（可独立验证），再 `control` + `webui`。**`endpoint/spawn.ts` 在这一步才抽**——两个消费者都出现了才抽公共代码，避免第 1 步为想象出来的复用而拆文件。
4. **收尾**：README（两个协议端的选择与前置条件）、`.env.example`（`SNOWLUMA_DIR` / `ONEBOT_HTTP_URL`）、设计文档互链。

## 10. 风险

- **搬迁期回归**：第 1 步动的是 1,806 行的位置与名字。若测试出现任何变化（不只是红，也包括变慢、跳过的用例数变化），停下查因，不要"顺手修一下"。
- **SnowLuma 处于早期阶段**：它的官方文档自己写"接口、配置结构和发行布局都可能在版本之间变化"。适配器只依赖 §6.2 那几个字段与 `index.mjs` 入口；若上游改名，修复面应该只有 `snowluma/detect.ts` 与 `snowluma/configure.ts`。
- **许可**：SnowLuma 是 Source-Available Non-Commercial，§4(b) 禁止"基于它开发另一个项目"。我们只通过它公开的 OneBot v11 接口通信、不复制其代码、不打包其二进制，属于"调用外部程序"；但这条措辞比 NapCat 更宽，README 需要写清边界，且任何商业形态都不可行。
- **真机未验证**：SnowLuma 适配器同样只能靠文件系统 fixture 验证。真机联调仍是 P0 的一部分。
