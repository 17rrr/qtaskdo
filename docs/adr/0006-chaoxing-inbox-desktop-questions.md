# ADR 0006：通过收件箱与电脑端作答页获取 taskrefId 作业题目

- 日期：2026-11-10
- 状态：已接受

## 背景

ADR 0004 使用 `selectWorkQuestion` 只读取题。实测发现，部分作业的链接是
`/mooc-ans/android/mtaskmsgspecial?taskrefId=...`，不是 `workId` 形式的
`work/task` 链接；`selectWorkQuestion` 对这类作业返回「此作业已被老师删除」。
手机答题页虽然能取题，但要逐题翻页，一份 30 题的作业需要 30 次 GET，慢且更容易
触发风控。

学习通电脑端主界面（`i.chaoxing.com/base`）的收件箱里，作业通知附件带有
`examApi/intoexamorwork?...` 入口。跟随该入口会 302 到
`/mooc-ans/mooc2/work/dowork`，**一页返回整份作业的全部题目**。这条路径与
用户在浏览器里点击作业一致，已验证 30 题（18 单选、9 填空、3 计算）一次可取。

## 决策

1. **收件箱入口**：`i.chaoxing.com/base` → `notice.chaoxing.com/pc/notice/myNotice`
   → `POST /pc/notice/getNoticeList`，按 `att_web.examOrWorkId` 匹配
   `taskrefId`，取附件里的 `att_web.url`。列表分页时最多翻 5 页。
2. **电脑端题目页**：跟随 `intoexamorwork` 的 302 链到
   `/mooc-ans/mooc2/work/dowork`，只发 GET；用现有 `parseQuestionPage` 解析。
   电脑端 DOM 由外层 `TiMu` 容器包住多个 `questionLi`，题型在 `typeName`，
   选项是 `answerBg` + `aria-label` + `answer_p`，这些结构已加入解析器。
3. **主路径不变**：普通 `workId` 作业仍用 `selectWorkQuestion`；只有
   `taskrefId` 作业、或题目接口明确返回解析错误时，才降级到电脑端题目源。
4. **不碰正式提交**：电脑端页面有
   `/mooc-ans/work/addStudentWorkNewWeb` 提交表单，本功能只读取 HTML，
   绝不 POST。草稿保存仍走手机页 `tempSave=true`（ADR 0005）。
5. **跳转安全**：只跟随 chaoxing.com 的 https 跳转；`i.chaoxing.com` 的
   同主机 http 跳转升级为 https 再访问，不发明文请求；每次跳转重新读取
   Cookie，带上服务端刚下发的 `spaceFidEnc`。
6. **可观察失败**：找不到收件箱入口、作业不在列表中、收件箱结构变化都返回
   明确错误，不静默当成「没有题目」。

## 后果

- AI 答题多 3 次请求（个人空间、收件箱、通知列表）+ 1 次电脑端作答页；
  相比手机页 30 次 GET，网络开销和风控暴露都更小。
- 打开电脑端作答页仍可能被学习通记为「开始作答」；这是一次 GET 的副作用，
  产品上应在面板说明。草稿保存不会自动提交。
- 收件箱与电脑端 DOM 都是外部依赖；学习通改版时需要更新
  `src/sources/chaoxing/inbox.ts` 与 `question-parse.ts` 及其 fixture。
- 收件箱路径依赖官方 `i.chaoxing.com` / `notice.chaoxing.com`；校园镜像或
  定制域名部署可能不可用，此时 `taskrefId` 作业会返回明确错误。
- 图片题仍只能给文字建议；计算/简答题仍不支持草稿保存，但可以正常显示 AI 答案。

## 备选方案

- **手机答题页逐题取题**：已验证可行，但 30 次 GET；作为最后兜底，不作为默认。
- **`selectWorkQuestion`**：单次只读，但对 `taskrefId` 作业无效。
- **`selectWorkQuestionYiPiYue` / `viewWork` / `doHomeWorkPreview`**：实测
  「无权限」或 404，对未提交/草稿作业不可用。
- **学习通 App 接口**：可能只读，但需要真实抓包与签名，尚未验证；当前不引入。
- **Playwright 打开页面**：能渲染但依赖重，且仍会进入作答页，拒绝。
