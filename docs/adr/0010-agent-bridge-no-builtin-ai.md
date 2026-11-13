# ADR 0010：删除内置 AI，qtaskdo 只做 agent 与学习通的通信层

- 日期：2026-11-13
- 状态：已接受
- 取代：ADR 0004（学习通只读 AI 答案）

## 背景

ADR 0004 把 qtaskdo 定位成「抓题 + 内置 AI 生成答案草稿」，为此引入了
`AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` 配置、`src/ai/` 传输层、
`src/assignments/solver.ts` 与 `POST /api/assignments/:id/answers` 路由。

用户重新明确了定位：

> 这个是为了准备给各个 ai agent 连接学习通准备的，便于方便拉取作业一键完成，
> 实现 ai agent 与学习通之间的通信。所以 qtaskdo 不需要存 api，
> 但是可以存学习通账户密码，类似于 github 插件，githubcli 等

也就是说，qtaskdo 对标 `gh` CLI：`gh` 不内置大模型，它只负责把 GitHub 的能力
暴露给调用方；模型是调用方的事。内置 AI 与这个定位直接矛盾：

- 它让 qtaskdo 持有模型密钥，与「不存 api」冲突；
- 它把「答题」这件本该由 agent 完成的事固化进服务端，两套作答路径必然漂移；
- 配置一半 AI（缺 key）会直接拒绝启动，而主路径根本不需要它。

## 决策

删除内置 AI 全链路：

1. 移除 `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` / `AI_TIMEOUT_MS` 配置与校验。
   环境里残留这些变量不再报错，只是被忽略。
2. 删除 `src/ai/`（OpenAI 兼容传输层与 JSON 提取）、
   `src/assignments/solver.ts`、`src/assignments/validate.ts` 及其测试。
3. 删除 `POST /api/assignments/:id/answers` 路由与 `AssignmentAnswerService.answer()`；
   取题只剩 `GET /api/assignments/:id/questions`。
4. 面板上的「AI 答题」按钮改为「取题作答」：取回题目后在页面上直接填写答案，
   再存草稿或正式提交。

保留不变的部分：取题（含 taskrefId 的收件箱电脑端入口）、草稿保存
（`tempSave=true`）、正式提交（`pyFlag=3`，人工二次确认）、答案格式解析
（`answer-format.ts`，草稿与提交共用）。

## 后果

- qtaskdo 的配置面收窄到「学习通 + 面板 + 存储」，与 `gh` 的心智模型一致。
- 答题能力完全交给 agent：DSH 插件用 `qtaskdo_get_questions` 取题、
  自己作答、再用 `qtaskdo_save_draft` 交回；其他 agent 走同样的两个 HTTP 接口。
- 没有 agent 在场时，人仍可在面板里手工作答并提交。
- 题目含图片时文本模型读不到，只能降低把握或交给人核对；这一点不因本决策改变。
