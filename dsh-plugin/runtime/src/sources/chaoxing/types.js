/**
 * 学习通作业同步的领域类型。
 *
 * 这一层刻意不依赖 HTTP 与 SQLite：解析器只产出 `ChaoxingAssignment`，
 * 入库策略在 sync.ts，抓取策略在 client.ts。这样解析规则可以拿真实 HTML 片段单测，
 * 不需要网络或 Cookie。
 */
export {};
