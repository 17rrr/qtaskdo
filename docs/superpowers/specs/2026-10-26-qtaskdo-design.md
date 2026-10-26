# qtaskdo 设计文档

- 日期：2026-10-26
- 状态：已确认，待写实施计划
- 仓库：[17rrr/qtaskdo](https://github.com/17rrr/qtaskdo)

## 1. 问题与目标

QQ 群消息里散落着大量「该做的事」：别人 @ 你交代的任务、截止时间、要交的材料。这些信息混在闲聊里，看过就忘。

**qtaskdo 的目标**：登录号主本人的 QQ 大号，监听指定群的全部消息，用 AI 判断其中哪些是号主需要处理的待办，抽成结构化条目存入本地数据库，并通过官方 QQ 机器人主动私聊提醒号主。

**成功标准**（MVP 验收）：

1. 指定群里有人说「明天下午三点前把实验报告交到群里」，面板上出现一条待办，标题是「交实验报告」、截止时间是次日 15:00。
2. 新待办产生后，号主的 QQ 收到官方机器人私聊推送。
3. 待办临近截止（60 分钟内）时，再次收到推送。
4. 面板可查看、勾选完成、修改截止时间、手动补录。
5. NapCat 掉线时，面板明确显示连接异常，不静默失败。

## 2. 范围边界

**做**：指定群白名单 · 群消息全量交给 AI 判断 · 待办结构化存储 · 官方 Bot 主动推送 · Web 面板增删改查 · 连接状态与错误可见

**不做**：多用户与账号体系 · 手机端 · macOS 适配 · 插件系统 · 本地模型推理 · 统计报表 · QQ 内命令交互

**非目标说明**：本项目的复杂度上限由「一个人用」决定。任何为了「将来可能多人用」而提前引入的抽象（账号体系、权限、租户隔离）都不在范围内。

## 3. 技术栈与依据

| 层 | 选型 | 依据 |
|---|---|---|
| 运行时 | Node 26 | 本机已验证 v26.7.0，内置能力足够 |
| 后端语言 | TypeScript（类型擦除直接运行） | 零构建启动；`tsc --noEmit` 仅做类型检查 |
| 后端依赖 | **仅 `ws`** | 内置 WebSocket 只有客户端且无法带自定义 header；收 NapCat 反向 WS 必须是服务端 |
| 存储 | `node:sqlite`（内置） | 零依赖、单文件、支持 WAL。已验证 |
| AI | `fetch` 直调 OpenAI 兼容接口 | 不引 SDK，减少依赖面 |
| QQ 推送 | 官方 QQ 机器人 HTTP API | 两次 HTTP：取 access_token + 发消息。已查证官方文档 |
| 前端 | Vue 3 + Vite + TypeScript | 与后端同一运行时生态；面板会持续长大 |
| 前端托管 | 后端静态托管 Vite 产物 | 单进程单端口，运行期零额外负担 |
| 部署 | Windows / Linux | Linux 用 systemd，Windows 用 NSSM 或 node-windows |

### 本机验证记录（2026-10-26）

```
Node v26.7.0 | npm 12.0.2 | bundled sqlite 3.53.4

node:sqlite                        ✅ 可用（WAL / 事务 / 预处理语句实测通过）
TypeScript 多文件直接运行           ✅ 含 import './a.ts'
TypeScript enum                    ❌ ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX
node --test + .ts 测试文件          ✅
fetch / WebSocket / AbortSignal.timeout / crypto.randomUUID / Temporal ✅ 内置
```

**推论**：

- 后端除 `ws` 外无需 npm 依赖，`fetch`、SQLite、测试框架、加密、时区处理全部内置。
- TypeScript 走**类型擦除**模式，必须在 tsconfig 开启 `erasableSyntaxOnly`，禁止 `enum`、参数属性、`namespace` 等需要代码生成的语法。改用 `as const` 对象或联合类型表达枚举。
- 后端不需要 `tsc` 构建产物，`node src/main.ts` 直接启动；`tsc` 只用于 CI 与编辑器类型检查。

### 选型排除记录

| 曾被考虑 | 排除理由 |
|---|---|
| Go | 性能优势在本项目量级（每天数百消息、数十次 AI 调用）无意义；官方 Bot SDK 的优势经查证等价于两次 HTTP 调用，不构成理由 |
| Rust | 需求不匹配；唯一正当理由是「想练 Rust」，非本项目目标 |
| Python | 优势在 AI/ML 生态，而本项目只用云端 API，用不上 |
| Flutter | 适合做界面，但常驻服务形态下需要托盘保活等额外工程；Linux 分发（AppImage/glibc/Wayland）成本显著高于 Web 面板 |
| 前后端分离独立部署 | 破坏「单进程可复制部署」特性；Vue 产物内嵌托管已能满足解耦需求 |
| 本地模型兜底 | 用户明确只用云端 API |

## 4. 外部依赖与前置条件

### 4.1 NapCat（读取群消息）

- 号主本人的 QQ 大号登录 NapCat，暴露 **反向 WebSocket**（NapCat 作为客户端，本服务作为服务端）。
- 依据：[NapCat 接入框架文档](https://doc.napneko.icu/use/integration) 中 AstrBot、qq-ai-bot 等均采用反向 WS 模式。
- 连接需 `AccessToken`，与 NapCat 侧配置保持一致。
- **风险**：第三方协议端存在封号风险，属固有风险，无法用代码消除。缓解手段：不主动大量发群消息、不用大号做高频操作、推送走官方 Bot 而非大号。

### 4.2 官方 QQ 机器人（推送待办）

- 在 [QQ 开放平台](https://bot.q.qq.com/open) 注册机器人，取得 `AppID` 与 `ClientSecret`。
- 鉴权：`POST https://api.bot.qq.com/app/getAppAccessToken`，`access_token` 有效期 7200 秒，需在到期前刷新（官方建议提前 60 秒）。
- 发送：`Authorization: QQBot <access_token>` 请求头。
- **关键约束**：官方 `openid` 是机器人维度而非 QQ 号维度。机器人必须**先收到号主的一条消息**才能拿到其 `openid`，之后才能持续主动推送。因此首次使用时号主需私聊机器人一句。
- 主动消息额度：单聊每日 1000 条/用户，20 条/分钟。远超本项目用量。
- **关键约束**：QQ 用户可在客户端关闭「允许主动发送」开关，关闭后主动消息必定失败——属用户侧可控项，面板需在推送失败时给出明确提示。

### 4.3 AI 服务

- 任一 OpenAI 兼容接口（DeepSeek / 通义 / OpenAI 等），配置 `baseURL` + `apiKey` + `model`。
- 要求模型支持稳定的 JSON 输出。

## 5. 架构

```
┌─────────────┐  反向 WS    ┌──────────────────────────────────────┐
│   NapCat    │ ──────────► │ onebot/server   WS 服务端 + 鉴权      │
│ (号主大号)   │             └──────────────┬───────────────────────┘
└─────────────┘                            │ 事件
                                           ▼
                                  ┌────────────────────┐
                                  │ onebot/normalize   │ 过滤：白名单群 / 仅文本 / 排除自己
                                  └─────────┬──────────┘
                                            ▼
                                  ┌────────────────────┐
                                  │ pipeline/batcher   │ 同群攒批：30 条 或 3 分钟
                                  └─────────┬──────────┘
                                            ▼
                                  ┌────────────────────┐
                                  │ ai/extractor       │ 一次调用 → JSON 待办数组
                                  │ 失败 → rules       │ 降级并标记 needs_review
                                  └─────────┬──────────┘
                                            ▼
                                  ┌────────────────────┐
                                  │ pipeline/          │ 去重 → store/todos 入库
                                  └────┬─────────┬─────┘
                                       ▼         ▼
                          ┌──────────────┐  ┌────────────────┐
                          │ notify/qqbot │  │ web/server     │
                          │ 官方 Bot 推送 │  │ /api/* + Vue   │
                          └──────────────┘  └────────────────┘
                                       ▲
                          ┌────────────┴───────────┐
                          │ notify/scheduler       │ 每分钟扫到期
                          └────────────────────────┘
```

### 模块职责与依赖

| 模块 | 职责 | 依赖 | 测试方式 |
|---|---|---|---|
| `config` | 读环境变量与配置文件，启动时校验必填项 | 无 | 纯函数 |
| `onebot/server` | WS 服务端，校验 token，分发事件 | `ws` | 假客户端连接 |
| `onebot/normalize` | OneBot 事件 → 内部 `Message`，执行过滤 | 无 | 喂 JSON 样本 |
| `pipeline/batcher` | 按群攒批，条数或时间触发，注入时钟 | 无 | 可控时钟 |
| `ai/extractor` | 调 LLM，JSON 校验，重试 | `fetch` | 注入假 LLM |
| `rules/fallback` | 规则抽取（关键词 + 时间表达式） | 无 | 纯函数 |
| `store/*` | SQLite 连接、迁移、仓储 | `node:sqlite` | 内存库 |
| `notify/qqbot` | token 缓存刷新、发送、限频 | `fetch` | 注入假 `fetch` |
| `notify/scheduler` | 到期扫描 | `store` | 可控时钟 |
| `web/server` | HTTP 路由 + 静态托管 | `store` | `fetch` 直连本地端口 |

### 关键设计决策

1. **原始群消息不落库**。消息只在内存中参与攒批，抽取完成后仅保存 200 字截断摘要与来源元信息。理由：库里不长期沉淀他人聊天内容，数据文件保持小。
2. **抽取层依赖接口而非具体供应商**。`Extractor` 接口注入，生产实现调云端，测试用假实现，更换供应商只改一处。
3. **推送与读取完全解耦**。`notify/qqbot` 不接触任何 NapCat 相关数据，只接收待办对象。大号被封或掉线时，提醒链路仍然存活。
4. **单进程单端口**。HTTP 服务同时提供 `/api/*` 与 Vue 静态产物。

## 6. 数据模型

```sql
CREATE TABLE groups (
  id            INTEGER PRIMARY KEY,
  group_id      TEXT NOT NULL UNIQUE,
  name          TEXT,
  watched       INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);

CREATE TABLE todos (
  id                  INTEGER PRIMARY KEY,
  title               TEXT NOT NULL,
  detail              TEXT,
  due_at              TEXT,              -- ISO8601，可空
  status              TEXT NOT NULL,     -- pending | done | dismissed
  priority            TEXT,              -- low | normal | high
  needs_review        INTEGER NOT NULL DEFAULT 0,
  source_group_id     TEXT,
  source_sender_id    TEXT,
  source_sender_name  TEXT,
  source_message_id   TEXT,
  source_snippet      TEXT,             -- 截断 200 字
  ai_confidence       REAL,
  notified_at         TEXT,             -- 新待办推送时间
  due_notified_at     TEXT,             -- 到期推送时间
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE INDEX idx_todos_status_due ON todos(status, due_at);
CREATE INDEX idx_todos_dedup ON todos(source_group_id, title, created_at);

CREATE TABLE bot_contacts (
  openid        TEXT PRIMARY KEY,
  user_id       TEXT,
  last_seen_at  TEXT
);

CREATE TABLE kv (            -- 迁移版本等元数据
  key   TEXT PRIMARY KEY,
  value TEXT
);
```

**约定**：所有时间为 ISO8601 带时区字符串，存储 UTC 或统一时区，展示时按本地时区渲染。

## 7. 数据流与处理规则

### 7.1 入口过滤

消息进入后依次判断，任一不满足即丢弃：

1. 事件类型为 `message` 且 `message_type === 'group'`
2. 群号在 `groups.watched = 1` 白名单中
3. 消息类型为文本（`message` 段中至少含一个 `text` 段；纯图片/表情/文件暂不处理）
4. 发送者不是号主自己（避免把号主自己的话当成待办）
5. 非撤回、非系统提示

### 7.2 攒批

- 按 `group_id` 分桶。
- 触发条件任一满足即送抽取：**满 30 条** 或 **距首批满 3 分钟**。
- 每批携带：群号、群名、号主的群昵称/QQ 号（供 AI 判断「这条是否与号主相关」）、按时间排序的消息列表。
- 未满阈值的批次在程序退出时**丢弃**（不落盘），重启后从新消息重新开始。

### 7.3 AI 抽取

一次调用返回 JSON 数组，每项字段：`title`、`detail`、`due_at`、`priority`、`confidence`、`is_for_owner`、`source_message_index`。

**校验规则**（任一失败视为该条无效）：

- 必须是合法 JSON，且为数组
- `title` 非空且长度 ≤ 100
- `due_at` 若存在，必须能被解析为合法时间；无法解析则置空并保留 `needs_review = 1`
- `source_message_index` 必须在批次范围内

**失败处理**：整批 JSON 解析失败 → 重试 1 次（附上错误信息要求模型修正）→ 仍失败则走 `rules/fallback`，产出的待办全部标记 `needs_review = 1`。

### 7.4 去重

入库前检查：同一 `source_group_id` 下，标题归一化（去空白、去标点、转小写）后相同，且 `created_at` 在 24 小时内已存在 → 跳过。

### 7.5 推送

| 时机 | 条件 |
|---|---|
| 新待办 | 入库后立即推送，成功后写 `notified_at` |
| 临近截止 | 每分钟扫描 `due_at - now <= 60 分钟` 且 `due_notified_at IS NULL` 且 `status = 'pending'` |
| 汇总 | 不做定时播报（避免骚扰与触发频控） |

推送失败（网络、token、用户关闭主动消息）→ 记录错误，面板可见，不重试超过 3 次。

## 8. 错误处理

| 故障 | 处理 |
|---|---|
| NapCat WS 断开 | 指数退避重连（1s → 2s → 5s → 30s 上限）；面板显示「未连接」 |
| NapCat token 不匹配 | 连接被拒 → 记录明确错误，面板提示检查配置 |
| AI 调用超时/报错 | 超时 60s；失败重试 1 次；再失败降级规则抽取并标 `needs_review` |
| AI 返回非法 JSON | 同上传一步，附错误提示重试一次 |
| 官方 Bot token 失效 | 提前 60 秒刷新；401 时立即强制刷新并重试 1 次 |
| 推送被用户关闭主动消息 | 记录错误，面板显示「用户侧已关闭主动消息」并给出操作提示 |
| SQLite 写失败（磁盘满/锁） | 记录错误，该批待办不丢弃，在内存重试 3 次后落错误日志 |
| 进程崩溃 | 依赖 systemd/NSSM 拉起；内存中未处理的批次丢弃（可接受） |
| 系统时间跳变 | 定时器用单调时钟；`due` 计算基于数据库时间戳比较 |

## 9. 安全与隐私

- `.env` 保存所有凭据（NapCat token、Bot AppID/Secret、AI apiKey），已在 `.gitignore` 中屏蔽。
- 面板默认只监听 `127.0.0.1`；如需外部访问，需显式配置并设置访问口令。
- 群里他人消息正文不落库，仅保留 200 字摘要用于溯源。
- 推送内容只发给号主本人（`bot_contacts` 中登记的 openid）。

## 10. 测试策略

- 框架：`node --test`（内置），测试文件与被测模块同目录或 `tests/` 下。
- 单元测试：`normalize`（过滤规则）、`batcher`（阈值与时钟）、`rules/fallback`、`ai/extractor` 的 JSON 校验（喂畸形样本）、去重逻辑。
- 集成测试：内存 SQLite + 假 NapCat 客户端 + 假 AI + 假 Bot `fetch`，验证「一条消息进 → 一条待办出 → 一次推送发生」。
- 不做的测试：不连真实 QQ、不调真实 AI、不依赖真实网络。

## 11. 部署与配置

### 配置项

| 键 | 说明 |
|---|---|
| `ONEBOT_WS_PORT` | 本服务监听端口（NapCat 反向 WS 连这里） |
| `ONEBOT_ACCESS_TOKEN` | 与 NapCat 侧一致 |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | AI 服务 |
| `QQBOT_APP_ID` / `QQBOT_CLIENT_SECRET` | 官方机器人 |
| `QQBOT_OWNER_OPENID` | 号主的 openid（首次私聊机器人后可获取） |
| `HTTP_PORT` | 面板端口 |
| `DATA_DIR` | 数据库与日志目录 |
| `TZ` | 时区，默认 `Asia/Shanghai` |

### 运行

- Linux：systemd unit，`Restart=always`
- Windows：NSSM 注册服务，或 `node-windows`
- 面板：浏览器访问 `http://127.0.0.1:<HTTP_PORT>`

## 12. 待确认与风险

| 项 | 说明 |
|---|---|
| NapCat 封号风险 | 固有风险，无法消除。建议先用小号或低活跃群验证 |
| 官方 Bot 能力审批 | 机器人的私聊消息权限需在开放平台确认已开通 |
| 群消息事件完整性 | 需实测确认 NapCat 能稳定推送指定群的全部文本消息（含非 @ 消息） |
| AI 判断准确率 | 需用真实群消息样本调提示词；错误率过高时用 `needs_review` 兜底人工确认 |
| 时间表达解析 | 「下周三」「月底前」等相对时间依赖 AI 解析，需在提示词中明确基准时间为消息发送时间 |
