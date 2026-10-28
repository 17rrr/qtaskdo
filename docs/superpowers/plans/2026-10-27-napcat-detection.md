# NapCat 检测修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让面板在官方安装方式（Windows 一键包 `NapCat.XXXX.Shell`、Linux `~/Napcat`）下能自己找到 NapCat，并在拿不到二维码时给出 NapCat 自带 WebUI 这条一定可用的兜底路径。

**Architecture:** 改动全部落在「文件系统探测」这一层：`setup.ts` 的目录发现从精确名白名单改为「固定父目录 + 通配展开」，配置目录查找加 `opt/QQ` 前缀，新增纯函数 `readWebuiInfo()` 解析 `<configDir>/webui.json`。结果通过 `NapCatStatusView.webui` 一路透到面板。`process.ts` 一行不动——真实日志、`qrcode.png` 的真实路径、`napcat.bat` 的快登参数都留到真机验证后再改。

**Tech Stack:** Node 24+ 直接运行 TypeScript（类型擦除，无构建），`node:test` + `node:assert/strict`，运行时依赖只有 `ws`。`tsconfig.json` 开启 `erasableSyntaxOnly`（不能用 `enum`/`namespace`/构造参数属性）与 `noUncheckedIndexedAccess`（索引访问结果可能是 `undefined`）。

---

## 执行环境限制（先读这一条）

**这台机器上 `bash` 没有可用 shell**（找不到 Git Bash / MSYS2）。因此：

- 计划里每条 `node --test ...` 与 `npm run typecheck` 都**必须真的执行**并把输出贴进验证记录；执行不了就如实写「未验证」，**不许假定通过**。
- 若执行环境恢复了 shell，命令照原样跑。
- 每一步的提交由宿主的 todo 机制完成（`todo_update` 的 `commitSubject`），不要手写 `git commit`。

`npm test` 是裸 `node --test`（自动发现 `*.test.ts`），单独跑某个文件用 `node --test src/具体文件.test.ts`。

---

## File Structure

| 文件 | 职责 | 本次改动 |
|---|---|---|
| `src/napcat/setup.ts` | 纯文件系统探测：找安装目录、找 config 目录、读/写 OneBot 配置、判定阶段 | 加通配发现、加 `opt/QQ` 前缀、新增 `readWebuiInfo`、改 `not_installed` 文案 |
| `src/web/api.ts` | HTTP 路由与对外视图类型 | `NapCatStatusView` 加 `webui` 字段 |
| `src/napcat/adapter.ts` | 把 setup/process 的结果组装成 `NapCatSetup` | 填充 `webui` |
| `public/index.html` | 面板结构 | 接入区块加一个兜底链接 |
| `public/app.js` | 面板交互 | 缓存视图与进程状态、渲染兜底链接、修「等扫码但没图」时显示破图 |
| `public/styles.css` | 面板样式 | 一条 `a.napcat-webui` 规则块 |
| `src/napcat/setup.test.ts` | 探测层单测 | 新增 9 条 |
| `src/web/api.test.ts` | 路由单测 | 桩补字段 + 新增 2 条 |
| `README.md` | 用户文档 | 一键安装路径、`NAPCAT_DIR`、WebUI 兜底、局域网暴露风险 |

---

## Task 1: `readWebuiInfo` —— 解析 `webui.json`

**Files:**
- Modify: `src/napcat/setup.ts`（在 `listAccounts` 之后追加，约 `:170`）
- Test: `src/napcat/setup.test.ts`

- [ ] **Step 1: 写失败的测试**

在 `src/napcat/setup.test.ts` 的 import 列表里补 `readWebuiInfo`：

```ts
import {
  OUR_CLIENT_NAME,
  describeStage,
  detectNapCat,
  ensureOurClient,
  findOurClient,
  parseConfigText,
  listAccounts,
  locateConfigDir,
  readOneBotConfig,
  readWebuiInfo,
} from './setup.ts';
```

在文件末尾追加：

```ts
test('webui.json：0.0.0.0 归一成回环地址，token 进查询串', () => {
  withTempDir((root) => {
    writeFileSync(
      join(root, 'webui.json'),
      JSON.stringify({ host: '0.0.0.0', port: 6099, token: 'abc 123' }),
    );
    // token 里的空格必须编码，否则面板拼出的链接打不开
    const expected = `http://127.0.0.1:6099/webui?token=${encodeURIComponent('abc 123')}`;
    assert.deepEqual(readWebuiInfo(root), { url: expected, enabled: true });
  });
});

test('webui.json：:: 也归一成回环地址', () => {
  withTempDir((root) => {
    writeFileSync(join(root, 'webui.json'), JSON.stringify({ host: '::', port: 6099, token: 't' }));
    assert.equal(readWebuiInfo(root)?.url, 'http://127.0.0.1:6099/webui?token=t');
  });
});

test('webui.json：用户明确绑定的非回环地址原样保留', () => {
  withTempDir((root) => {
    writeFileSync(
      join(root, 'webui.json'),
      JSON.stringify({ host: '192.168.1.5', port: 6099, token: '' }),
    );
    assert.equal(readWebuiInfo(root)?.url, 'http://192.168.1.5:6099/webui');
  });
});

test('webui.json：port 为 0 表示官方禁用，返回空 url', () => {
  withTempDir((root) => {
    writeFileSync(join(root, 'webui.json'), JSON.stringify({ host: '0.0.0.0', port: 0, token: 't' }));
    assert.deepEqual(readWebuiInfo(root), { url: '', enabled: false });
  });
});

test('webui.json：注释与 BOM 都能读（JSON5 容忍）', () => {
  withTempDir((root) => {
    writeFileSync(
      join(root, 'webui.json'),
      '\uFEFF{\n  // NapCat 的配置带注释\n  "host": "0.0.0.0",\n  "port": 6099,\n  "token": "t",\n}\n',
    );
    assert.equal(readWebuiInfo(root)?.url, 'http://127.0.0.1:6099/webui?token=t');
  });
});

test('webui.json：缺失 / 损坏 / configDir 为空时返回 null', () => {
  withTempDir((root) => {
    assert.equal(readWebuiInfo(root), null, '文件不存在');
    writeFileSync(join(root, 'webui.json'), '{ 这不是 json');
    assert.equal(readWebuiInfo(root), null, '解析失败');
    writeFileSync(join(root, 'webui.json'), JSON.stringify({ host: '0.0.0.0', port: 'abc' }));
    assert.equal(readWebuiInfo(root), null, 'port 非法');
    assert.equal(readWebuiInfo(null), null, 'configDir 为 null');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test src/napcat/setup.test.ts`
Expected: FAIL —— `SyntaxError: The requested module './setup.ts' does not provide an export named 'readWebuiInfo'`

- [ ] **Step 3: 写最小实现**

在 `src/napcat/setup.ts` 的 `listAccounts` 函数之后追加：

```ts
/** NapCat 自带 WebUI 的访问信息。它默认绑 0.0.0.0:6099，token 在 webui.json 里。 */
export interface WebuiInfo {
  /** 可直接打开的面板地址；host 已归一到回环地址，含 token 查询参数 */
  url: string;
  /** port 为 0 时官方语义是「禁用」，此时 url 为空串 */
  enabled: boolean;
}

/** 这些 host 都表示「监听全部网卡」，对用户来说等价于本机回环。 */
const LOOPBACK_HOSTS = new Set(['', '0.0.0.0', '::', '[::]', '::0', 'localhost']);

/**
 * 读取 `<configDir>/webui.json`，拼出可点击的 WebUI 地址。
 *
 * 这是「拿不到 qrcode.png」时的兜底：官方文档保证 WebUI 存在且带扫码入口，
 * 而 qrcode.png 的路径依赖 NapCat 的 cachePath 配置，我们只能猜。
 *
 * 任何异常都返回 null —— 这是增强路径，绝不能因为它让检测整体失败。
 */
export function readWebuiInfo(configDir: string | null): WebuiInfo | null {
  if (configDir === null) return null;

  const path = join(configDir, 'webui.json');
  if (!existsSync(path)) return null;

  let parsed: unknown;
  try {
    parsed = parseConfigText(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;

  const raw = parsed as { host?: unknown; port?: unknown; token?: unknown };

  // port 可以是数字或数字字符串；其余一律视为非法
  const port =
    typeof raw.port === 'number'
      ? raw.port
      : typeof raw.port === 'string' && raw.port.trim() !== ''
        ? Number(raw.port)
        : Number.NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65535) return null;
  if (port === 0) return { url: '', enabled: false };

  const hostRaw = typeof raw.host === 'string' ? raw.host.trim() : '';
  const host = LOOPBACK_HOSTS.has(hostRaw.toLowerCase()) ? '127.0.0.1' : hostRaw;

  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  const query = token === '' ? '' : `?token=${encodeURIComponent(token)}`;

  return { url: `http://${host}:${String(port)}/webui${query}`, enabled: true };
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test src/napcat/setup.test.ts`
Expected: PASS，新增 6 条全绿

- [ ] **Step 5: 提交**

`commitSubject`: `feat(napcat): read webui.json for a WebUI fallback address`

---

## Task 2: 通配发现 `NapCat.XXXX.Shell`

**Files:**
- Modify: `src/napcat/setup.ts`（`candidateInstallDirs` 之后、`detectNapCat` 之前，约 `:95`）
- Test: `src/napcat/setup.test.ts`

- [ ] **Step 1: 写失败的测试**

在 `src/napcat/setup.test.ts` 末尾追加：

```ts
test('一键包的目录名带版本号也能被发现（NapCat.4.8.113.Shell）', () => {
  withTempDir((root) => {
    const installDir = join(root, 'NapCat.4.8.113.Shell');
    mkdirSync(join(installDir, 'config'), { recursive: true });
    writeFileSync(join(installDir, 'napcat.bat'), '@echo off\n');

    const paths = detectNapCat({ userProvided: null, home: root });
    assert.equal(paths.installDir, installDir);
    assert.equal(paths.configDir, join(installDir, 'config'));
  });
});

test('同一父目录装了多个版本时，版本号大的优先', () => {
  withTempDir((root) => {
    for (const name of ['NapCat.4.9.2.Shell', 'NapCat.4.10.0.Shell', 'NapCat.4.8.113.Shell']) {
      const dir = join(root, name);
      mkdirSync(join(dir, 'config'), { recursive: true });
      writeFileSync(join(dir, 'napcat.bat'), '@echo off\n');
    }

    const paths = detectNapCat({ userProvided: null, home: root });
    assert.equal(paths.installDir, join(root, 'NapCat.4.10.0.Shell'));
  });
});

test('父目录不存在或没有匹配目录时不抛错', () => {
  withTempDir((root) => {
    assert.doesNotThrow(() => discoverShellDirs([join(root, '不存在'), root]));
    assert.deepEqual(discoverShellDirs([join(root, '不存在')]), []);
  });
});
```

并在 import 列表补 `discoverShellDirs`、`candidateParentDirs`：

```ts
import {
  candidateParentDirs,
  discoverShellDirs,
  OUR_CLIENT_NAME,
  describeStage,
  detectNapCat,
  ensureOurClient,
  findOurClient,
  parseConfigText,
  listAccounts,
  locateConfigDir,
  readOneBotConfig,
  readWebuiInfo,
} from './setup.ts';
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test src/napcat/setup.test.ts`
Expected: FAIL —— 导出不存在；修好导出后第 1、2 条仍 FAIL（`installDir` 为 `null`）

- [ ] **Step 3: 写实现**

在 `src/napcat/setup.ts` 的 `candidateInstallDirs` 之后追加：

```ts
/**
 * 常见父目录。NapCat 官方安装方式解压出来的目录名是带版本号的
 * （`NapCat.4.8.113.Shell`），所以只能从父目录去扫，不能写死名字。
 */
export function candidateParentDirs(home: string = homedir()): string[] {
  return [
    home,
    join(home, 'Desktop'),
    join(home, 'Downloads'),
    join(home, 'Documents'),
    // Linux 一键脚本装到 ~/Napcat
    join(home, 'Napcat'),
    'C:\\',
    '/opt',
  ];
}

/**
 * 在一批父目录下扫出形如 `NapCat.<版本>.Shell` 的子目录。
 *
 * 只扫一层、只扫固定父目录：全盘搜索会慢到不可接受，而安装位置基本就那几处。
 * 扫不动（不存在 / 无权限）就当没找到，检测路径永远不能抛错。
 */
export function discoverShellDirs(parentDirs: string[]): string[] {
  const found: string[] = [];
  for (const parent of parentDirs) {
    let names: string[];
    try {
      names = readdirSync(parent);
    } catch {
      continue;
    }
    const matched = names.filter((name) => /^napcat.*\.shell$/i.test(name));
    matched.sort(compareShellDirNames);
    for (const name of matched) found.push(join(parent, name));
  }
  return found;
}

/**
 * 按目录名里的数字段逐段比较，大的排前面。
 * 没有数字段时退化为字符串降序 —— 只是启发式，不是版本承诺。
 */
function compareShellDirNames(a: string, b: string): number {
  const na = a.match(/\d+/g) ?? [];
  const nb = b.match(/\d+/g) ?? [];
  if (na.length > 0 && nb.length > 0) {
    for (let i = 0; i < Math.max(na.length, nb.length); i += 1) {
      const va = Number(na[i] ?? '0');
      const vb = Number(nb[i] ?? '0');
      if (va !== vb) return vb - va;
    }
  }
  if (a === b) return 0;
  return a < b ? 1 : -1;
}
```

在 `detectNapCat` 里把候选列表改成先扫父目录：

```ts
  const candidates = [
    ...(options.extraCandidates ?? []),
    ...discoverShellDirs(candidateParentDirs(home)),
    ...candidateInstallDirs(home),
  ];
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test src/napcat/setup.test.ts`
Expected: PASS。特别注意原有的「探测：用户指定优先」「探测：常见位置」等用例仍绿

- [ ] **Step 5: 提交**

`commitSubject`: `fix(napcat): discover versioned NapCat.XXXX.Shell install dirs`

---

## Task 3: 配置目录支持 `opt/QQ` 层级（Linux 一键脚本）

**Files:**
- Modify: `src/napcat/setup.ts:99-108`（`locateConfigDir`）
- Test: `src/napcat/setup.test.ts`

- [ ] **Step 1: 写失败的测试**

在 `src/napcat/setup.test.ts` 末尾追加：

```ts
test('config 目录可以位于 opt/QQ 层级（Linux 一键脚本布局）', () => {
  withTempDir((root) => {
    const installDir = join(root, 'Napcat');
    const nested = join(installDir, 'opt', 'QQ', 'resources', 'app', 'app_launcher', 'napcat', 'config');
    mkdirSync(nested, { recursive: true });
    assert.equal(locateConfigDir(installDir), nested);
  });
});

test('Linux 布局下整条链路能走到「待配置」而不是「未安装」', () => {
  withTempDir((root) => {
    const installDir = join(root, 'Napcat');
    const configDir = join(
      installDir,
      'opt',
      'QQ',
      'resources',
      'app',
      'app_launcher',
      'napcat',
      'config',
    );
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'onebot11_123456.json'), '{}');

    const paths = detectNapCat({ userProvided: installDir });
    const described = describeStage({
      paths,
      accounts: listAccounts(paths.configDir),
      connected: false,
      targetUrl: TARGET,
      expectedToken: TOKEN,
    });

    assert.equal(paths.installDir, installDir);
    assert.equal(described.stage, 'not_configured');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test src/napcat/setup.test.ts`
Expected: FAIL —— `locateConfigDir` 返回 `null`（实际得到 `undefined`/`null`）

- [ ] **Step 3: 写实现**

把 `src/napcat/setup.ts` 的 `locateConfigDir` 整个替换为：

```ts
/**
 * 从一个安装目录里定位 config 目录。
 *
 * 官方两种布局：
 * - Windows Shell / 一键包：`<installDir>/config`
 * - Linux 一键脚本：`<installDir>/opt/QQ/resources/app/app_launcher/napcat/config`
 * - Framework 注入（不经过我们的启动脚本）：`<installDir>/resources/app/app_launcher/napcat/config`
 *
 * 三种都用「前缀 × 相对路径」穷举，找到就返回。
 */
export function locateConfigDir(installDir: string): string | null {
  const prefixes = ['', join('opt', 'QQ')];
  const suffixes = ['config', join('resources', 'app', 'app_launcher', 'napcat', 'config')];

  for (const prefix of prefixes) {
    for (const suffix of suffixes) {
      const candidate = prefix === '' ? join(installDir, suffix) : join(installDir, prefix, suffix);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test src/napcat/setup.test.ts`
Expected: PASS，原有的嵌套路径用例也仍绿

- [ ] **Step 5: 提交**

`commitSubject`: `fix(napcat): locate config dir under the Linux opt/QQ layout`

---

## Task 4: 把 `webui` 透到 API 视图

**Files:**
- Modify: `src/web/api.ts:78-87`（`NapCatStatusView`）
- Modify: `src/napcat/adapter.ts:1-2`（import）与 `:70-77`（返回值）
- Test: `src/web/api.test.ts:21-57`（桩）、`:529-538`（GET 用例）

- [ ] **Step 1: 写失败的测试**

在 `src/web/api.test.ts` 末尾追加：

```ts
test('GET /api/napcat 带上 NapCat WebUI 地址', () => {
  const setup = stubSetup({
    status: () => ({
      stage: 'not_configured',
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [{ qq: '123456', configPath: '/napcat/config/onebot11_123456.json' }],
      hint: '点下面写入配置',
      targetUrl: 'ws://127.0.0.1:16700',
      webui: { url: 'http://127.0.0.1:6099/webui?token=t', enabled: true },
    }),
  });
  const d = deps(undefined, null, setup);

  const response = call(req('GET', '/api/napcat'), d);
  assert.equal(response.status, 200);
  const view = response.json as { webui: { url: string; enabled: boolean } | null };
  assert.deepEqual(view.webui, { url: 'http://127.0.0.1:6099/webui?token=t', enabled: true });

  d.store.close();
});

test('GET /api/napcat 在没有 webui.json 时返回 null', () => {
  const d = deps();
  const response = call(req('GET', '/api/napcat'), d);
  const view = response.json as { webui: unknown };
  assert.equal(view.webui, null);
  d.store.close();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test src/web/api.test.ts`
Expected: FAIL —— `webui` 为 `undefined` 而非 `null`；第二条同样失败

- [ ] **Step 3: 加字段与填充**

`src/web/api.ts`，把 `NapCatStatusView` 替换为：

```ts
export interface NapCatStatusView {
  stage: string;
  installDir: string | null;
  configDir: string | null;
  accounts: Array<{ qq: string; configPath: string }>;
  hint: string;
  /** 本程序期望 NapCat 连的地址，面板要显示给用户看 */
  targetUrl: string;
  /**
   * NapCat 自带 WebUI 的访问地址。拿不到 qrcode.png 时面板用它兜底扫码。
   * 没有 webui.json（或 NapCat 禁用了 WebUI）时为 null。
   */
  webui: WebuiInfo | null;
}
```

在该文件的类型 import 处补：

```ts
import type { WebuiInfo } from '../napcat/setup.ts';
```

`src/napcat/adapter.ts`，import 行改为：

```ts
import { detectNapCat, describeStage, ensureOurClient, listAccounts, readWebuiInfo } from './setup.ts';
```

`status()` 的返回值补一行（在 `targetUrl` 之后）：

```ts
        targetUrl: options.targetUrl,
        webui: readWebuiInfo(paths.configDir),
```

`src/web/api.test.ts` 里所有 `NapCatStatusView` 字面量都要补 `webui`。执行：

Run: `grep -n "targetUrl: 'ws://127.0.0.1:16700'," src/web/api.test.ts`

对**每一处**命中，在它下一行插入：

```ts
      webui: null,
```

（`targetUrl` 只出现在 `NapCatStatusView` 里，所以这条规则无歧义；缩进按所在字面量对齐。`stubSetup` 的默认 status 也算一处。）

- [ ] **Step 4: 跑测试与类型检查**

Run: `node --test src/web/api.test.ts`
Expected: PASS

Run: `npm run typecheck`
Expected: 无输出（零错误）。若报「Property 'webui' is missing」，按 Step 3 的规则补齐遗漏处

- [ ] **Step 5: 提交**

`commitSubject`: `feat(napcat): expose the NapCat WebUI address through the API`

---

## Task 5: 面板兜底按钮

**Files:**
- Modify: `public/index.html:60-92`（接入区块）
- Modify: `public/app.js:586-616`（`renderNapCat`）、`:669-694`（`renderNapCatProcess`）
- Modify: `public/styles.css:682`（二维码区块之后）

- [ ] **Step 1: 加 DOM 节点**

`public/index.html`，在 `.napcat-actions` 这个 `div` 的闭合标签之后、二维码注释之前插入：

```html
          <!-- 兜底：面板读不到 qrcode.png 时，NapCat 自己的 WebUI 一定带扫码入口 -->
          <a
            class="napcat-webui"
            id="napcatWebuiLink"
            href="#"
            target="_blank"
            rel="noopener noreferrer"
            hidden
          >打开 NapCat WebUI</a>
```

- [ ] **Step 2: 注册元素引用**

`public/app.js` 的 `els` 对象里，在 `napcatRefresh` 之后加：

```js
  napcatWebui: document.getElementById('napcatWebuiLink'),
```

- [ ] **Step 3: 缓存状态并渲染链接**

`public/app.js`，在 `NAPCAT_STAGE_CLASS` 之后加两个模块级变量：

```js
// 两个渲染函数都要用到彼此的结果：二维码兜底需要「阶段」和「登录阶段」同时成立
let napcatView = null;
let napcatProcess = null;
```

在 `renderNapCat` 函数体第一行插入：

```js
  napcatView = view;
```

并把 `renderNapCat` 的最后一行（`els.napcatTarget.textContent = view.targetUrl;`）之后追加：

```js

  refreshNapcatWebuiLink();
```

在 `renderNapCatProcess` 函数体第一行插入：

```js
  napcatProcess = status;
```

并把它原来的这一行：

```js
  els.napcatQrcode.hidden = !showQrcode;
```

替换为：

```js
  // 有阶段但还没有图（cache/qrcode.png 路径可能因 NapCat 版本而异）时不要显示空框，
  // 交给下面那条 WebUI 兜底链接
  els.napcatQrcode.hidden = !showQrcode || !status.hasQrcode;
```

在函数末尾（`renderNapCatProcess` 的右花括号前）追加：

```js

  refreshNapcatWebuiLink();
```

新增函数，放在 `renderNapCatProcess` 之后：

```js
/**
 * 决定「打开 NapCat WebUI」这条兜底链接是否显示。
 *
 * 两个时机都要用：配置完但没连上时给用户一个能改网络配置的入口；
 * 等扫码却读不到 qrcode.png 时，它是唯一一定能扫码的地方。
 */
function refreshNapcatWebuiLink() {
  const webui = napcatView === null ? null : napcatView.webui;
  const available =
    napcatView !== null &&
    napcatView.stage !== 'not_installed' &&
    webui !== null &&
    webui !== undefined &&
    webui.enabled === true;

  els.napcatWebui.hidden = !available;
  if (!available) return;

  const fallback =
    napcatProcess !== null &&
    napcatProcess.loginPhase === 'waiting_qrcode' &&
    napcatProcess.hasQrcode === false;

  els.napcatWebui.href = webui.url;
  els.napcatWebui.textContent = fallback ? '在 NapCat WebUI 里扫码登录' : '打开 NapCat WebUI';
  els.napcatWebui.className = fallback ? 'napcat-webui primary' : 'napcat-webui';
}
```

- [ ] **Step 4: 加样式**

`public/styles.css`，在 `/* ── NapCat 登录二维码 ─ */` 这一块之前插入：

```css
/* 兜底入口：NapCat 自带 WebUI（默认 127.0.0.1:6099）。
   账号或端口不在本程序配置里时，这是我们唯一能给的「一定能扫码」的地址。 */
a.napcat-webui {
  display: inline-flex;
  align-items: center;
  margin-top: 10px;
  padding: 7px 12px;
  font-size: 12px;
  font-weight: 500;
  font-family: inherit;
  color: var(--text);
  background: var(--surface-2);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  text-decoration: none;
}

a.napcat-webui:hover {
  color: var(--accent);
  border-color: var(--accent-dim);
}

a.napcat-webui.primary {
  color: var(--accent);
  border-color: var(--accent-dim);
  background: var(--accent-glow);
}
```

- [ ] **Step 5: 手动验证（浏览器）**

启动面板（`npm start`），打开 `http://127.0.0.1:8787`：

- 未装 NapCat 时，接入区块**不出现**这条链接；
- 装了但没配好、且 `webui.json` 存在时，链接出现且 `<a>` 的 `href` 是 `http://127.0.0.1:6099/webui?token=…`；
- 浏览器控制台无报错。

若机器上没有可用浏览器/进程，这一步如实记「未验证」。

- [ ] **Step 6: 提交**

`commitSubject`: `feat(ui): offer the NapCat WebUI as a QR fallback`

---

## Task 6: `not_installed` 的指引补上官方安装路径

**Files:**
- Modify: `src/napcat/setup.ts:625-640`（`describeStage` 的 `not_installed` 分支）
- Test: `src/napcat/setup.test.ts`

- [ ] **Step 1: 写失败的测试**

在 `src/napcat/setup.test.ts` 末尾追加：

```ts
test('未安装时的指引提到一键安装与 NAPCAT_DIR', () => {
  const described = describeStage({
    paths: { installDir: null, configDir: null },
    accounts: [],
    connected: false,
    targetUrl: TARGET,
    expectedToken: TOKEN,
  });

  assert.equal(described.stage, 'not_installed');
  assert.match(described.hint, /OneKey/);
  assert.match(described.hint, /napcat\.bat/);
  assert.match(described.hint, /NAPCAT_DIR/);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test src/napcat/setup.test.ts`
Expected: FAIL —— hint 里没有 `OneKey`

- [ ] **Step 3: 改文案**

把 `describeStage` 里 `not_installed` 分支的 `hint` 替换为：

```ts
      hint:
        '没找到 NapCat（可选，不装也能手动录待办）。' +
        'Windows 一键安装：到 NapCat Releases 下载 NapCat.Shell.Windows.OneKey.zip，' +
        '解压后运行 NapCatInstaller.exe，完成后进入 NapCat.XXXX.Shell 目录（名字带版本号），双击 napcat.bat。' +
        '手动安装则解压 NapCat.Shell.zip 并双击 launcher.bat（Win10 用 launcher-win10.bat）。' +
        'Linux 用官方一键脚本，默认装到 ~/Napcat。' +
        '装在别处时请在 .env 里用 NAPCAT_DIR 指定路径，然后回来点「重新检测」。',
```

- [ ] **Step 4: 跑测试确认通过**

Run: `node --test src/napcat/setup.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

`commitSubject`: `fix(napcat): point the install hint at the official OneKey flow`

---

## Task 7: README 补三处

**Files:**
- Modify: `README.md`（「快速开始」第 4 步之前、「风险提示」章节）

- [ ] **Step 1: 快速开始加安装说明**

在 `README.md` 的「### 快速开始」第 2 步（复制配置模板）之前插入一段：

```markdown
### 先装 NapCat（可选）

不装 NapCat 也能用面板手动录待办；要让它自动读群消息才需要装。

- **Windows 一键安装（推荐）**：下载 [NapCat.Shell.Windows.OneKey.zip](https://github.com/NapNeko/NapCatQQ/releases/latest)，
  解压后运行 `NapCatInstaller.exe`（它会顺带下载 QQ），完成后进入 `NapCat.XXXX.Shell` 目录
  （**目录名带版本号**），双击 `napcat.bat`。
- **Windows 手动安装**：解压 `NapCat.Shell.zip`，双击 `launcher.bat`；Windows 10 用 `launcher-win10.bat`。
- **Linux**：用官方一键脚本，默认装到 `~/Napcat`。

装完回到面板点「重新检测」。如果装在非常规位置，在 `.env` 里填 `NAPCAT_DIR=<安装目录>`，
面板就不会再靠猜。

**拿不到二维码时**：NapCat 自己的 WebUI（默认 <http://127.0.0.1:6099/webui>，token 在
`<configDir>/webui.json`）一定带扫码入口，面板会给出这个链接。
```

- [ ] **Step 2: 风险提示补局域网暴露**

在「## 风险提示」章节里追加一段：

```markdown
**NapCat 的 WebUI 默认绑 `0.0.0.0:6099`**，本程序的面板只绑 `127.0.0.1`——两者不是一回事。
也就是说装完 NapCat 后，同一局域网内的机器可能访问到它的 WebUI。要限制就在
`webui.json` 里把 `host` 改成 `127.0.0.1`，并设一个强 `token`。
```

- [ ] **Step 3: 复核渲染**

Run: `node -e "const s=require('node:fs').readFileSync('README.md','utf8'); console.log(s.includes('NAPCAT_DIR'), s.includes('0.0.0.0:6099'))"`
Expected: `true true`

- [ ] **Step 4: 提交**

`commitSubject`: `docs: document the official NapCat install flows and WebUI risk`

---

## 全量验收

- [ ] `node --test src/napcat/setup.test.ts` → 全绿（原 20 条 + 新增约 11 条）
- [ ] `node --test src/web/api.test.ts` → 全绿
- [ ] `npm test` → 全绿（基线 285 条 + 新增）
- [ ] `npm run typecheck` → 零错误
- [ ] `git status` → 只剩 `data/`、`run*.log` 等被忽略项

## 明确不做（等真机验证）

| 项 | 为什么等 |
|---|---|
| `napcat.bat <QQ>` 快登参数 | 官方文档只背书 `launcher.bat 12345678`；乱传位置参数可能让启动直接失败 |
| `inferLoginPhase` 的正则 | 真实日志文案未知，官方只给了 WebUI 那行 |
| `qrcode.png` 的 cachePath | 取决于 NapCat 的 `cachePath` 配置，可能不在安装目录下 |
| Docker / AppImage / macOS / Termux | 没有本地启动脚本，或不在同一台机器上 |
| Linux 的启动脚本路径（`<installDir>/opt/QQ/.../napcat/napcat.sh`） | 真实脚本在不在那一层需要真机确认。已知后果：`~/Napcat` 被识别为安装目录后，面板会显示「启动 NapCat」但点了报错。见设计文档 §7 |
