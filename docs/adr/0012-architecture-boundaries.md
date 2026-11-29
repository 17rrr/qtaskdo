# ADR 0012：分层依赖用 dependency-cruiser 强制

- 状态：已采纳
- 日期：2026-11-19
- 相关：`AGENTS.md`、`docs/architecture.md`

## 背景

`src/store/index.ts` 曾是 593 行，其中 `openStore()` 一个闭包约 400 行，
把连接、PRAGMA、事务重试、建表/迁移、行映射、作业 CRUD、kv 全装在一起。
同时 `src/sources/chaoxing/` 反向 import 了 `src/assignments/` 的两个模块，
而 `AGENTS.md` 当时写的依赖方向是 `web → assignments → sources/store`，
文档与代码不一致。

另外，根目录 `npm test` 直接跑 `node --test`，会把 `dsh-plugin/test/proxy.test.mjs`
一并扫进去；该测试会拉起 sidecar，在根目录跑会挂住。测试入口需要分层。

## 决策

1. **明确分层**：core → store → sources → assignments → web，`main.ts` /
   `chaoxing-runtime.ts` 是组合根，`dsh-plugin/` 只能通过 HTTP 调用。
   规则写进 `docs/architecture.md`。
2. **消掉反向边**：把 `answer-format.ts` 和题目类型 `questions.ts` 移到 `src/` 顶层，
   让 `sources` 和 `assignments` 都依赖 core，而不是互相依赖。
3. **拆 store**：`connection.ts`（连接/事务）、`schema.ts`（建表/迁移）、
   `rows.ts`（行映射/时间）、`assignments.ts`（CRUD）、`meta.ts`（kv）、
   `types.ts`（契约），`index.ts` 只组装。
4. **用 dependency-cruiser 校验**：配置在 `.dependency-cruiser.cjs`，
   用 `npm run arch` 跑；`npm run check` = typecheck + arch + tests。
5. **测试入口收口**：根 `npm test` 只跑 `src/**/*.test.ts` 和 `tests/*.test.ts`；
   插件测试留在 `dsh-plugin/` 自己的 `npm test`。

## 为什么不是手写扫描器

第一版确实写了一个约 170 行的 `tests/architecture.test.ts`，用正则扫 import。
它能用，但这是在重复造轮子：

- 正则不理解 AST，注释、字符串里的示例 import 都会误判，需要额外写去注释逻辑；
- 循环依赖、TS 的 `.ts` 后缀解析、路径别名都要自己补；
- 每加一条规则就改测试代码，而不是改配置。

`dependency-cruiser` 是专门做这件事的成熟工具：解析真实模块图、支持 TS、
内置循环检测、规则是声明式配置。多一个 devDependency，换掉一套自维护的扫描器，
这笔账是划算的。

其他候选：

- **ESLint + `import/no-restricted-paths`**：也成熟，但仓库本来没有 ESLint，
  引入通用 linter 会顺带带来一套风格规则和更慢的启动；这里只需要依赖方向。
- **TypeScript project references / paths**：能约束模块解析，但不能表达
  “store 不能依赖 web”这种跨目录的运行时 import 规则。
- **只靠 code review**：已经在文档里写过方向，实际仍出现了反向边；
  没有自动检查的约定不算约定。

## 后果

- 新增 `dependency-cruiser` devDependency；运行时依赖仍然是零。
- 分层或新增目录时，要同步改 `.dependency-cruiser.cjs` 和 `docs/architecture.md`；
  规则不覆盖的新边不会被自动发现。
- `npm run check` 成为完成前的统一门禁；`npm test` 不再负责插件测试。
- `src/web/api.ts`（722 行）和 `dsh-plugin/index.js`（1139 行）仍是热点，
  本次没有拆：前者应在加下一个端点前按资源拆分，后者等插件侧未提交改动稳定后再拆。
- 本次没有改 `dsh-plugin/client.js` 等未提交文件，避免和进行中的工作冲突。
