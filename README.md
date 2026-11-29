# qtaskdo

AI agent 与学习通之间的本地通信层（对标 gh CLI 之于 GitHub）：同步「我的作业」、取题、把 agent 的答案写回草稿或正式提交。

这是一个**本地优先**的工具：数据库、学习通会话和配置都在你自己的机器上，
不依赖云端账号体系，也没有自动提交路径。当前没有手工待办或其他消息来源。

## 功能

- 使用学习通账号密码（或调试用 Cookie）登录，定时同步「我的作业」。
- 只导入需要行动的作业；已提交、已完成、已截止的作业不会反复出现。
- 以作业 ID 去重；平台内容变化会更新本地作业，但不会覆盖用户点过的完成/忽略。
- 本地 SQLite 存储，Web 面板管理作业。
- 取题接口只读，不写学习通。
- 取题接口返回题干、题型与选项；答案由 agent 或人填写，本程序不内置任何模型。
- 人工确认后保存为学习通草稿（`tempSave=true`）。
- 人工二次确认后正式提交（`pyFlag=3`，不可撤回）。
- Agent 通过 HTTP 取题、交答案；qtaskdo 不持有模型密钥。

## 架构

```
学习通「我的作业」（账号密码 / Cookie）
  --> sources/chaoxing（登录 → 拉取 → 解析 → 按作业 ID 去重）
  --> store（单文件 SQLite）
  --> web（面板 + JSON API）

assignments
  --> 取题（手机端题目接口 / 收件箱电脑端入口）
  --> agent（或人）作答
  --> draft-service（tempSave=true）
  --> submit-service（pyFlag=3，人工确认）
```

- **来源层**：`src/sources/chaoxing/` 负责登录、会话、HTTP、HTML 解析与各个学习通端点。
- **编排层**：`src/assignments/` 负责取题、答案校验、草稿保存、正式提交与并发锁。
- **存储层**：`src/store/` 只保存作业元信息与 200 字摘要，不保存完整页面。
- **接口层**：`src/web/` 只做路由、参数校验和序列化，不实现业务规则。
- **组合根**：`src/main.ts` 负责接线与生命周期。

## 环境要求

- Node.js 24 或更高（开发环境用 v26.7.0 验证）
- 无运行时第三方依赖：SQLite、HTTP 客户端、测试框架都由 Node 内置模块提供。

**换电脑 / 迁移到另一台机器**：见 [docs/migrating-to-another-machine.md](docs/migrating-to-another-machine.md)。
代码自包含（clone 就能跑），但 `.env` 与 `data/` 不进 git 要手动带，插件要重新 `plugin add`。
插件配置里的路径都是从插件自身位置推导的，换盘符不用改配置。

## 快速开始

1. 安装依赖（仅开发依赖）：

   ```bash
   npm install
   ```

2. 复制配置模板：

   ```bash
   cp .env.example .env
   ```

3. 必须配置学习通账号，二选一：

   ```bash
   CHAOXING_USERNAME=你的手机号
   CHAOXING_PASSWORD=你的密码
   ```

   程序运行时只把密码放在内存，不写数据库、不写日志；`.env` 本身是磁盘文件，请自行保护。

4. 启动：

   ```bash
   npm start
   ```

   终端会输出：

   ```
   [INFO] 面板已就绪：http://127.0.0.1:8787
   [INFO] 学习通作业同步已启用（账号密码登录）：每 30 分钟检查一次。
   ```

   浏览器打开 <http://127.0.0.1:8787>。第一次同步会立即执行，不必等轮询周期。

## 配置项

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `CHAOXING_USERNAME` / `CHAOXING_PASSWORD` | 否 | — | 学习通账号密码；两项齐全才启用，填一半会拒绝启动，与 Cookie 互斥。留空时用面板设置 |
| `CHAOXING_FID` | 否 | `-1` | 学校/机构 fid；个人手机号登录留空 |
| `CHAOXING_COOKIE` | 否 | — | 兼容/调试用 Cookie；与账号密码互斥 |
| `CHAOXING_POLL_MS` | 否 | `1800000` | 学习通轮询间隔（毫秒），范围 `60000`–`2147483647` |
| `CHAOXING_BASE_URL` | 否 | `https://mooc1.chaoxing.com` | 学习通 Web 基址，测试/反代时可改 |
| `CHAOXING_LOGIN_BASE_URL` | 否 | `https://passport2.chaoxing.com` | 登录服务基址，测试/反代时可改 |
| `AI_*` | — | — | **已删除**：qtaskdo 不内置 AI，出现也不读取（见 ADR 0010） |
| `DATA_DIR` | 否 | `data` | 数据库目录；面板保存的账号在 `data/settings.json` |
| `TZ` | 否 | `Asia/Shanghai` | 相对时间换算与展示用的时区 |
| `HTTP_PORT` | 否 | `8787` | 面板端口 |
| `HTTP_HOST` | 否 | `127.0.0.1` | 面板监听地址；非回环地址必须配口令 |
| `HTTP_PASSWORD` | 否 | — | 面板访问口令（回环下可不填） |

学习通账号不是启动必填项：没配账号时进程照常起面板，首屏就是配置引导。
`.env` 里填了账号就以 `.env` 为准（面板对应字段只读并标注来源），留空则用面板保存的值。

## 学习通同步

学习通没有公开 API，本程序走网页版「我的作业」接口（`/work/stu-work?ut=s`）。
默认让用户只提供账号密码：启动时登录，会话过期自动重登。

- 账号密码模式在作业请求返回 302/401 时自动重登一次；重登失败会明确报错，不会无限重试。
- 默认每 30 分钟拉一次；同一时刻只允许一轮同步在飞，重叠的定时器会复用同一个 promise。
- 只导入「未交 / 未提交 / 待互评 / 待重做」等需要行动的作业；已完成、已提交、已截止跳过。
- 默认跳过已经过了截止时间的作业，避免第一次同步把历史作业全部翻出来。
- 以作业 ID 去重；标题或截止时间变化会更新已有作业，但不会把用户点过的「完成 / 忽略」重新打开。
- 状态未知或截止文案解析失败时标「待确认」。
- 截止时间支持「剩余 X 天 X 小时」与「YYYY-MM-DD HH:mm」；相对时间以本次同步时刻为基准换算。

## 取题（本程序不生成答案）

在面板的学习通作业上点「取题作答」：

- 普通 `workId` 作业请求 `GET /api/selectWorkQuestion` 的明文题目接口，不打开答题页、不提交作业。
- `taskrefId` 作业（`/mtaskmsgspecial?taskrefId=...`）会走收件箱里的电脑端入口：个人空间 → 收件箱 → `getNoticeList` → `intoexamorwork` → `/mooc-ans/mooc2/work/dowork`，**一次请求返回整份作业的题目**。这一步只发 GET，不提交。
- 题目取回后直接在面板上逐题填写答案，再存草稿或正式提交；答案不落库，刷新页面需要重填。
- 题目含图片时文本模型读不到图，面板会给出图片链接让人核对；加密字体页面当前不支持，会直接报错而不是猜。
- 答案**必须逐题人工核对**；可保存为草稿，也可二次确认后正式提交。

## Agent 接入

qtaskdo 的定位就是给 agent 用的：它不持有模型密钥，只把学习通的能力暴露成 HTTP。
完整的接口契约、答案格式、错误码与客户端示例见
[`docs/agents/external-agent-api.md`](docs/agents/external-agent-api.md)。

1. `GET /api/assignments/:id/questions`：只抓题、只解析，**不调用任何模型、不写学习通**。
2. agent 按返回的 `questions` 自己生成答案。
3. 把答案交回现有接口：
   - `POST /api/assignments/:id/draft`：保存草稿（手机端，按题号兜底）
   - `POST /api/assignments/:id/submit`：人工确认后正式提交（电脑端，要求题目 ID 精确匹配）

```bash
curl -s http://127.0.0.1:8787/api/assignments/12/questions
```

返回：

```json
{
  "ok": true,
  "questions": [
    {
      "externalId": "question215368060",
      "index": 1,
      "type": "single_choice",
      "typeLabel": "单选题",
      "stem": "操作系统作业管理的主要功能是（ ）。",
      "options": [{ "label": "A", "text": "作业调度与控制" }],
      "images": []
    }
  ],
  "warnings": []
}
```

提交答案的请求体与面板一致：

```json
{
  "confirm": true,
  "answers": [{ "questionId": "question215368060", "index": 1, "answer": "A" }]
}
```

- `questions` 与 `/answers` 共用同一道作业的并发锁；正在取题/生成答案时返回 409。
- `draft` 的 `questionId` 对不上手机端题目时会按 `index` 兜底并返回 warning；
  `submit` 不做题号兜底，ID 必须与电脑端答题页一致。
- qtaskdo 不读取任何 `AI_*` 配置。

## 保存到学习通草稿（人工确认）

填好答案后，作业下方会出现「保存到学习通草稿」：

1. 点击后浏览器先弹出确认框，明确说明**只保存草稿，不会正式提交**。
2. 确认后程序打开手机端答题页，把已核对过的答案按题目 ID 写入
   `tempSave=true` 的草稿表单；匹配不上时按题号兜底。
3. 保存结果会显示成功、被拒绝和失败的题数及原因；已填写的答案不会被清空。
4. 到学习通网页打开作业，核对草稿后**自行点击正式提交**。

- 支持 `taskrefId` 形式的作业入口：会跟随学习通站内 302 跳到手机答题页，登录页/外部域不跟随。
- 只支持选择、判断、填空；简答/计算等富文本题型会被拒绝并列出原因。
- 只写草稿：请求路径和表单都强制 `tempSave=true`，代码中没有 `tempSave=false` 分支。
- 只有学习通明确返回成功状态才显示「已写入」；空响应或错误页按失败处理。
- 保存草稿会向学习通写入数据，因此要求登录会话与 `confirm: true`；接口只接受 JSON。
- 如果作业还没「开始作答」，入口页可能没有答题链接；请先在学习通里开始作业。

## 正式提交（人工确认，不可撤回）

答案区还有「正式提交到学习通」：

1. 要求**每一道题都有非空答案**；缺任何一题都不会发提交请求。
2. 浏览器弹原生确认框，明确说明**提交后不能撤回**；API 同时要求 `confirm: true`。
3. 服务端打开收件箱里的电脑端入口，解析 `dowork` 页的 `submitForm`，
   强制写入 `pyFlag=3` 和全部题号，再 POST `addStudentWorkNewWeb`。
4. 提交成功后显示「已正式提交到学习通」；学习通拒绝或表单结构变化会明确报错。
5. 学习通明确返回成功后，作业会立即标记完成，按钮变成「再次提交」；学习通
   允许多次提交，再次提交会覆盖上一次，仍会二次确认。平台后续状态由同步核对。

- 只支持电脑端已验证的题型：单选、多选、判断、填空、简答/计算/论述。
  嵌套填空、`answercheck` 复选框表单和其他未验证题型会整单拒绝，不会猜字段。
- 题目 ID 必须与电脑端答题页精确匹配；对不上会拒绝整单提交，不按题号猜答案。
  填空题声明的空数与实际输入框数量不一致时也会拒绝。
- 只提交文字答案；PDF/附件仍需在学习通网页里上传。
- 提交地址只允许受信任主机上的 `/mooc-ans/work/addStudentWorkNewWeb`，并会校验
  答题页课程 ID、作业 ID 与本地作业一致；缺少任一 ID 都会拒绝。
- 如果提交请求超时、中断或返回 3xx，面板会显示「结果未知」，并禁用提交按钮。
  请先到学习通网页确认，不能直接重试，避免重复提交。
- 草稿保存与正式提交共用同一把作业锁，同一道作业不能同时进行两种写操作。
- 代码中不存在自动提交、定时提交或批量提交路径；每次提交都必须经过确认。

## 限制

- 账号密码登录只实现 `passport2.chaoxing.com/fanyalogin`（个人手机号登录）。机构账号的
  `/unitlogin`、短信验证码、二维码登录尚未实现。
- 如果学习通返回验证码/访问验证页面，登录会明确报错并停止本轮同步；本程序不尝试绕过验证码。
- 解析的是网页 HTML，学习通改版后可能需要更新 `src/sources/chaoxing/parse.ts`、
  `question-parse.ts` 与其 fixture。程序在「一个条目都认不出、页面也不像暂无作业」时会报错，
  不会静默当成「今天没作业」。
- `taskrefId` 形式的作业依赖官方 `i.chaoxing.com` 收件箱与电脑端 `dowork` 页面；
  如果收件箱入口或通知列表结构变化，这类作业的取题和正式提交都会返回明确错误。
- 打开电脑端作答页可能被学习通记为「开始作答」；只有确认后才会提交。

## 面板

启动后浏览器打开 `http://127.0.0.1:8787`（`HTTP_PORT` 可改）。

**无构建前端**：`public/` 下就是原生 ES 模块 + fetch，直接由后端托管。
项目保持「零构建步骤、零运行时依赖」。

面板提供：

- 首次使用的账号配置引导（没填过账号时就是首屏），以及可随时修改的账号设置卡
- 作业列表，按截止时间排序；按状态 / 关键字筛选
- 一键完成、忽略、编辑（标题 / 详情 / 截止时间 / 优先级）、删除
- 多选批量：标记完成 / 忽略 / 删除本地记录（只改本地，学习通不受影响）
- 立即同步，不等 30 分钟轮询
- 学习通来源可追溯：课程名、平台状态摘要、作业链接
- 运行状态：学习通登录状态（含失败原因）、账号来源、服务时间、最近错误
- 重新登录：清掉登录失败冷却并重建会话

**账号存放**：面板填的账号密码写在本机 `data/settings.json`（明文 JSON，原子替换，
落盘后收紧为仅本人可读）。密码永不出现在任何 API 响应、日志或数据库里，
面板只显示脱敏账号（`197*****836`）。

**安全**：默认只监听 `127.0.0.1`。要外网访问必须设 `HTTP_HOST` 与 `HTTP_PASSWORD`，否则拒绝启动。
口令通过 `Authorization: Bearer` 头传递，存在浏览器 sessionStorage，关闭标签页即失效。
静态资源本身不含任何作业数据，所有数据都在需要口令的 `/api/*` 后面。

## HTTP API

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/status` | 运行状态：登录状态、账号来源、最近错误 |
| `GET /api/assignments` | 作业列表（`status` / `keyword` / `limit`） |
| `GET /api/assignments/:id` | 单条作业；与列表一样包含 `actions.draft`、`actions.submit` 的可用性和禁用原因 |
| `PATCH /api/assignments/:id` | 改标题 / 详情 / 截止时间 / 优先级 |
| `DELETE /api/assignments/:id` | 删除本地记录 |
| `POST /api/assignments/batch` | 批量 `done` / `dismiss` / `delete`（上限 200 条，逐条回报） |
| `GET /api/assignments/:id/questions` | 只读取题，不写学习通 |
| `GET /api/assignments/:id/draft` | 逐题预览待办作业在学习通上已保存的答案，含未填空位 |
| `POST /api/assignments/:id/draft` | 保存草稿（`confirm=true`，`tempSave=true`） |
| `POST /api/assignments/:id/submit` | 正式提交（`confirm=true` + `x-qtaskdo-ui: 1`，不可撤回） |
| `POST /api/sync` | 成功才返回计数（可以全零）；失败返回明确原因，已取消返回 409 `sync_cancelled`，未配置账号返回 409 `chaoxing_not_configured` |
| `GET /api/settings` | 公开设置视图；账号只返回 `usernameMasked`，不返回完整账号、密码或 Cookie |
| `PUT /api/settings` | 保存账号；成功响应的 `settings` 与 GET 相同，`.env` 锁定时返回 400 |

## 隐私

学习通作业会保存标题、课程名、状态、截止时间与作业详情链接；完整页面只在内存中解析，不落库。
面板填写的学习通账号密码只写在 `data/settings.json`（仅本人可读），不写入数据库，
也不会出现在日志、`/api/status` 的最近错误或任何 API 响应里。`.env` 里的凭据同样只读自环境变量。
正式提交会把答案写入学习通，这是用户在面板二次确认后才发生的写操作；提交内容不会额外写入本地数据库。

## 从旧版本升级

旧版数据库里有 QQ 群待办和手工待办。当前版本启动时自动迁移到只含学习通作业的 schema：

- 学习通来源的待办映射到 `assignments` 表，字段改为 `external_id` / `course_id` / `course_name` / `summary` / `url`。
- 其他来源的待办不会删除，会归档到 `legacy_todos` 表，但不再出现在作业列表里。
- 重复的学习通作业按 `external_id` 保留最新一条。

## 开发

```bash
npm run check     # typecheck + 依赖规则 + 主项目测试 + 校验插件内嵌 runtime
npm test          # 全部测试
npm run typecheck # 类型检查
npm run arch      # 依赖规则（dependency-cruiser）
```

模块分层、依赖方向和“新代码放哪”见 [docs/architecture.md](docs/architecture.md)；
边界由 `npm run arch` 自动检查，不靠口头约定。

**没有构建步骤。** TypeScript 由 Node 直接运行（类型擦除），`node src/main.ts` 即可启动。

因此 `tsconfig.json` 开启了 `erasableSyntaxOnly`：不能用 `enum`、构造函数参数属性、`namespace`
等需要代码生成的语法，否则运行时报 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。枚举语义用
`as const` 对象或联合类型表达。

### 测试分层

| 层 | 位置 | 断言什么 |
| --- | --- | --- |
| 进程边界 | `tests/*.e2e.test.ts`（共用 `tests/e2e-harness.ts`） | 起真实进程 + 假学习通 + 真 SQLite 文件，断言作业进 → 作业出，以及草稿保存只发 `tempSave=true` |
| 纯函数与模块 | `src/**/*.test.ts` | 配置校验、存储迁移、学习通 HTML 解析、答案格式、草稿/提交编排、API 路由 |

测试不连真实学习通、不依赖外网，也不出现固定 `sleep`（时间相关一律注入时钟）。
