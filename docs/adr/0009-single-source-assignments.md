# ADR 0009：收敛为学习通单来源的 Assignment 模型

- 日期：2026-11-10
- 状态：已接受

## 背景

ADR 0008 移除了 QQ 接入，但保留了 `sourceKind: 'chaoxing' | 'manual'`、
手工新增待办和「未配置学习通也能启动」的兜底路径。产品方向已经明确为
**只面向学习通**，继续保留多来源抽象会让领域模型、API 和面板都围绕一个
不存在的来源分支生长。

## 决策

1. **领域模型改名并收敛**：
   - `Todo` → `Assignment`
   - 删除 `sourceKind`、`source*` 前缀字段
   - 字段改为 `externalId` / `courseId` / `courseName` / `summary` / `url`
2. **删除手工待办**：移除 `POST /api/todos`、面板新增表单和 `manual` 来源。
   作业只能由学习通同步产生。
3. **API 改名**：`/api/todos` → `/api/assignments`，列表响应键改为 `assignments`。
4. **启动必须配置学习通**：没有账号密码或 Cookie 时拒绝启动；AI 仍是可选项。
5. **存储 schema v5**：
   - 表从 `todos` 改为 `assignments`
   - 学习通作业按 `external_id` 去重并保留最新一条
   - 非学习通待办归档到 `legacy_todos`，不删除数据但不再展示

## 后果

- 面板不再有「新增待办」入口，列表中的每一项都对应一份学习通作业。
- 外部 agent 的取题/草稿/提交路径改为 `/api/assignments/:id/...`。
- 旧数据库升级后，手工或 QQ 待办只存在于 `legacy_todos`，需要时可用 SQLite
  手工查看；产品内不再提供迁移回作业列表的路径。
