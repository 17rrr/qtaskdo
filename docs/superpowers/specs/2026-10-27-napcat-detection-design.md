# NapCat 检测与接入修复设计（官方文档可确定的部分）

- 日期：2026-10-27
- 状态：待评审
- 依据：NapCat 官方文档 `guide/boot/Shell`、`config/basic`；交接文档 `20261027-160142-489-NapCat-一体化对接.md`
- 前情：真实的 NapCat 从未在本机运行过。所有 `src/napcat/` 代码都是对着模拟目录验证的。

## 1. 问题

真机验证（P0）之前，官方文档已经能把其中三处判错。逐条给出证据：

| # | 现象 | 证据 | 本次是否修 |
|---|---|---|---|
| 1 | 一键安装后检测不到 NapCat | 官方：`NapCatInstaller.exe` 完成后进入 `NapCat.XXXX.Shell` 目录。而 `setup.ts:83-94` 是精确目录名白名单（`~/NapCat.Shell` 等），没有通配 | ✅ 修 |
| 2 | Linux 安装后检测不到 | 官方：一键脚本装到 `~/Napcat`，QQ 在 `~/Napcat/opt/QQ/...`。而候选目录只有 `~/Napcat/NapCat.Shell`（多一层），`locateConfigDir` 只认 `<installDir>/config` 与 `<installDir>/resources/app/...`（少一层 `opt/QQ`） | ✅ 修 |
| 3 | 拿不到二维码时用户无从下手 | 官方：NapCat 自带 WebUI，默认 `6099`，token 在 `<configDir>/webui.json`，WebUI 内就有 QRCode 登录。而全仓库无 `6099`，从不读 `webui.json`；`findQrcodeFile`（`process.ts:130-158`）只猜三个候选路径 | ✅ 修 |
| 4 | 快登可能静默失效 | 官方只写了 `launcher.bat 123456789`。而 `process.ts:85` 对所有启动脚本一视同仁追加裸 QQ 号 | ❌ 等真机 |
| 5 | 登录阶段推断可能与真实日志不符 | 官方日志示例是 `[info] [NapCat] [WebUi] WebUi User Panel Url: http://127.0.0.1:6099/webui?token=xxxxx`，`inferLoginPhase` 的正则不认 | ❌ 等真机 |

第 4、5 条以及 `qrcode.png` 的真实 cachePath，只有跑一次真 NapCat 才知道答案。本设计刻意不猜它们。

## 2. 目标

用户装完 NapCat（任一官方安装方式）后，**不需要手工翻目录**：面板能自己找到它、能写配置、能启动，二维码拿不到时有一条一定可用的兜底路径。

## 3. 非目标

- 不做全盘搜索（慢、不可接受）。
- 不支持 Docker / AppImage / macOS / Termux 的进程控制。这些安装方式没有本地启动脚本，或者根本不在同一台机器上；README 里说明边界即可。
- 不接管 NapCat 自己的 WebUI，也不代理它。我们只给出地址。
- 不实现自动更新 NapCat。官方已有 NapCatQQ-Desktop 做这件事。

## 4. 设计

### 4.1 目录发现：固定父目录 + 通配展开

把 `candidateInstallDirs()` 从「精确目录名列表」改成两段：

1. **父目录列表**（`~`、`~/Desktop`、`~/Downloads`、`~/Documents`、`~/Napcat`、`C:\`、`/opt`）；
2. 在每个父目录下 `readdirSync`，取名字匹配 `/^napcat.*\.shell$/i` 的子目录，再交给现有的 `looksLikeNapCat()` 过滤。

匹配用正则而不是 `NapCat*` 字符串，是为了同时覆盖一键包的 `NapCat.4.8.113.Shell` 与小写变体。排序规则：把目录名里的连续数字段按数值逐段比较，大的排前面；**只要有一边带数字就走数值比较**，所以无版本号的 `NapCat.Shell`（手动解压的旧副本）永远排在所有版本化目录之后；两边都没有数字时按字符串降序。排序是全局的，不按父目录分组 —— 用户常把新版本解压到别处而旧版本还留在 `~` 下，逐父目录排会让那份旧的优先，面板于是去启停一个过时的版本。

`detectNapCat` 额外接受 `parentDirs` 注入（默认 `candidateParentDirs(home)`）。这只是为了让测试不依赖宿主机真实的 `/opt`、`C:\` 里有什么——否则一个按本文档把 NapCat 装在 `/opt` 的贡献者会看到与自己改动无关的红测试。

`readdirSync` 失败（父目录不存在、无权限）按空处理，绝不抛错——检测路径必须永远不致命。

### 4.2 配置目录层级

`locateConfigDir()` 改成在两个前缀下查找同一批相对路径：

- 前缀 `''`：`config`、`resources/app/app_launcher/napcat/config`
- 前缀 `opt/QQ/`：`resources/app/app_launcher/napcat/config`

这样既覆盖 Windows 一键包（`<installDir>/config`），也覆盖 Linux 一键脚本（`<installDir>/opt/QQ/resources/app/app_launcher/napcat/config`）。`~/Napcat` 本身成为候选根目录后，Linux 路径自然对上。

相应地，`looksLikeNapCat` 要多认一个标记：`opt/QQ/resources/app/app_launcher/napcat`。**认到 `napcat` 这一层而不是停在 `opt/QQ`** —— 如果只看 `opt/QQ`，把任意 QQ 安装包/rootfs 解压到 `~/Napcat` 下的人会看到「已找到 NapCat，但还没有登录记录」，被引去扫一个并不存在的程序。

优先级：扫出来的 `NapCat.XXXX.Shell`（散装解压或一键包）排在 `~/Napcat` 之前，因为它意味着用户手工选定的那一份；`~/Napcat` 只是官方脚本的默认位置。两者并存时取前者，测试钉住了这个顺序。

### 4.3 读取 `webui.json`

新增纯函数：

```ts
export interface WebuiInfo {
  /** 可直接打开的面板地址，host 已归一；含 token 查询参数 */
  url: string;
  /** WebUI 是否启用（port === 0 表示禁用） */
  enabled: boolean;
}

export function readWebuiInfo(configDir: string | null): WebuiInfo | null
```

规则：

- 读 `<configDir>/webui.json`，复用 `parseConfigText`（JSON5 宽容解析：注释、单引号、无引号键）。
- `port` 缺失、不是有限数值、或不是 `0`–`65535` 的整数 → 返回 `null`。`port === 0` → `{ url: '', enabled: false }`，官方用它表示禁用。
- `host` 为 `0.0.0.0`、`::`、`[::]`、空、缺失、`localhost` → 归一到 `127.0.0.1`。这些语义都是「监听全部网卡」，双栈下 IPv4 回环可达。
- **`::1` / `[::1]` 刻意不归一**：IPv6 回环与 IPv4 回环是两个不同的 socket。NapCat 只监听 `::1` 时，指向 `127.0.0.1` 的链接只会 `ECONNREFUSED`，兼底按钮永远点不开。它们走下面的方括号分支，保持 `http://[::1]:6099/webui`。
- **IPv6 字面量要补方括号**：非回环的 IPv6（如 `fe80::1`）不加 `[]` 拼出来的是 `http://fe80::1:6099/webui`，`new URL()` 直接拒绝，面板上的兜底按钮点了只会报错。所以含 `:` 且未带方括号的 host 一律包成 `[host]`。
- `token` 经 `encodeURIComponent` 编码后进查询串；空 token 则省略查询参数。**编码本身也在 `try` 里**：孤立代理项（如 `"\ud800"`）会让 `encodeURIComponent` 抛 `URIError`，而那会破掉「任何失败都返回 null」的契约。
- url 形如 `http://<host>:<port>/webui?token=<token>`；`token` 为空则省略查询参数。
- 文件不存在或解析失败 → `null`。**不抛错**：这是增强路径，不是依赖。

### 4.4 对外视图

`NapCatStatusView`（`src/web/api.ts`）增加一个字段：

```ts
webui: WebuiInfo | null;
```

由 `adapter.ts` 的 `status()` 填充，数据源是 `paths.configDir`。`GET /api/napcat` 与 `/api/napcat/status` 自动带上，不需要新路由。

面板拿到 `webui.url` 后：

- `stage` 不是 `not_installed` 时显示一个链接（`target="_blank"`，`rel="noopener noreferrer"`）。它放在接入按钮下方、二维码区域上方的**固定位置**，不在两者之间跳来跳去；`webui` 为 `null`、`enabled === false`、或 `url` 为空串时不显示。原文只列了 `not_configured` / `configured_offline`，实现时放宽到「除未安装以外」：`no_account` 恰恰最需要这个入口——还没登录过 NapCat 时，扫码正是在它的 WebUI 里做；`connected` 下多一条链接是噪音但无害。等扫码却没拿到图时文案切成「在 NapCat WebUI 里扫码登录」并套用 `.primary` 高亮。

  **CSS 陷阱**：给这个 `<a>` 写 `display: inline-flex` 会压住 UA 样式表的 `[hidden] { display: none }`（作者样式优先），于是未安装时链接会带着占位 `#` 冒出来。必须显式补 `a.napcat-webui[hidden] { display: none; }`。这是浏览器实测发现的，静态审查看不出来。
- 二维码区域留在固定位置：**进程处于 `running` / `starting` 且** `loginPhase` 为 `waiting_qrcode` / `qrcode_scanned` 时整块显示。单看 `loginPhase` 不够——NapCat 停止后它可能仍停在 `waiting_qrcode`，那张图就成了残影。
- **只藏 `<img>`、不藏整块**：`loginPhase` 与图是否就位无关，而且 `qrcode.png` 有 5 分钟新鲜度门槛、图像随时可能“消失”；藏掉整块会连用户唯一的确认提示「已扫描，请在手机上确认登录」一起吞掉。
- **坏图与没图要分开**：0 字节或写了一半的 `qrcode.png` 能通过存在性检查，解出来是空 base64，`<img>` 只渲染出一个破图框。靠 `<img>` 的 `error` / `load` 事件记下「哪一张 src 坏过」（记 src 而不是布尔：同一张坏图不该每轮轮询闪一下，换新图要立即重新给机会），坏图时藏图并把提示改成「读不出来」。
- 没图时提示文案按「有没有可用的 WebUI 链接」二选一：有链接才说「请用上方…」，没有就给中性文案（NapCat 的 WebUI 或控制台）。链接的文案与高亮用同一个判断，「坏图」也算「没拿到图」。
- `webui === null` 或 `enabled === false` 时不显示，退回现有文案。

### 4.5 文案

`describeStage()` 的 `not_installed` 提示补上官方的一键路径，并按平台给不同说法：

- Windows：`NapCat.Shell.Windows.OneKey.zip` → `NapCatInstaller.exe` → 进入 `NapCat.XXXX.Shell` → `napcat.bat`；手动安装则解压 `NapCat.Shell.zip` 双击 `launcher.bat`（Win10 用 `launcher-win10.bat`）。
- Linux：官方一键脚本（装到 `~/Napcat`）。
- 两种情况都提示：装在非常规位置时用 `NAPCAT_DIR` 指定。

### 4.6 文档

- README「快速开始」补：一键安装后目录名带版本号、`NAPCAT_DIR` 的作用、以及拿不到二维码时用 NapCat WebUI 登录。
- README「风险提示」补一句：NapCat 自己的 WebUI 默认绑 `0.0.0.0:6099`，本程序只绑 `127.0.0.1`，两者不同；公网部署必须先改 WebUI 的 host 与 token。

## 5. 测试策略

沿用现有分层，全部用文件系统 fixture，不起真进程：

| 文件 | 新增断言 |
|---|---|
| `src/napcat/setup.test.ts` | `NapCat.4.8.1.Shell` 目录能被通配找到；多个版本并存时取版本号最大者（同一父目录内与跨父目录两种情况）；无版本号的 `NapCat.Shell` 排在版本化目录之后；父目录不存在时不抛错；`~/Napcat` 根 + `opt/QQ/...` 层级能定位 config；`readWebuiInfo` 的 0.0.0.0/:: 归一、`::1` 保留 IPv6 形式、非回环 IPv6 补方括号、`port: 0` 禁用、BOM/注释容忍、孤立代理项 token 不抛错、缺文件返回 null |
| `src/web/api.test.ts` | `GET /api/napcat` 响应含 `webui`，无 `webui.json` 时为 `null` |
| `src/napcat/process.test.ts` | 不改（本次不动 `process.ts`） |

不新增依赖，不引入真实网络。

## 6. 验收标准

1. 在一个只有 `NapCat.4.8.113.Shell/{napcat.bat,config/onebot11_123.json}` 的临时目录里，`describeStage` 返回 `not_configured` 而不是 `not_installed`。
2. 该目录下的 `webui.json` 若写 `host: "0.0.0.0", port: 6099, token: "t"`，`GET /api/napcat` 返回 `webui.url === "http://127.0.0.1:6099/webui?token=t"`。
3. Linux fixture `~/Napcat/opt/QQ/resources/app/app_launcher/napcat/config/onebot11_1.json` 能被识别为账号。
4. `npm test` 全绿，`npm run typecheck` 零错误。

## 7. 风险

- **通配扫描的耗时**：每个父目录一次 `readdirSync`，共 7 次。父目录不存在时立即返回。面板 `/api/napcat` 每次请求都会跑一遍，实测量级是微秒级，可接受；若将来目录巨大，再加缓存。
- **多版本并存取最新**：版本号解析若遇到非数字段（如 `NapCat.Shell`），退化为按字符串排序。这是启发式，不是承诺。
- **`webui.json` 的 token 会失效**：官方文档说明扫码登录后 WebUI token 会刷新。面板只给链接，不缓存 token，所以用户点开时若 401，刷新面板即可拿到新值。
- 本设计不改变第 4、5 条缺口，真机跑起来后仍可能需要改 `resolveLaunchCommand` 与 `inferLoginPhase`。
- **Linux 装到 `~/Napcat` 时，启动脚本在更深的层级**：`resolveLaunchCommand` 与 `findQrcodeFile` 都只看 `<installDir>` 顶层，而 Linux 实际布局是 `<installDir>/opt/QQ/resources/app/app_launcher/napcat/`。后果是面板会把「启动 NapCat」显示出来、点了报「找不到启动脚本」。本设计刻意不动 `process.ts`（真实脚本路径需要真机确认，猜了就是又一次「看起来做了」），留到真机验证后处理：要么把该子目录当作启动目录传给进程模块，要么在 API 里暴露一个「有启动脚本吗」的标记让面板隐藏按钮。
