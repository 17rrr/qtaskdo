# qtaskdo

把 QQ 群里的消息转成待办事项，并通过官方 QQ 机器人提醒你。

## 当前进度

**里程碑 1 已完成：走通管道。** NapCat 的消息能流进本程序并打印到终端，非关注群、非文本、自己发的消息会被过滤并显示过滤原因。

尚未实现：待办存储、AI 判断、QQ 推送、Web 面板。

## 架构

```
NapCat（你的 QQ 大号）  --反向 WebSocket-->  本程序
```

- **读取**：NapCat 登录你的 QQ 大号，以「反向 WebSocket 客户端」的身份连到本程序的端口。
- **推送**（后续里程碑）：走官方 QQ 机器人，与 NapCat 解耦，大号掉线时提醒仍能送达。

## 环境要求

- Node.js 24 或更高（开发环境用 v26.7.0 验证）
- NapCat（尚未安装？见 [NapCat 文档](https://doc.napneko.icu/)）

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

3. 启动：

   ```bash
   npm start
   ```

   看到下面这段即成功：

   ```
   [STATUS] connecting
   [INFO] OneBot WebSocket 已监听 127.0.0.1:16700
   [INFO] 关注群：123456789
   [INFO] 请在 NapCat 中配置反向 WebSocket 指向上述地址。
   ```

4. 在 NapCat 的 WebUI 里配置网络：

   - 新建 **WebSocket 客户端**
   - URL 填 `ws://127.0.0.1:16700`
   - Token 填与 `ONEBOT_ACCESS_TOKEN` 相同的值

   NapCat 连上后会再打印一行 `[STATUS] connected`。

5. 在关注群里发一条消息，终端应出现：

   ```
   [消息] 123456789 | 张三 | 明天下午三点前把报告交到群里
   ```

   被过滤的消息会打印原因，例如 `[过滤] group_not_watched`、`[过滤] self_message`、`[过滤] no_text`。

## 配置项

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `ONEBOT_ACCESS_TOKEN` | 是 | — | 与 NapCat 侧一致 |
| `WATCHED_GROUP_IDS` | 是 | — | 关注群号，逗号分隔 |
| `ONEBOT_WS_PORT` | 否 | `16700` | 反向 WS 监听端口 |
| `HTTP_PORT` | 否 | `8787` | 面板端口（尚未使用） |

缺少必填项时进程以退出码 1 结束，并逐条列出缺失的配置名。

## 开发

```bash
npm test          # 全部测试
npm run typecheck # 类型检查
```

**没有构建步骤。** TypeScript 由 Node 直接运行（类型擦除），`node src/main.ts` 即可启动。

因此 `tsconfig.json` 开启了 `erasableSyntaxOnly`：不能用 `enum`、构造函数参数属性、`namespace`
等需要代码生成的语法，否则运行时报 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。枚举语义用
`as const` 对象或联合类型表达。

运行时依赖只有 `ws` 一个包 —— SQLite、HTTP 客户端、测试框架、加密都由 Node 内置模块提供
（里程碑 1 实际用到的内置模块只有 `node:http` 和 `node:test`）。

## 已知限制

- **Windows 上的退出信号**：Windows 下 `SIGINT`/`SIGTERM` 会直接终止进程而不执行处理器，
  因此看不到「收到退出信号，正在关闭…」这行日志。`Ctrl+C` 依然能正常停止程序，只是不打印该日志。
  Linux / macOS 上该日志正常输出。

## 风险提示

NapCat 属第三方协议端，用它登录你的 QQ 大号存在**封号风险**。建议先用小号或低活跃群验证。
