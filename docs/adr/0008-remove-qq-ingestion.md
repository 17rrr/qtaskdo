# ADR 0008：移除 QQ 消息接入，收敛为学习通作业工具

- 日期：2026-11-10
- 状态：已接受；其中保留的 `manual` 来源后来由 [ADR 0009](./0009-single-source-assignments.md) 移除

## 背景

项目最初的目标是「NapCat 读取 QQ 群消息 → AI 抽取待办 → 官方 QQ 机器人提醒」。
学习通作业能力加入后，产品方向已经转为「学习通作业同步、取题、AI 答案草稿与
人工确认提交」。QQ 群消息接入、NapCat 管理、官方机器人推送不再是产品的一部分，
继续保留会带来三方面问题：

1. 启动必填 `ONEBOT_ACCESS_TOKEN` 与 `WATCHED_GROUP_IDS`，与学习通使用场景无关。
2. 待办领域模型里混入 `source_group_id`、`source_sender_id`、`source_message_id`
   等群消息字段，学习通同步只能借用这些字段表达课程与作业 ID。
3. 面板、状态接口和测试里保留大量 NapCat / 群管理逻辑，掩盖真正的学习通链路。

## 决策

1. **删除 QQ / NapCat 子系统**：`onebot/`、`endpoint/`、`pipeline/`、`notify/`、
   `rules/`、`ai/extractor.ts`、`ai/validate.ts` 与对应测试、前端 `napcat.js`。
2. **移除 `ws` 依赖**：运行时不再有第三方依赖。
3. **领域模型改为学习通语义**：
   - `sourceKind`: `'chaoxing' | 'manual'`
   - `sourceExternalId`：作业 ID（workId / taskrefId）
   - `sourceCourseId` / `sourceCourseName`：课程
   - `sourceSnippet` / `sourceUrl`：平台状态摘要与作业链接
   - 删除 `sourceSenderId`、`aiConfidence`、`notifiedAt`、`dueNotifiedAt`
4. **存储 schema 升级到 v4**：启动时重建 `todos` 表并保留全部待办行；
   学习通来源映射到新字段，旧 QQ 来源降级为手工待办。删除 `groups` 与
   `bot_contacts` 表。
5. **配置收敛**：只保留面板、数据目录、时区、AI 与学习通配置；没有必填项，
   不配学习通时仍可作为手工待办面板启动。
6. **推送链路整体移除**：当前没有通知渠道；待办到期只做展示与排序，不做后台推送。

## 后果

- `GET /api/todos` 的筛选参数从 `groupId` 改为 `courseId`；`/api/groups` 与
  `/api/napcat*` 路由删除。
- 面板不再显示 NapCat 连接、最近消息、缓冲区、群列表或推送状态。
- 旧数据库的迁移不删除待办，但旧群消息待办失去来源元信息，显示为手工待办。
- 未来若要重新加入通知能力，应作为独立的通知模块接入，而不是恢复 QQ 读取链路。
