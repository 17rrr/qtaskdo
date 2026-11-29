# 架构与代码管理

> 最后更新：2026-11-25。配合 `AGENTS.md` 使用；改结构前先读这一页。
> 相关决策：`docs/adr/0012-architecture-boundaries.md`（分层与依赖校验）。
> 这份文档描述**当前代码**，不是理想图。代码与这里不一致时，先判断是哪一方错了，再改。

## 目标

- **依赖图无环**：层与层之间只能单向依赖，反向边要么消掉，要么明确记录为例外。
- **一个模块一个变化原因**：路由变化找 `web/`，学习通页面变化找 `sources/`，业务规则变化找 `assignments/`，存储变化找 `store/`。
- **行为改动与结构改动分开**：先拆结构、用现有测试兜底；再在新结构上加功能。
- **新增功能先找归属**：如果找不到自然的落点，停下来提重构方案，不要用 `if`/布尔参数硬塞。

## 分层

| 层 | 目录 / 文件 | 职责 | 允许依赖 |
|---|---|---|---|
| **core** | `src/domain.ts`、`questions.ts`、`answer-format.ts`、`time.ts`、`auth.ts`、`config.ts`、`settings.ts`、`logger.ts` | 领域类型、纯函数、配置、日志、凭据读取 | 仅 core 内部 |
| **store** | `src/store/` | SQLite 连接、迁移、作业 CRUD、kv | core |
| **sources** | `src/sources/chaoxing/` | 学习通登录、会话、HTTP、HTML 解析、同步/轮询 | store、core |
| **assignments** | `src/assignments/` | 取题编排、答案校验、草稿/提交、并发锁 | sources、store、core |
| **web** | `src/web/` | HTTP 路由、参数校验、序列化；按资源拆分 handler | assignments、store、core |
| **composition** | `src/main.ts`、`src/chaoxing-runtime.ts` | 组合根：接线、生命周期、状态聚合 | 所有层 |
| **plugin** | `dsh-plugin/` | DSH Host/Client + sidecar | 只能通过 HTTP 调 qtaskdo，不能 import `src/` |

依赖方向：

```
main.ts / chaoxing-runtime.ts        composition
      │
      ├──────────────┬──────────────┐
      ▼              ▼              ▼
    web  ────────► assignments ──► sources ──► store
      │              │              │            │
      └──────────────┴──────────────┴────────────┴──► core
```

补充说明：

- `web` 不直接 import `sources`；需要题目/同步能力时走 `assignments` 或 `store`。目前没有例外。
- `sources` 里的 `sync.ts` / `poller.ts` 需要 `Store`，这是允许的；它们属于“学习通侧编排”，不是纯解析器。
- `assignments` 目前不直接 import `store`，但类型上允许；如果要写库，优先通过注入的 `Store` 接口。
- `core` 里的 `config.ts` 可以 import `time.ts`，但不要反向依赖任何层。
- `chaoxing-runtime.ts` 是组合层：它把 sources、assignments、store、web/status 接在一起，允许依赖所有层；不要把它当成业务层。

## 模块清单

### store

| 文件 | 职责 |
|---|---|
| `types.ts` | `Store`、`AssignmentFilter/Patch`、`OpenStoreOptions`、`Write` |
| `connection.ts` | 打开 SQLite、PRAGMA、事务 + 重试 |
| `schema.ts` | 同一事务内建表、迁移旧 `todos`、回填、建索引与更新 schema 版本；拒绝未来版本 |
| `rows.ts` | 行 → 领域对象、时间格式、旧列名兼容 |
| `assignments.ts` | 作业 CRUD 的 SQL |
| `meta.ts` | kv 读写 |
| `index.ts` | 组装并导出 `openStore` / `Store` |

### sources / assignments / web

| 目录 | 关键文件 | 说明 |
|---|---|---|
| `sources/chaoxing/` | `auth.ts`、`client.ts`、`request.ts`、`parse.ts`、`question-parse.ts`、`homework-*.ts`、`sync.ts`、`poller.ts` | 每个端点一个模块；解析函数尽量纯，网络/会话在 client/auth |
| `assignments/` | `service.ts`、`draft-service.ts`、`submit-service.ts`、`submission-lock.ts`、`targets.ts`、`submission-answers.ts` | 只做编排与规则；不碰 HTML，不碰 HTTP server |
| `web/` | `api.ts`、`api-assignments.ts`、`api-settings.ts`、`api-helpers.ts`、`status.ts`、`server.ts` | `api.ts` 只分派路由；作业、设置/同步、输入校验、状态各自有模块；`server.ts` 是 HTTP/静态资源/认证 |

### 两个面板与 DSH 分发

- `public/app.js` 负责独立 Web 页，`public/assignment-list.js` 管当前筛选请求和可见勾选，`public/answers.js` 按本地作业 ID 管题目、草稿及提交反馈。定时刷新不能让旧筛选的结果重新出现在界面。
- `dsh-plugin/index.js` 只是 Cordis 组合根。`host/config.js`、`host/paths.js` 负责宿主配置和路径，`host/http-credential.js` 隔离密钥来源与旧值迁移。
  `host/proxy.js`、`host/http.js` 负责同源转发；`host/workspace.js`、`host/agent-route.js`、`host/tools.js` 分别注册工作区、会话和工具。`host/sidecar*.js` 管理进程、日志及就绪状态：并发调用等待同一次就绪检查，不把尚在启动的子进程误判为卡死。
- `dsh-plugin/client.js` 是宿主浏览器工厂，不加载 Node 模块。读请求属于相应的筛选或作业，切换时丢弃旧结果；已经由用户确认的写操作不因切换详情而取消。独立 Web 页和 DSH Client 都通过 HTTP 使用服务。
- `dsh-plugin/scripts/prepare-runtime.mjs` 在独立暂存目录编译、复制静态资源，再替换它认识的旧 runtime；编译失败不能破坏已可用的包。`npm run check:runtime` 在临时目录重新生成，对比文件清单和内容，只报告差异、不覆盖包。测试的 Host 安装到临时目录，不继承开发机的 `.env` 或连接真实学习通。

### core

`domain.ts`（Assignment）、`questions.ts`（题目）、`answer-format.ts`（答案文本解析）、`time.ts`、`auth.ts`、`config.ts`、`settings.ts`、`logger.ts`。

> `answer-format.ts` 和 `questions.ts` 放在顶层，是因为 `sources` 和 `assignments` 都要用。放在 `assignments/` 会让 `sources → assignments` 形成反向边。

## 新东西放哪

| 要加的东西 | 放哪 | 不要做什么 |
|---|---|---|
| 新 HTTP 端点 | `web/api.ts` 分派 + 对应资源 handler/service | 不要把业务规则写进主路由；不要让 `api.ts` 重新膨胀 |
| 新学习通端点/页面解析 | `sources/chaoxing/` 新模块 + fixture 测试 | 不要写进 `sync.ts` 或 `client.ts` 的巨型 switch |
| 新作业规则/校验 | `assignments/`，尽量纯函数 | 不要在 `web/` 里复制一份校验 |
| 新配置项 | `config.ts` + `.env.example` + README 表 | 不要在模块里散落 `process.env` |
| 新跨层共享类型/纯函数 | 顶层 `src/*.ts` | 不要从 `sources` 反向 import `assignments` |
| 新 DSH 工具/面板 | `dsh-plugin/`，先读 [DSH 插件规范](dsh/plugin-standards.md) | 不要 import `src/`；不要加 agent 提交工具 |

## 代码管理规则

- **文件预算**：新文件超过 ~300 行、函数超过 ~80 行时，先拆或说明为什么不能拆。预算不是 CI 硬门槛，是 review 触发器。
- **一个模块一个导出面**：模块之间只通过导出的接口/类型交互，不要 reach into 内部闭包或复制 SQL。
- **预期失败用结果对象**：服务边界用 `{ ok: false, code, message }`；异常留给 bug 和不可恢复错误。
- **不要 `any` / 不要吞异常**：`catch {}` 必须写明为什么可以忽略（现有代码里的注释是范例）。
- **删死代码**：注释掉的旧实现、没有删除条件的兼容分支、"以后可能用"的开关，不要留。
- **注释解释 why**：中文、贴近约束；不要复述下一行代码。
- **测试在拥有行为的层**：`sources` 用 fixture，`assignments` 测规则，`web` 测路由/校验，`tests/` 放 e2e；测试不能打真学习通、不能碰真 `data/`。
- **重构与行为改动分开提交**：先拆结构、跑测试；再加功能。混在一起 review 无法判断风险。

## 复用优先（不要重复造轮子）

写任何 helper 之前，按顺序停在第一个成立的选项：

1. **仓库里已有？** 先在 `src/` 搜一遍函数名、类型、模式。同一个函数出现两份是 bug，不是风格。
2. **Node 内置有？** `node:sqlite`、`node:http`、`node:test`、`AbortSignal.timeout`、`Intl.DateTimeFormat`、`crypto.timingSafeEqual`、`structuredClone`…… 先查当前 Node 版本的文档，再决定要不要手写。
3. **已装的 devDependency 能做？** 能做就用，不为同一件事再加一个。
4. **GitHub 上有成熟项目？** 先搜，再决定自己写。
5. **才自己写，并且只写一份。** 出现第二个调用方时，移到共享模块，不要复制。

### 优先查 GitHub

非平凡的实现（解析器、客户端、CLI 封装、协议实现）先搜 GitHub：

- 找**仍在维护**的项目：近一年有发布、有真实测试、许可证与本仓库兼容（MIT / Apache-2.0 / BSD）。
- 优先读项目自己的 repo 和文档，不要用博客文章或二手封装当依据。
- 与零运行时依赖的规则权衡：加运行时依赖需要 ADR，写明被否掉的替代方案和原因；只加 devDependency（如 `dependency-cruiser`）成本更低，通常先走这一步。
- 如果选择**复制**而不是依赖：在注释里写来源 URL、许可证、commit，并控制复制量到可审计的规模。
- 不要为了用一个函数 vendor 整个库；也不要重新实现一个已经做对这件事的库。

### 本仓库有意手写的部分

这些不按上面的阶梯替换，原因已写在文件里；要改需要 ADR：

| 模块 | 为什么手写 |
|---|---|
| `sources/chaoxing/cookie.ts` | Node `fetch` 不维护 Cookie 存储 |
| `sources/chaoxing/html.ts`、`html-blocks.ts` | 无 DOM 依赖，按设计用正则处理学习通页面 |
| `src/time.ts` 时区换算 | Node 有 `Temporal`，但 TypeScript 在 `erasableSyntaxOnly` 下没有类型 |
| `src/auth.ts` 的 `hashCode` | `crypto.timingSafeEqual` 要求 Buffer 且等长，这里选择长度不等直接返回 |

## 自动校验

用 [`dependency-cruiser`](https://github.com/sverweij/dependency-cruiser) 校验真实模块图，配置在 `.dependency-cruiser.cjs`。它解析 TS 的 `.ts` 导入、循环依赖和路径规则，不靠手写正则扫 import。

当前规则：

- 依赖图不能有环（`no-circular`）；
- `store` 不能依赖 `sources` / `assignments` / `web`；
- `sources` 不能依赖 `assignments` / `web`；
- `assignments` 不能依赖 `web`；
- `web` 不能直接依赖 `sources`；
- `core` 下的顶层模块不能依赖 `store/sources/assignments/web`；
- 组合根不能被内层或 core 反向导入；独立 Web 面板不能导入 Node 服务或 DSH 插件；
- `src` 不能依赖 `dsh-plugin`；
- `dsh-plugin` 不能 import `src` 或打包内的 `runtime`（边界检查不遍历生成物）；
- Client 插件不能加载 `@deepseek-ai/dsh-client-ui-primitives`。

统一命令：

```bash
npm run arch    # 只跑依赖规则
npm run check   # typecheck + 依赖规则 + 主项目测试 + 校验内嵌 runtime
```

插件有自己的测试：

```bash
cd dsh-plugin && npm test
```

## 维护注意点

- **同步结果和操作规则各有一个归属。** `src/sync-result.ts` 定义成功、失败和取消，只有成功带计数；HTTP 层把结果映射到状态码。`assignments/action-policy.ts` 同时服务于写入前置校验和 `web/assignment-view.ts` 的公开 `actions`；两个面板仅消费快照，不复制按作业状态判定写权限的逻辑。
- **同步和草稿有不同的生命周期。** 重配凭据时作废旧 poller 的在途结果。草稿预览与保存共用 `homework-draft-pages.ts` 的手机端逐题读取，答案以学习通为准。两个操作和正式提交共用同一把按本地作业 ID 加锁的锁，覆盖新旧会话，避免预览在保存中途读到两份不同的答案。
- **学习通的两种标识不可互换。** `assignments/targets.ts` 一次解析作业标识：普通题目接口使用 workId，收件箱取题/写入可使用 taskrefId。未知提交回执不等于明确拒绝，也不允许重放正式提交。
- **设置读取不等于读取凭据。** `web/api-types.ts` 是 `SettingsApi` 与公开 `SettingsView` 的唯一定义。组合根只提供已脱敏的读视图；`web/api-settings.ts` 按相同字段白名单输出 GET 和保存后的响应。
- **数据库版本戳也是迁移的一部分。** 归档、建索引、截止时间回填和版本戳在同一写事务内；不认识的版本在修改任何表之前报错，不尝试降级。
- **账号不等于数据库分区。** 本地以 `externalId` 去重，没有账号列。要隔离不同账号的历史记录，使用各自的 `DATA_DIR`（插件为 `dataDir`）；不能通过换登录或清表来推断旧记录归属。引入多账号分区前需先决定旧库迁移规则。
- **发布入口不等于整个插件。** 验证安装后的 Host 及相对导入，不仅检查仓库入口。Client 的布局或主题调整仍需在真实宿主复测，组件替身不能证明实际渲染。

## 相关文档

- `AGENTS.md` — 开发规范与命令。
- `docs/adr/` — 产品/架构决策；改不变量前先读。本次结构决策见 `docs/adr/0012-architecture-boundaries.md`。
- [DSH 插件规范](dsh/plugin-standards.md) — 当前版本基线；[qtaskdo 审查](dsh/qtaskdo-review.md)区分代码和真实宿主验证。
- `docs/handoff.md` — 当前状态交接。
- `docs/agents/external-agent-api.md` — 外部 agent 的 HTTP 契约。
