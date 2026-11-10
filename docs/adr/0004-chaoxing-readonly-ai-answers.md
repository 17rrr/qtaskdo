# ADR 0004：学习通只读抓题与 AI 答案草稿

- 日期：2026-11-09
- 状态：已接受（后续草稿保存见 [ADR 0005](0005-chaoxing-draft-save-only.md)，taskrefId 题目源见 [ADR 0006](0006-chaoxing-inbox-desktop-questions.md)，正式提交见 [ADR 0007](0007-chaoxing-formal-submit.md)）

## 背景

用户只提供学习通账号密码后，产品还需要「AI 做题目」。当前程序是本地单用户
待办工具，已有待办、学习通作业同步、AI 抽取和面板；没有租户、队列、对象存储
或作业提交能力。

学习通作业页面的题目可能来自多个结构（`.TiMu` / `.questionLi` /
`.questionWrapper`），部分页面用 `font-cxsecret` 加密字体。`selectWorkQuestion`
接口在带会话 Cookie 时返回明文题目 HTML，适合作为只读数据源。

## 决策

1. **只读题目接口**：用 `GET /api/selectWorkQuestion?workId=&courseId=&classId=`
   取明文 HTML；不打开答题页，不调用任何提交接口，不做自动作答。
2. **按题目块解析**：支持 `.TiMu`、`.questionLi`、`.questionItem`、
   `.examQuestion`、`.question-wrapper`、`.question-box`；用标签深度扫描器
   处理嵌套 div。一个题目块都认不出时返回 parse 错误，不静默当成空作业。
3. **AI 只产出草稿**：题目文本、选项和题型发给现有 OpenAI 兼容接口，返回
   `{question_id, answer, explanation, confidence}`。答案格式按题型校验；
   格式错误带 feedback 重试一次；仍失败时保留题目、返回可读错误。
4. **面板人工核对**：学习通待办上增加「AI 答题」按钮，调用
   `POST /api/assignments/:id/answers`，把题目、草稿、置信度和警告渲染在作业下方。
   明确标注「请人工核对 · 不会自动提交」。
5. **AI 未配置也返回题目**：没有 `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL`
   时，接口仍返回题目，`aiEnabled=false`，面板提示人工作答；不把「AI 没配」
   伪装成抓题失败。
6. **不持久化草稿**：每次点击重新抓题、重新生成。草稿是短生命周期的人工
   参考，不值得先引入题目表和答案版本表；将来要做复习/历史时再加仓储。
7. **图片与加密字体显式降级**：题目含图片时警告「AI 仅依据文字作答」；
   检测到 `font-cxsecret` 时直接报错，不做字体解密或猜测。

## 后果

- 题目接口与 HTML 结构是外部依赖，学习通改版时需要更新
  `src/sources/chaoxing/question-parse.ts` 与 fixture；解析失败会进入日志/面板。
- AI 答案可能错误；产品只提供草稿，用户必须自己核对并提交。程序不承担
  自动提交带来的学术诚信与账号风险。
- 图片题、计算题、需要画图的题只能给低置信度文字建议；加密字体页面暂不支持。
- 每次点击都会消耗一次 AI 调用；面板按钮在请求期间禁用，避免重复点击。
- 当前仍是本地单用户架构。多用户作业/答案服务需要租户隔离、凭据保险箱、
  队列和按用户限流，不能靠这个单进程接缝直接扩展。

## 备选方案

- **Playwright 打开答题页**：能拿到更完整的 DOM（包括加密字体渲染），但会给
  常驻服务引入浏览器依赖，和零构建、运行时只有 `ws` 的约束冲突。
- **自动提交答案**：产品明确要求人工复核；自动提交还会引入误提交、账号风控
  和学术诚信风险，拒绝。
- **字体解密**：`selectWorkQuestion` 已返回明文，不需要为它引入字体 cmap 解码；
  如果将来接口也加密，再单独评估。
- **持久化题目/答案**：便于复习和历史对比，但需要新的 schema、版本与清理策略；
  当前先按需生成，等真实使用需求出现再做。
