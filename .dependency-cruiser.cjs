/**
 * 依赖规则校验。用 dependency-cruiser 而不是手写 import 扫描：
 * 它解析真实模块图，能处理 TS 的 `.ts` 后缀导入、循环依赖和路径规则。
 *
 * 跑法：npm run arch（已包含在 npm run check 里）
 */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: '依赖图必须无环；出现环说明边界需要拆。',
      from: {},
      to: { circular: true },
    },
    {
      name: 'store-no-upward',
      severity: 'error',
      comment: 'store 是持久化底座，只能依赖 core。',
      from: { path: '^src/store/' },
      to: { path: '^src/(sources|assignments|web)/' },
    },
    {
      name: 'sources-no-upward',
      severity: 'error',
      comment: 'sources 是学习通 I/O；不能依赖 assignments/web。',
      from: { path: '^src/sources/' },
      to: { path: '^src/(assignments|web)/' },
    },
    {
      name: 'assignments-no-web',
      severity: 'error',
      comment: '业务编排不能依赖 HTTP 层。',
      from: { path: '^src/assignments/' },
      to: { path: '^src/web/' },
    },
    {
      name: 'web-no-sources',
      severity: 'error',
      comment: 'HTTP 层通过 assignments/store 取能力，不直接碰学习通解析。',
      from: { path: '^src/web/' },
      to: { path: '^src/sources/' },
    },
    {
      name: 'core-no-layers',
      severity: 'error',
      comment: '顶层 core 模块只能依赖 core 内部；main/chaoxing-runtime 是组合根，例外。',
      from: {
        path: '^src/(?!main\\.ts$|chaoxing-runtime\\.ts$)[^/]+\\.ts$',
      },
      to: { path: '^src/(store|sources|assignments|web)/' },
    },
    {
      name: 'inner-no-composition',
      severity: 'error',
      comment: '组合根负责组装各层；被组装的模块不能反向依赖具体运行时。',
      from: { path: '^src/', pathNot: '^src/(main|chaoxing-runtime)\\.ts$' },
      to: { path: '^src/(main|chaoxing-runtime)\\.ts$' },
    },
    {
      name: 'public-no-server-or-plugin',
      severity: 'error',
      comment: '独立 Web 面板只通过 HTTP 使用服务，也不依赖 DSH 插件的实现。',
      from: { path: '^public/' },
      to: { path: '^(src|dsh-plugin)/' },
    },
    {
      name: 'src-no-plugin',
      severity: 'error',
      comment: '核心应用不能依赖 DSH 插件。',
      from: { path: '^src/' },
      to: { path: '^dsh-plugin/' },
    },
    {
      name: 'plugin-no-src',
      severity: 'error',
      comment: '插件只能通过 HTTP 调 qtaskdo，不能 import 源码。',
      from: { path: '^dsh-plugin/' },
      to: { path: '^src/' },
    },
    {
      name: 'plugin-no-runtime',
      severity: 'error',
      comment: '内嵌服务是独立进程；Host/Client 不能通过 import 调用它的实现。',
      from: { path: '^dsh-plugin/', pathNot: '^dsh-plugin/runtime/' },
      to: { path: '^dsh-plugin/runtime/' },
    },
    {
      name: 'client-no-harness-primitives',
      severity: 'error',
      comment: 'Client 插件不能直接加载 Harness Client 包；复制组件时只保留 --dsw-alias-* token。',
      from: { path: '^dsh-plugin/client\\.js$' },
      to: { path: 'dsh-client-ui-primitives' },
    },
  ],
  options: {
    // runtime 是生成物：不遍历其内部，但保留指向它的边供 plugin-no-runtime 检查。
    doNotFollow: { path: 'node_modules|^dsh-plugin/runtime/' },
    exclude: { path: 'node_modules|^dsh-plugin/homework/|\\.test\\.ts$' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
    reporterOptions: {
      text: { highlightFocused: true },
    },
  },
};
