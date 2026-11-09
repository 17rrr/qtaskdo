# qtaskdo

把 QQ 群里的消息转成待办事项，并通过官方 QQ 机器人提醒你。

## 当前进度

**里程碑 1 已完成：走通管道。** NapCat 的消息能流进本程序并打印到终端，非关注群、非文本、自己发的消息会被过滤并显示过滤原因。

**里程碑 4 已完成：全链路打通，含 Web 面板。** 消息按群攒批，交给 AI 抽取待办（未配置 AI 或 AI 失败时降级为规则抽取），去重后写入本地 SQLite，再通过官方 QQ 机器人私聊推送；到期前默认 60 分钟再提醒一次。

已完成的功能：读取（NapCat）→ 攒批 → AI 抽取/规则兜底 → 去重入库 → 官方 Bot 推送 → Web 面板管理。
另外支持可选的**学习通作业同步**：用 Cookie 只读拉取「我的作业」，映射成待办后走同一套去重、推送与面板。

## 架构

```
NapCat（你的 QQ 大号）
  --反向 WebSocket-->  onebot/server（校验 token）
  --> onebot/normalize（入口过滤）
  --> pipeline/batcher（同群攒批：满 N 条 或 满 T 毫秒）
  --> ai/extractor（一次调用 → JSON 数组）
        └─ 失败重试一次 → 仍失败则 rules/fallback（标记待确认）
  --> pipeline/processor（去重 → 入库）
  --> store（单文件 SQLite）
  --> notify/qqbot（官方 Bot 私聊推送）
  <-- notify/scheduler（每分钟扫到期）

学习通「我的作业」（Cookie，可选）
  --> sources/chaoxing（拉取 → 解析 → 按 workId 去重）
  --> store
```

- **读取**：NapCat 登录你的 QQ 大号，以「反向 WebSocket 客户端」的身份连到本程序的端口。
- **推送**：走官方 QQ 机器人，与 NapCat 解耦。大号被封或掉线时，提醒链路仍然存活。
- **学习通**：只读来源，不经过 AI 抽取；Cookie 失效或触发验证码时只记录错误，不影响 QQ 主链路。

## 环境要求

- Node.js 24 或更高（开发环境用 v26.7.0 验证）
- NapCat（可选，安装方式见下一节）

## 安装 NapCat（可选）

不装 NapCat 也能用面板手动录待办；要让它自动读群消息才需要装。

- **Windows 一键安装（官方首选）**：下载 [NapCat.Shell.Windows.OneKey.zip](https://github.com/NapNeko/NapCatQQ/releases/latest)，
  解压后运行 `NapCatInstaller.exe`（它会顺带下载 QQ）。装完进入 `NapCat.XXXX.Shell` 目录
  —— **目录名带版本号**，别去找 `NapCat.Shell` —— 双击 `napcat.bat` 启动。
- **Windows 手动安装**：解压 `NapCat.Shell.zip`，双击 `launcher.bat`；Windows 10 用 `launcher-win10.bat`。
- **Linux**：用官方一键脚本，默认装到 `~/Napcat`。

装好后回到面板点「重新检测」。如果装在非常规位置，在 `.env` 里填 `NAPCAT_DIR=<安装目录>`，
面板就不必靠猜。

**拿不到登录二维码时**：面板只会去猜 `<安装目录>/cache/qrcode.png` 的位置，猜不中时会给出
「打开 NapCat WebUI」链接。NapCat 自己的 WebUI（默认 <http://127.0.0.1:6099/webui>，token 在
`webui.json` 里）一定有二维码登录入口，从那里扫码即可。

## 快速开始

1. 安装依赖：

   ```bash
   npm install
   ```

2. 复制配置模板并填写：

   ```bash
   cp .env.example .env
   ```

   必填两项：

   - `ONEBOT_ACCESS_TOKEN`：自己定一个随机字符串，稍后要填到 NapCat 里
   - `WATCHED_GROUP_IDS`：要监听的群号，逗号分隔

   可选：填齐 `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` 启用 AI 抽取。留空则走规则抽取。

3. 启动：

   ```bash
   npm start
   ```

   看到下面这段即成功（这是实测输出，不是示意）：

    ```
    [STATUS] connecting
    [INFO] OneBot WebSocket 已监听 127.0.0.1:16700
    [INFO] 面板已就绪：http://127.0.0.1:8787
    [INFO] 关注群：123456789
    [INFO] 未配置 AI，所有待办走规则抽取并标记「待确认」。
    [INFO] 攒批阈值：30 条 或 180 秒；去重窗口 24 小时。
    [INFO] 未配置 QQ 机器人，推送链路关闭（待办仍会正常入库）。
    [INFO] 请在 NapCat 中配置反向 WebSocket 指向上述地址。
    ```

   **此时面板已经可用**：浏览器打开 <http://127.0.0.1:8787>。
   即使 NapCat 还没接上，也可以先在面板里手动新增待办、验证界面。

4. 在 NapCat 的 WebUI 里配置网络：

   - 新建 **WebSocket 客户端**
   - URL 填 `ws://127.0.0.1:16700`
   - Token 填与 `ONEBOT_ACCESS_TOKEN` 相同的值

   NapCat 连上后会再打印一行 `[STATUS] connected`，面板「NapCat」一栏也会变成「已连接」。

5. 在关注群里发一条消息，终端应出现：

   ```
   [消息] 123456789 | 张三 | 明天下午三点前把报告交到群里
   ```

   被过滤的消息会打印原因，例如 `[过滤] group_not_watched`、`[过滤] self_message`、`[过滤] no_text`。

6. 攒够批之后，终端会打印入库的待办：

   ```
   [批次] 群 123456789 攒批 1 条（count）
   [待办] #1 报告交到群里 | 2025-10-28T15:00:00+08:00 | 待确认
   [批次] 群 123456789 产出 1 条待办，去重跳过 0 条，来源 rules（未配置 AI，使用规则抽取）
   ```

   待办写在 `data/qtaskdo.db`，可以用任意 SQLite 客户端打开查看；
   面板每 15 秒自动刷新，也能立刻看到这条待办。

## 配置项

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `ONEBOT_ACCESS_TOKEN` | 是 | — | 与 NapCat 侧一致 |
| `WATCHED_GROUP_IDS` | 是 | — | 关注群号，逗号分隔 |
| `ONEBOT_WS_PORT` | 否 | `16700` | 反向 WS 监听端口 |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` | 否 | — | 三项齐全才启用 AI；填一半会拒绝启动 |
| `AI_TIMEOUT_MS` | 否 | `60000` | 单次 AI 调用超时 |
| `OWNER_HINT` | 否 | — | 号主群昵称或 QQ 号，供 AI 判断「这条是否与号主有关」，不填则只能靠猜 |
| `BATCH_MAX_COUNT` | 否 | `30` | 同群攒够这么多条即送抽取 |
| `BATCH_MAX_WAIT_MS` | 否 | `180000` | 首批消息最多等这么久 |
| `DEDUP_WINDOW_MS` | 否 | `86400000` | 去重窗口（24 小时） |
| `DATA_DIR` | 否 | `data` | 数据库目录 |
| `TZ` | 否 | `Asia/Shanghai` | 相对时间换算与展示用的时区 |
| `QQBOT_APP_ID` / `QQBOT_CLIENT_SECRET` / `QQBOT_OWNER_OPENID` | 否 | — | 三项齐全才启用推送；填一半会拒绝启动 |
| `DUE_LEAD_MS` | 否 | `3600000` | 到期前多久提醒（60 分钟） |
| `SCHEDULER_INTERVAL_MS` | 否 | `60000` | 到期扫描节拍（每分钟） |
| `HTTP_PORT` | 否 | `8787` | 面板端口 |
| `HTTP_HOST` | 否 | `127.0.0.1` | 面板监听地址；非回环地址必须配口令 |
| `HTTP_PASSWORD` | 否 | — | 面板访问口令（回环下可不填） |
| `NAPCAT_HTTP_URL` | 否 | — | NapCat HTTP API，面板据此拉取群列表勾选 |
| `CHAOXING_USERNAME` / `CHAOXING_PASSWORD` | 否 | — | 学习通账号密码；两项齐全才启用，填一半会拒绝启动，与 Cookie 互斥 |
| `CHAOXING_FID` | 否 | `-1` | 学校/机构 fid；个人手机号登录留空 |
| `CHAOXING_COOKIE` | 否 | — | 兼容/调试用 Cookie；与账号密码互斥 |
| `CHAOXING_POLL_MS` | 否 | `1800000` | 学习通轮询间隔；最低 `60000` |
| `CHAOXING_BASE_URL` | 否 | `https://mooc1.chaoxing.com` | 学习通 Web 基址，测试/反代时可改 |
| `CHAOXING_LOGIN_BASE_URL` | 否 | `https://passport2.chaoxing.com` | 登录服务基址，测试/反代时可改 |

缺少必填项时进程以退出码 1 结束，并逐条列出缺失的配置名。

## 抽取与降级

一次抽取的完整路径：

1. **AI 可用** → 调用 OpenAI 兼容接口，返回 JSON 数组。校验不过或调用失败会**重试一次**。
2. **重试仍失败** → 降级为规则抽取，产出的待办一律标记 `needs_review`。
3. **未配置 AI** → 直接走规则抽取，同样标记 `needs_review`。

规则抽取只挑含动作词或时间表达的消息（「交」「提交」「回复」「明天三点」等），不会把闲聊变成待办。
它认得「明天下午三点」「下周三」「月底」「15 号」这类中文时间表达，并**以消息发送时间为基准**换算成绝对时间。

## 学习通作业（可选）

学习通没有公开 API，本程序走网页版「我的作业」接口（`/work/stu-work?ut=s`）。默认让用户**只提供账号密码**：启动时登录，会话过期自动重登；只读取作业，不会提交作业。

### 配置

1. 在 `.env` 填学习通账号密码：

   ```bash
   CHAOXING_USERNAME=13800138000
   CHAOXING_PASSWORD=你的密码
   ```

   程序运行时只把密码放在内存，不写数据库、不写日志；`.env` 本身是磁盘文件，请自行保护。
   密码含空格或特殊字符时用引号包住。
   个人手机号账号的 `fid` 默认 `-1`；如果学校账号需要机构 fid，再填 `CHAOXING_FID`。

2. 重启程序。面板「学习通」一栏会显示「已启用」。

兼容/调试模式：也可以只填从浏览器复制的 `CHAOXING_COOKIE`，此时不会使用账号密码，会话失效后需要手工更新 Cookie。两种方式不能同时配置。

### 行为

- 账号密码模式在作业请求返回 302/401 时自动重登一次；重登失败会明确报错，不会无限重试。
- 默认每 30 分钟拉一次；同一时刻只允许一轮同步在飞，重叠的定时器会复用同一个 promise。
- 只导入「未交 / 未提交 / 待互评 / 待重做」等需要行动的作业；已完成、已提交、已截止跳过。
- 默认跳过已经过了截止时间的作业，避免第一次同步把历史作业全部翻出来推送。
- 以 `workId` 去重；标题或截止时间变化会更新已有待办，但不会把用户点过的「完成 / 忽略」重新打开。
- 状态未知或截止文案解析失败时标「待确认」。
- 截止时间支持「剩余 X 天 X 小时」与「YYYY-MM-DD HH:mm」；相对时间以本次同步时刻为基准换算。

### AI 答题（只读草稿）

在面板的学习通待办上点「AI 答题」：

- 只请求 `GET /api/selectWorkQuestion` 的明文题目接口，不打开答题页、不提交作业。
- 复用现有 `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL`；未配置 AI 时仍会显示题目，方便人工作答。
- 单选/多选/判断/填空/简答分别生成选项字母、判断或文字答案，并给出置信度和解析。
- 题目含图片时 AI 只能依据文字作答，面板会明确警告；加密字体页面当前不支持，会直接报错而不是猜。
- 答案只是草稿，**必须人工核对后自行提交**；程序不提供自动提交，也不会把答案写回学习通。
- 每次点击都会重新抓题并调用 AI，草稿不落库；刷新页面后需要重新生成。

### 限制

- 账号密码登录只实现 `passport2.chaoxing.com/fanyalogin`（个人手机号登录）。机构账号的 `/unitlogin`、短信验证码、二维码登录尚未实现。
- 如果学习通返回验证码/访问验证页面，登录会明确报错并停止本轮同步；本程序不尝试绕过验证码。
- 解析的是网页 HTML，学习通改版后可能需要更新 `src/sources/chaoxing/parse.ts`、`question-parse.ts` 与其 fixture。程序在「一个条目都认不出、页面也不像暂无作业」时会报错，不会静默当成「今天没作业」。
- 作业同步只读作业列表；AI 答题只读题目接口，不打开答题页、不提交作业。详情页里的绝对截止时间不会额外抓取。

## 推送

配置齐 `QQBOT_APP_ID` / `QQBOT_CLIENT_SECRET` / `QQBOT_OWNER_OPENID` 后启用：

- **新待办**：入库后立即推送一次，成功后写 `notified_at`
- **临近截止**：默认到期前 60 分钟内推送一次，成功后写 `due_notified_at`
- 两类提醒**各只发生一次**，靠库里的时间戳守卫，进程重启也不会重复
- 推送失败**不写时间戳**，下一节拍自动重试；待办本身不受影响

推送失败会分类上报，便于判断是谁的问题：

| 分类 | 含义 | 该做什么 |
| --- | --- | --- |
| `passive_msg_disabled` | 用户侧关闭了主动消息 | 在 QQ 客户端开启「允许主动发送」，或先私聊机器人一句 |
| `auth_failed` | AppID / ClientSecret 有问题 | 检查开放平台配置 |
| `rate_limited` | 超过官方频率限制 | 稍后自动重试 |
| `network` | 网络或腾讯服务端故障 | 稍后自动重试 |

首次使用的一个前提：官方 openid 是**机器人维度**的，必须由号主先私聊机器人一句，
机器人才能取得 `openid` 并持续主动推送。

## 面板

启动后浏览器打开 `http://127.0.0.1:8787`（`HTTP_PORT` 可改）。

**无构建前端**：`public/` 下就是原生 ES 模块 + fetch，直接由后端托管。
这样这个项目保持「零构建步骤、运行时依赖只有 ws」。

面板提供：

- 待办列表，按截止时间排序；按状态 / 群 / 关键字筛选
- 一键完成、忽略、编辑（标题 / 截止时间）、删除
- 手动新增待办
- 来源可追溯：群号、发送者、原话摘要；未经 AI 确认的标「待确认」
- 运行状态：NapCat 连接、最近消息时间、每群缓冲条数、最近错误（推送 / AI / WS 分类）
- 关注群管理：手工输入群号，或在配置 `NAPCAT_HTTP_URL` 后从 NapCat 拉取列表勾选
- 手机浏览器可用（响应式）

**安全**：默认只监听 `127.0.0.1`。要外网访问必须设 `HTTP_HOST` 与 `HTTP_PASSWORD`，否则拒绝启动。
口令通过 `Authorization: Bearer` 头传递，存在浏览器 sessionStorage，关闭标签页即失效。
静态资源本身不含任何待办数据，所有数据都在需要口令的 `/api/*` 后面。

## 隐私

群消息正文**不落库**。待办只保存来源元信息（群号、发送者、消息 ID）与最多 200 字的消息摘要。
原始消息只在内存里参与攒批，进程退出时未成批的消息直接丢弃。

学习通作业会保存标题、课程名、状态、截止时间与作业详情链接；完整页面只在内存中解析，不落库。
学习通 Cookie 只从 `.env` 读取，不写入数据库，也不会出现在日志里。

## 开发

```bash
npm test          # 全部测试
npm run typecheck # 类型检查
```

**没有构建步骤。** TypeScript 由 Node 直接运行（类型擦除），`node src/main.ts` 即可启动。

因此 `tsconfig.json` 开启了 `erasableSyntaxOnly`：不能用 `enum`、构造函数参数属性、`namespace`
等需要代码生成的语法，否则运行时报 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。枚举语义用
`as const` 对象或联合类型表达。

运行时依赖只有 `ws` 一个包 —— SQLite、HTTP 客户端、测试框架、时区处理都由 Node 内置模块提供。

### 测试分层

| 层 | 位置 | 断言什么 |
| --- | --- | --- |
| 接缝一：进程边界 | `tests/pipe.e2e.test.ts` | 起真实进程 + 假 NapCat / 假学习通 + 假 AI 端点 + 真 SQLite 文件，断言「消息/作业进 → 待办出」 |
| 接缝二：纯函数 | `src/**/*.test.ts` | 攒批边界、JSON 校验、去重归一化、规则时间解析、时区换算、学习通 HTML 解析 |

测试不连真实 QQ、不调真实 AI、不依赖外网，也不出现真实 `sleep`（时间相关一律注入时钟）。

## 已知限制

- **Windows 上的退出信号**：Windows 下 `SIGINT`/`SIGTERM` 会直接终止进程而不执行处理器，
  因此看不到「收到退出信号，正在关闭…」这行日志。`Ctrl+C` 依然能正常停止程序，只是不打印该日志。
  Linux / macOS 上该日志正常输出。
- **群名为空**：里程碑 2 尚未拉取群名，待办里的群名依赖后续 NapCat API 调用补全。
- **规则抽取是兜底不是主力**：它只做启发式判断，准确率明显低于 AI。看到 `待确认` 标记时请人工核一遍。
- **学习通会话会失效**：账号密码模式会自动重登一次；如果触发验证码/访问验证或账号密码错误，作业同步会停止并在面板报错。Cookie 模式失效后需要手工更新 `CHAOXING_COOKIE`。
- **Linux 装到 `~/Napcat` 时，面板的「启动 NapCat」会失败**：启动脚本实际在
  `~/Napcat/opt/QQ/resources/app/app_launcher/napcat/` 下，而本程序只在安装目录顶层找
  `napcat.sh` / `launcher.sh`。检测、写配置、显示二维码都正常，只有启停这一步需要你自己在
  终端里跑官方脚本。这条要等真机验证后再修，不想现在猜一个路径。

## 风险提示

NapCat 属第三方协议端，用它登录你的 QQ 大号存在**封号风险**。建议先用小号或低活跃群验证。

**NapCat 自己的 WebUI 默认绑 `0.0.0.0:6099`**，本程序的面板只绑 `127.0.0.1` —— 两者不是一回事。
也就是说装完 NapCat 后，同一局域网内的机器可能访问到它的管理界面。要收紧就在 `webui.json` 里
把 `host` 改成 `127.0.0.1`，并把 `token` 换成强口令。
