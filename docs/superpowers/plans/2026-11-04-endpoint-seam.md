# 协议端接缝重构 Implementation Plan（阶段 1–2）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 1,806 行 NapCat 专属代码变成"协议端"这个概念下的一个实现：接口按能力声明，状态标签由适配器提供，面板与 API 不认识任何厂商。**行为完全不变**——这一步不新增任何功能。

**Architecture:** 新增 `src/endpoint/` 作为接缝：`types.ts` 定义 `EndpointAdapter`，`registry.ts` 负责构造、默认选择与互斥提示，`napcat/` 原样搬进来并实现该接口。`web/api.ts` 的 `NapCatSetup` 单实例换成 `EndpointRegistry`，四条 `/api/napcat/*` 换成七条 `/api/endpoints/*`，面板渲染层改成"按 capabilities + stage 渲染"。SnowLuma 适配器不在本计划内。

**Tech Stack:** Node 24+ 直接运行 TypeScript（类型擦除，无构建），`node:test` + `node:assert/strict`，运行时依赖只有 `ws`。`tsconfig.json` 开启 `erasableSyntaxOnly`（不能 `enum`/`namespace`/构造参数属性）与 `noUncheckedIndexedAccess`。

---

## 执行环境（已验证可用）

- 工作目录 `D:/project/qtaskdo`，bash 可用（Git 2.56）。改完**必须真跑**测试与类型检查。
- 基线：`npm test` → **331 pass / 0 fail**；`npm run typecheck` → exit 0。本计划每一步都必须回到这个基线。
- 单文件跑法：`node --test src/具体文件.test.ts`（不能传目录）。
- 提交：每步用宿主 todo 的 `commitSubject` 提交；**不要**用 `git add -A`（仓库根目录曾出现含凭据的导出文件，现虽已移出并加入 `.gitignore`，习惯仍应显式指定路径）。

**本计划的验收标准只有一个：331 条测试全绿、typecheck 零错误、面板行为肉眼无变化。** 任何一条测试的通过数发生变化（不只是红），停下来查因。

---

## File Structure

| 文件 | 职责 | 本次动作 |
|---|---|---|
| `src/endpoint/types.ts` | 接缝的全部类型与 `EndpointAdapter` 接口 | 新建 |
| `src/endpoint/registry.ts` | 构造适配器、默认选择、互斥提示、单适配器容错 | 新建 |
| `src/endpoint/napcat/*` | 原 `src/napcat/*`（setup/process/adapter + 各自测试） | 整目录搬迁 |
| `src/endpoint/napcat/adapter.ts` | 把 setup/process 组装成 `EndpointAdapter` | 改：状态映射 |
| `src/web/api.ts` | 七条 `/api/endpoints/*`，删四条 `/api/napcat/*` | 改 |
| `src/main.ts` | 接线：构造 registry | 改 |
| `public/app.js` | 按 capabilities + stage 渲染 | 改 |
| `src/config.ts` | `NAPCAT_HTTP_URL` → `ONEBOT_HTTP_URL`（旧名兼容） | 改 |

---

## Task 1: 搬迁 + `types.ts`（纯移动，不改行为）

**Files:**
- Create: `src/endpoint/types.ts`
- Move: `src/napcat/` → `src/endpoint/napcat/`
- Modify: `src/main.ts:12`、`src/web/api.ts:5-6`、`src/endpoint/napcat/setup.ts`（`WebuiInfo` 迁出）

- [ ] **Step 1: 搬迁目录**

```bash
cd /d/project/qtaskdo && git mv src/napcat src/endpoint/napcat
```

- [ ] **Step 2: 新建 `src/endpoint/types.ts`**

```ts
/**
 * 协议端接缝。
 *
 * 一个「协议端」= 某个能把 QQ 消息翻译成 OneBot v11 的外部程序（NapCat、SnowLuma…）。
 * 本接口只描述面板与 API 需要知道的事，**不假设各实现能力相同**：
 * 有的能写配置、能起停，有的没有登录二维码。差异全部通过 `capabilities` 声明，
 * 因此面板不需要任何 `if (厂商 === ...)`。
 */

export type EndpointId = 'napcat' | 'snowluma';

export type Severity = 'ok' | 'warn' | 'muted';

/**
 * 面板直接渲染 `label` 与 `severity`，不认识 `key`。
 * `key` 只给测试与日志用——这样加一个协议端不需要改面板。
 */
export interface StageView {
  key: string;
  label: string;
  severity: Severity;
}

/** 能力声明：面板按它决定显示哪些按钮与区块。 */
export interface Capabilities {
  /** 能替用户往厂商配置里写一条反向 WS */
  configure: boolean;
  /** 能起停该协议端进程 */
  control: boolean;
  /** 有可直接显示的登录二维码图像 */
  qrcode: boolean;
  /** 有自带 WebUI 可以打开 */
  webui: boolean;
}

/** 厂商自带 WebUI 的访问信息。 */
export interface WebuiInfo {
  /** 可直接打开的地址；host 已归一到回环地址，含 token 查询参数 */
  url: string;
  /** 厂商语义上的「禁用」时为 false，此时 url 为空串 */
  enabled: boolean;
}

export interface EndpointStatusView {
  stage: StageView;
  hint: string;
  /** 本程序期望它连的地址，面板要显示给用户 */
  targetUrl: string;
  installDir: string | null;
  configDir: string | null;
  /** 键用通用 id：NapCat 是 QQ 号，SnowLuma 是 uin */
  accounts: Array<{ id: string; configPath: string }>;
  /** 没有 webui 能力时为 null */
  webui: WebuiInfo | null;
}

export interface ProcessView {
  state: 'stopped' | 'starting' | 'running' | 'exited';
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  logTail: string[];
  /** 该协议端自己的登录阶段；没有这个概念时为 null */
  loginPhase: { key: string; label: string } | null;
  hasQrcode: boolean;
  spawnedAuxCount: number;
}

export interface ConfigureResult {
  account: string;
  configPath: string;
  changed: boolean;
  backupPath: string | null;
  error: string | null;
}

export interface EndpointAdapter {
  readonly id: EndpointId;
  /** 给人看的名字，面板直接显示 */
  readonly label: string;
  readonly capabilities: Capabilities;
  detect(): EndpointStatusView;
  /** 不指定账号时作用于全部已发现账号 */
  configure(account: string | null): ConfigureResult[];
  process(): ProcessView;
  control(action: 'start' | 'stop'): Promise<ProcessView>;
  /** 仅在 capabilities.qrcode 为 true 时有意义 */
  qrcode(): string | null;
}
```

- [ ] **Step 3: `WebuiInfo` 从 setup.ts 迁出**

`src/endpoint/napcat/setup.ts` 顶部加 import，并**删掉本地的 `WebuiInfo` 接口定义**（连带它上面的文档注释）：

```ts
import type { WebuiInfo } from '../types.ts';
```

- [ ] **Step 4: 修两处 import**

`src/main.ts`：

```ts
import { createNapCatSetup } from './endpoint/napcat/adapter.ts';
```

`src/web/api.ts`：

```ts
import type { NapCatProcessStatus } from '../endpoint/napcat/process.ts';
import type { WebuiInfo } from '../endpoint/types.ts';
```

- [ ] **Step 5: 验证是纯搬迁**

```bash
cd /d/project/qtaskdo && npm run typecheck; echo "tsc exit=$?"
cd /d/project/qtaskdo && npm test 2>&1 | tail -8
```

Expected: `tsc exit=0`；`pass 331 / fail 0`。**若通过数不是 331，停下查因**——这步不该改变任何行为。

- [ ] **Step 6: 提交**

`commitSubject`: `refactor(endpoint): move the NapCat module under src/endpoint/`

---

## Task 2: NapCat 适配器实现 `EndpointAdapter`

**Files:**
- Modify: `src/endpoint/napcat/adapter.ts`
- Test: `src/endpoint/napcat/adapter.test.ts`

设计要点：`NapCatAccount` 内部仍用 `qq` 字段（47 条测试都在用它，改名只会制造无谓改动），**在适配器边界映射成 `id`**。

- [ ] **Step 1: 写失败的测试**

在 `src/endpoint/napcat/adapter.test.ts` 末尾追加（该文件已有 `withTempDir` / `fakeInstall` / `setupFor` 三个 helper）：

```ts
test('实现 EndpointAdapter：id / label / capabilities 齐全', () => {
  withTempDir((root) => {
    fakeInstall(root, null);
    const adapter = setupFor(root);

    assert.equal(adapter.id, 'napcat');
    assert.equal(adapter.label, 'NapCat');
    // NapCat 五项能力俱全
    assert.deepEqual(adapter.capabilities, {
      configure: true,
      control: true,
      qrcode: true,
      webui: true,
    });
  });
});

test('状态映射：五个阶段都带中文标签与严重级', () => {
  withTempDir((root) => {
    fakeInstall(root, null);
    const stage = setupFor(root).detect().stage;

    assert.equal(stage.key, 'not_configured');
    assert.equal(stage.label, '待配置');
    assert.equal(stage.severity, 'warn');
  });
});

test('accounts 的键映射成通用的 id', () => {
  withTempDir((root) => {
    fakeInstall(root, null);
    const accounts = setupFor(root).detect().accounts;

    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.id, '123456');
    assert.ok(accounts[0]?.configPath.endsWith('onebot11_123456.json'));
  });
});

test('进程状态映射：loginPhase 变成带标签的对象', () => {
  withTempDir((root) => {
    fakeInstall(root, null);
    const proc = setupFor(root).process();

    assert.equal(proc.state, 'stopped');
    assert.equal(proc.loginPhase?.key, 'unknown');
    assert.equal(proc.loginPhase?.label, '未知');
    assert.deepEqual(proc.logTail, []);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /d/project/qtaskdo && node --test src/endpoint/napcat/adapter.test.ts 2>&1 | tail -20
```

Expected: FAIL —— `adapter.id` 为 `undefined`、`adapter.detect` 不存在。

- [ ] **Step 3: 改 `adapter.ts`**

文件顶部加 import：

```ts
import type {
  Capabilities,
  ConfigureResult,
  EndpointAdapter,
  EndpointStatusView,
  ProcessView,
  StageView,
} from '../types.ts';
import type { NapCatStage } from './setup.ts';
import type { LoginPhase } from './process.ts';
```

在 `createNapCatSetup` 之前加两张映射表。**这两张表是"面板不认识厂商"的全部秘密**：

```ts
/** 阶段 → 面板要显示的东西。加协议端时新增一张这样的表，面板不用改。 */
const STAGES: Record<NapCatStage, StageView> = {
  not_installed: { key: 'not_installed', label: '未检测到', severity: 'muted' },
  no_account: { key: 'no_account', label: '待登录', severity: 'warn' },
  not_configured: { key: 'not_configured', label: '待配置', severity: 'warn' },
  configured_offline: { key: 'configured_offline', label: '待连接', severity: 'warn' },
  connected: { key: 'connected', label: '已连接', severity: 'ok' },
};

const LOGIN_PHASES: Record<LoginPhase, string> = {
  unknown: '未知',
  launching: '启动中',
  waiting_qrcode: '等待扫码',
  qrcode_scanned: '已扫描',
  logged_in: '已登录',
  error: '出错',
};

const NAPCAT_CAPABILITIES: Capabilities = {
  configure: true,
  control: true,
  qrcode: true,
  webui: true,
};
```

把返回类型改成 `EndpointAdapter`（`export function createNapCatSetup(...): EndpointAdapter`），并在返回对象里加 `id` / `label` / `capabilities`，同时把两个方法改名换形：

```ts
  return {
    id: 'napcat',
    label: 'NapCat',
    capabilities: NAPCAT_CAPABILITIES,

    /** 原 status()，改名以对齐接口；返回值改成 EndpointStatusView */
    detect(): EndpointStatusView {
      const paths = currentPaths();
      const accounts = listAccounts(paths.configDir);
      const described = describeStage({
        paths,
        accounts,
        connected: options.isConnected(),
        targetUrl: options.targetUrl,
        expectedToken: options.token,
      });

      return {
        stage: STAGES[described.stage],
        hint: described.hint,
        targetUrl: options.targetUrl,
        installDir: described.installDir,
        configDir: described.configDir,
        // 内部仍叫 qq，边界上映射成通用 id
        accounts: described.accounts.map((a) => ({ id: a.qq, configPath: a.configPath })),
        webui: readWebuiInfo(paths.configDir),
      };
    },

    configure(qq: string | null): ConfigureResult[] {
      const paths = currentPaths();
      const accounts = listAccounts(paths.configDir);

      const targets = qq === null ? accounts : accounts.filter((a) => a.qq === qq);
      const results: ConfigureResult[] = [];

      for (const account of targets) {
        try {
          const written = ensureOurClient(account.configPath, {
            targetUrl: options.targetUrl,
            token: options.token,
          });
          results.push({
            account: account.qq,
            configPath: account.configPath,
            changed: written.changed,
            backupPath: written.backupPath,
            error: null,
          });
        } catch (error) {
          results.push({
            account: account.qq,
            configPath: account.configPath,
            changed: false,
            backupPath: null,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      return results;
    },

    /** 原 processStatus()，改名换形 */
    process(): ProcessView {
      const proc = ensureProcess();
      if (proc === null) {
        return {
          state: 'stopped',
          pid: null,
          startedAt: null,
          exitCode: null,
          logTail: [],
          loginPhase: { key: 'unknown', label: LOGIN_PHASES.unknown },
          hasQrcode: false,
          spawnedAuxCount: 0,
        };
      }
      const raw = proc.status();
      return {
        state: raw.state,
        pid: raw.pid,
        startedAt: raw.startedAt === null ? null : Date.parse(raw.startedAt),
        // 注意：NapCat 内部给的是 ISO8601 字符串，接缝用 epoch ms。不在这里转换
        // 会出现类型错误，并且把一个厂商的序列化约定渗到接口里。
        exitCode: raw.exitCode,
        logTail: raw.logTail,
        loginPhase: { key: raw.loginPhase, label: LOGIN_PHASES[raw.loginPhase] },
        hasQrcode: raw.hasQrcode,
        spawnedAuxCount: raw.spawnedAuxCount,
      };
    },

    async control(action: 'start' | 'stop'): Promise<ProcessView> {
      const proc = ensureProcess();
      if (proc === null) {
        throw new Error('还没找到 NapCat 安装目录，无法控制进程');
      }
      if (action === 'stop') {
        await proc.stop();
      } else {
        await proc.start();
      }
      // 复用本对象的 process()，避免两处映射逻辑分叉
      return this.process();
    },

    qrcode(): string | null {
      const paths = currentPaths();
      if (paths.installDir === null) return null;
      return readQrcodeDataUrl(paths.installDir);
    },
  };
```

注意：`control` 里照旧调用 `proc.start()/stop()`（原来的实现直接返回 `proc.start()` 的结果，这里改成「先动作、再用统一映射取状态」）。`this.process()` 在对象字面量方法里可用；若 tsconfig 的 `noImplicitThis` 报警，改成先 `const view = ...` 再 return，或把映射抽成局部函数 `toProcessView(proc)` 并在 `process()` 与 `control()` 两处调用——**后者更稳，推荐直接这么写**。

- [ ] **Step 4: 跑测试确认通过**

```bash
cd /d/project/qtaskdo && node --test src/endpoint/napcat/adapter.test.ts 2>&1 | tail -12
cd /d/project/qtaskdo && npm run typecheck; echo "tsc exit=$?"
```

Expected: 6 条 adapter 测试全绿；`tsc exit=0`。

- [ ] **Step 5: 提交**

`commitSubject`: `refactor(endpoint): make the NapCat adapter implement EndpointAdapter`

---

## Task 3: 注册表（含默认选择与互斥提示）

**Files:**
- Create: `src/endpoint/registry.ts`
- Test: `src/endpoint/registry.test.ts`

- [ ] **Step 1: 写测试（用假适配器，不碰文件系统）**

`src/endpoint/registry.test.ts`：

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEndpointRegistry } from './registry.ts';
import type { EndpointAdapter, EndpointId, EndpointStatusView, ProcessView } from './types.ts';

const TARGET = 'ws://127.0.0.1:16700';

function statusView(key: string, severity: 'ok' | 'warn' | 'muted' = 'warn'): EndpointStatusView {
  return {
    stage: { key, label: key, severity },
    hint: '',
    targetUrl: TARGET,
    installDir: null,
    configDir: null,
    accounts: [],
    webui: null,
  };
}

const stoppedProcess: ProcessView = {
  state: 'stopped',
  pid: null,
  startedAt: null,
  exitCode: null,
  logTail: [],
  loginPhase: null,
  hasQrcode: false,
  spawnedAuxCount: 0,
};

function fake(id: EndpointId, stageKey: string, overrides: Partial<EndpointAdapter> = {}): EndpointAdapter {
  return {
    id,
    label: id,
    capabilities: { configure: true, control: true, qrcode: false, webui: false },
    detect: () => statusView(stageKey),
    configure: () => [],
    process: () => stoppedProcess,
    control: () => Promise.resolve(stoppedProcess),
    qrcode: () => null,
    ...overrides,
  };
}

function registry(adapters: EndpointAdapter[], stored: string | null) {
  let active = stored;
  return createEndpointRegistry({
    adapters,
    readActive: () => active,
    writeActive: (id) => {
      active = id;
    },
  });
}

test('默认选择：没有任何已连接/已配置时，取已安装的那个', () => {
  const r = registry([fake('napcat', 'not_installed'), fake('snowluma', 'not_running')], null);
  assert.equal(r.list().activeId, 'snowluma');
});

test('默认选择：已配置优先于仅已安装', () => {
  const r = registry([fake('napcat', 'configured_offline'), fake('snowluma', 'not_running')], null);
  assert.equal(r.list().activeId, 'napcat');
});

test('默认选择：已连接优先于已配置', () => {
  const r = registry([fake('napcat', 'configured_offline'), fake('snowluma', 'connected')], null);
  assert.equal(r.list().activeId, 'snowluma');
});

test('存过的选择优先于自动推断', () => {
  const r = registry([fake('napcat', 'connected'), fake('snowluma', 'not_running')], 'snowluma');
  assert.equal(r.list().activeId, 'snowluma');
});

test('存过的 id 已消失时回退到自动推断', () => {
  const r = registry([fake('napcat', 'connected')], 'snowluma');
  assert.equal(r.list().activeId, 'napcat');
});

test('全部未安装时回退到第一个', () => {
  const r = registry([fake('napcat', 'not_installed'), fake('snowluma', 'not_installed')], null);
  assert.equal(r.list().activeId, 'napcat');
});

test('互斥提示：非 active 但已配置的协议端进 conflicts', () => {
  const r = registry([fake('napcat', 'connected'), fake('snowluma', 'configured_offline')], 'napcat');
  assert.deepEqual(r.list().conflicts, ['snowluma']);
});

test('单个适配器探测抛错不影响另一个', () => {
  const boom = fake('snowluma', 'connected', {
    detect: () => {
      throw new Error('配置读不懂');
    },
  });
  const r = registry([fake('napcat', 'connected'), boom], 'napcat');
  const list = r.list();

  assert.equal(list.endpoints.length, 2);
  const broken = list.endpoints.find((e) => e.id === 'snowluma');
  assert.equal(broken?.status.stage.severity, 'warn');
  assert.match(broken?.status.hint ?? '', /配置读不懂/);
});

test('setActive 只接受已知 id', () => {
  const r = registry([fake('napcat', 'connected')], null);
  assert.equal(r.setActive('不存在的'), false);
  assert.equal(r.setActive('napcat'), true);
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /d/project/qtaskdo && node --test src/endpoint/registry.test.ts 2>&1 | tail -10
```

Expected: FAIL —— 模块不存在。

- [ ] **Step 3: 实现 `src/endpoint/registry.ts`**

```ts
import type {
  Capabilities,
  EndpointAdapter,
  EndpointId,
  EndpointStatusView,
  ProcessView,
} from './types.ts';

/**
 * 协议端注册表。
 *
 * 职责只有三件：把适配器的异常关在各自里面、挑出「当前启用」的那个、
 * 把「多个都配好了」这个事实告诉面板。业务逻辑一概不在这里。
 */

export interface EndpointListItem {
  id: EndpointId;
  label: string;
  capabilities: Capabilities;
  status: EndpointStatusView;
  process: ProcessView;
  active: boolean;
}

export interface EndpointList {
  activeId: EndpointId;
  endpoints: EndpointListItem[];
  /** 非 active 但已配置/已连接的那些 —— 它们会同时往 OneBot 端口推事件 */
  conflicts: EndpointId[];
}

export interface EndpointRegistry {
  list(): EndpointList;
  get(id: string): EndpointListItem | null;
  /** 只接受已知 id；返回是否成功 */
  setActive(id: string): boolean;
}

export interface EndpointRegistryOptions {
  adapters: EndpointAdapter[];
  /** 读当前启用值（由 store meta 提供） */
  readActive: () => string | null;
  writeActive: (id: string) => void;
  /** 本程序期望协议端连的地址；适配器抛错时用于兜底视图 */
  targetUrl: string;
}

const STOPPED: ProcessView = {
  state: 'stopped',
  pid: null,
  startedAt: null,
  exitCode: null,
  logTail: [],
  loginPhase: null,
  hasQrcode: false,
  spawnedAuxCount: 0,
};

const isConfigured = (status: EndpointStatusView): boolean =>
  status.stage.key === 'connected' || status.stage.key === 'configured_offline';

const isInstalled = (status: EndpointStatusView): boolean =>
  // 'error' 不是一种安装状态：排除它，否则一个探测抛错的适配器会压过
  // 干净报告「未安装」的那个，抢到 active
  status.stage.key !== 'not_installed' && status.stage.key !== 'error';

/**
 * 挑「当前启用」。
 *
 * 存过的值优先（那是用户的选择）；否则按「已连接 > 已配置 > 已安装」推断，
 * 都不命中时取第一个 —— 一个都没装的时候，面板仍要显示某个协议端的安装指引。
 */
function pickActive(items: EndpointListItem[], stored: string | null): EndpointId {
  const known = items.find((item) => item.id === stored);
  if (known !== undefined) return known.id;

  const byConnected = items.find((item) => item.status.stage.key === 'connected');
  if (byConnected !== undefined) return byConnected.id;

  const byConfigured = items.find((item) => isConfigured(item.status));
  if (byConfigured !== undefined) return byConfigured.id;

  const byInstalled = items.find((item) => isInstalled(item.status));
  if (byInstalled !== undefined) return byInstalled.id;

  // adapters 为空是接线错误，但它不该让面板 500。历史上第一个优先是 NapCat。
  const first = items[0];
  if (first !== undefined) return first.id;
  return 'napcat';
}

/** 适配器抛错时，把它变成一条能被面板显示的降级项。 */
function degrade(adapter: EndpointAdapter, targetUrl: string, error: unknown): EndpointListItem {
  const message = error instanceof Error ? error.message : String(error);
  return {
    id: adapter.id,
    label: adapter.label,
    capabilities: adapter.capabilities,
    status: {
      stage: { key: 'error', label: '检测出错', severity: 'warn' },
      hint: `检测 ${adapter.label} 时出错：${message}`,
      targetUrl,
      installDir: null,
      configDir: null,
      accounts: [],
      webui: null,
    },
    process: STOPPED,
    active: false,
  };
}

export function createEndpointRegistry(options: EndpointRegistryOptions): EndpointRegistry {
  function items(): EndpointListItem[] {
    const out: EndpointListItem[] = [];
    for (const adapter of options.adapters) {
      try {
        out.push({
          id: adapter.id,
          label: adapter.label,
          capabilities: adapter.capabilities,
          status: adapter.detect(),
          process: adapter.process(),
          active: false,
        });
      } catch (error) {
        // 一个适配器坏掉不能拖垮另一个，更不能让 /api/endpoints 500
        out.push(degrade(adapter, options.targetUrl, error));
      }
    }
    return out;
  }

  function list(): EndpointList {
    const built = items();
    const activeId = pickActive(built, options.readActive());

    for (const item of built) item.active = item.id === activeId;

    return {
      activeId,
      endpoints: built,
      conflicts: built
        .filter((item) => !item.active && isConfigured(item.status))
        .map((item) => item.id),
    };
  }

  return {
    list,
    get(id: string): EndpointListItem | null {
      return list().endpoints.find((item) => item.id === id) ?? null;
    },
    setActive(id: string): boolean {
      const known = options.adapters.some((adapter) => adapter.id === id);
      if (!known) return false;
      options.writeActive(id);
      return true;
    },
  };
}
```

- [ ] **Step 4: 跑测试确认通过**

```bash
cd /d/project/qtaskdo && node --test src/endpoint/registry.test.ts 2>&1 | tail -10
cd /d/project/qtaskdo && npm run typecheck; echo "tsc exit=$?"
```

Expected: 9 条全绿；`tsc exit=0`。

- [ ] **Step 5: 提交**

`commitSubject`: `feat(endpoint): add the endpoint registry with default selection`

---

## Task 4: API 换成 `/api/endpoints/*`

**Files:**
- Modify: `src/web/api.ts`（删 `NapCatSetup`/`NapCatStatusView`，加 `endpoints`、七条路由）
- Modify: `src/main.ts`（构造 registry）
- Test: `src/web/api.test.ts`

- [ ] **Step 1: 写失败的测试**

把 `src/web/api.test.ts` 里所有 `/api/napcat` 的用例替换为下面这组（原来的 `stubSetup` 改成 `stubRegistry`）：

```ts
function stubRegistry(overrides: Partial<EndpointListItem>[] = []): EndpointRegistry {
  const base: EndpointListItem = {
    id: 'napcat',
    label: 'NapCat',
    capabilities: { configure: true, control: true, qrcode: true, webui: true },
    status: {
      stage: { key: 'not_configured', label: '待配置', severity: 'warn' },
      hint: '点下面写入配置',
      targetUrl: 'ws://127.0.0.1:16700',
      installDir: '/napcat',
      configDir: '/napcat/config',
      accounts: [{ id: '123456', configPath: '/napcat/config/onebot11_123456.json' }],
      webui: null,
    },
    process: {
      state: 'stopped',
      pid: null,
      startedAt: null,
      exitCode: null,
      logTail: [],
      loginPhase: null,
      hasQrcode: false,
      spawnedAuxCount: 0,
    },
    active: true,
  };

  const endpoints = [base, ...overrides];
  return {
    list: () => ({ activeId: 'napcat', endpoints, conflicts: [] }),
    get: (id) => endpoints.find((e) => e.id === id) ?? null,
    setActive: (id) => endpoints.some((e) => e.id === id),
  };
}

test('GET /api/endpoints 返回 activeId 与全部协议端', () => {
  const d = deps(undefined, null, stubRegistry());
  const response = call(req('GET', '/api/endpoints'), d);

  assert.equal(response.status, 200);
  const body = response.json as { activeId: string; endpoints: Array<{ id: string }> };
  assert.equal(body.activeId, 'napcat');
  assert.deepEqual(body.endpoints.map((e) => e.id), ['napcat']);
  d.store.close();
});

test('GET /api/endpoints/:id 未知 id 返回 404', () => {
  const d = deps(undefined, null, stubRegistry());
  assert.equal(call(req('GET', '/api/endpoints/snowluma'), d).status, 404);
  d.store.close();
});

test('PUT /api/endpoints/active 校验 id', () => {
  const d = deps(undefined, null, stubRegistry());
  const bad = call(req('PUT', '/api/endpoints/active', { body: { id: '不存在' } }), d);
  assert.equal(bad.status, 400);

  const ok = call(req('PUT', '/api/endpoints/active', { body: { id: 'napcat' } }), d);
  assert.equal(ok.status, 200);
  d.store.close();
});

test('能力门禁：没有 qrcode 能力时 404，没有 control 能力时 405', () => {
  const noCaps = stubRegistry([
    {
      id: 'snowluma',
      label: 'SnowLuma',
      capabilities: { configure: true, control: false, qrcode: false, webui: true },
      active: false,
    },
  ]);
  const d = deps(undefined, null, noCaps);

  assert.equal(call(req('GET', '/api/endpoints/snowluma/qrcode'), d).status, 404);
  assert.equal(
    call(req('POST', '/api/endpoints/snowluma/process', { body: { action: 'start' } }), d).status,
    405,
  );
  d.store.close();
});
```

同时更新 `deps(...)` 的第三参数类型为 `EndpointRegistry`，并在测试文件顶部补 import：

```ts
import type { EndpointRegistry, EndpointListItem } from '../endpoint/registry.ts';
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /d/project/qtaskdo && node --test src/web/api.test.ts 2>&1 | tail -15
```

Expected: FAIL —— `/api/endpoints` 未路由。

- [ ] **Step 3: 改 `src/web/api.ts`**

删除 `NapCatSetup` 与 `NapCatStatusView` 两个接口（类型搬到 `endpoint/types.ts` 了），`ApiDeps` 换成：

```ts
export interface ApiDeps {
  store: Store;
  timeZone: string;
  status: () => RuntimeStatus;
  /** OneBot HTTP API（拉群列表用），与厂商无关；null 表示未配置 */
  onebot: OneBotApi | null;
  /** 协议端注册表：检测、写配置、起停 */
  endpoints: EndpointRegistry;
}
```

路由段（替换原来的 `/api/napcat*` 四条）：

```ts
    // /api/endpoints：多协议端的检测、写配置、起停。
    // 能力差异全部由 adapter 的 capabilities 声明，这里不做厂商判断。
    if (resource === 'endpoints') {
      if (idPart === undefined) {
        if (method === 'GET') return json(200, deps.endpoints.list());
        return json(405, { error: 'method_not_allowed' });
      }

      if (idPart === 'active') {
        if (method !== 'PUT') return json(405, { error: 'method_not_allowed' });
        const id = asString((body as { id?: unknown } | undefined)?.id);
        if (id === null || !deps.endpoints.setActive(id)) {
          return json(400, { error: 'unknown_endpoint' });
        }
        return json(200, { activeId: id });
      }

      const item = deps.endpoints.get(idPart);
      if (item === null) return json(404, { error: 'unknown_endpoint' });
      const adapter = deps.endpoints.adapter(idPart);

      // 单资源
      if (subPart === undefined) {
        if (method === 'GET') return json(200, item);
        return json(405, { error: 'method_not_allowed' });
      }

      if (subPart === 'configure') {
        if (method !== 'POST') return json(405, { error: 'method_not_allowed' });
        if (!item.capabilities.configure) return json(405, { error: 'capability_not_supported' });
        const account = asString((body as { account?: unknown } | undefined)?.account);
        return json(200, adapter.configure(account));
      }

      if (subPart === 'process') {
        if (method === 'GET') return json(200, item.process);
        if (method !== 'POST') return json(405, { error: 'method_not_allowed' });
        if (!item.capabilities.control) return json(405, { error: 'capability_not_supported' });
        const action = (body as { action?: unknown } | undefined)?.action;
        if (action !== 'start' && action !== 'stop') return json(400, { error: 'bad_action' });
        return deps.endpoints
          .control(idPart, action)
          .then((view) => json(200, view))
          .catch((error: unknown) => json(500, { error: 'control_failed', message: String(error) }));
      }

      if (subPart === 'qrcode') {
        if (method !== 'GET') return json(405, { error: 'method_not_allowed' });
        if (!item.capabilities.qrcode) return json(404, { error: 'capability_not_supported' });
        const data = adapter.qrcode();
        if (data === null) return json(404, { error: 'no_qrcode' });
        return json(200, { qrcode: data });
      }

      return json(404, { error: 'not_found' });
    }
```

为此 `EndpointRegistry` 需要补两个成员（在 Task 3 的接口里加）：

```ts
  /** 取适配器本身（configure / control / qrcode 需要穿透调用） */
  adapter(id: string): EndpointAdapter;
  /** 起停；未实现 control 的适配器已在路由层被能力门禁挡住 */
  control(id: string, action: 'start' | 'stop'): Promise<ProcessView>;
```

实现只需在 `createEndpointRegistry` 的返回里包一层查表 + 委托。

路由解析需要第三段路径。现有代码里变量叫 `segments`（不是 `parts`）：`resource = segments[1]`、`idPart = segments[2]`，所以新增 `const subPart = segments[3];`。注意路由顺序：先判 `endpoints`，再判 `active`。

- [ ] **Step 4: `src/main.ts` 接线**

```ts
  const endpointRegistry = createEndpointRegistry({
    adapters: [
      createNapCatSetup({
        targetUrl: onebotUrl,
        token: config.onebotToken,
        userProvidedDir: config.napcatDir,
        isConnected: () => statusTracker.isConnected(),
      }),
    ],
    readActive: () => store.getMeta('active_endpoint'),
    writeActive: (id) => store.setMeta('active_endpoint', id),
    targetUrl: onebotUrl,
  });
```

`api` 里把 `napcatSetup` 换成 `endpoints: endpointRegistry`，`napcat` 改名 `onebot`。

- [ ] **Step 5: 验证**

```bash
cd /d/project/qtaskdo && npm run typecheck; echo "tsc exit=$?"
cd /d/project/qtaskdo && node --test src/web/api.test.ts 2>&1 | tail -8
cd /d/project/qtaskdo && npm test 2>&1 | tail -8
```

Expected: `tsc exit=0`；api 测试全绿；全量 `pass 33x / fail 0`（数量以 Task 4 新增用例为准，允许增加，**不允许减少**）。

- [ ] **Step 6: 提交**

`commitSubject`: `feat(api): replace the NapCat routes with capability-gated /api/endpoints`

---

## Task 5: 面板改成按能力渲染

> **顺序约束（评审 f1）**：Task 4 删掉 `/api/napcat*` 四条路由时，面板还在调用它们
> （`public/app.js` 里 `loadNapCat` / `renderNapCatProcess` / `controlNapCat` 全走旧路径），
> 中间态会白屏。所以 **Task 4 与 Task 5 必须放进同一个提交**；若拆开提交，Task 4 要保留
> 旧路由转发（而不是删掉），Task 5 再删。不要留下一个「测试全绿但面板空白」的提交。

**Files:**
- Modify: `public/app.js`
- Modify: `public/index.html`
- Modify: `public/styles.css`

- [ ] **Step 1: 结构**

`index.html` 的接入区块需要新增/复用这些 id（JS 全部会用到）：

| id | 用途 |
|---|---|
| `endpointTabs` | 协议端切换器容器，多于一个时才显示 |
| `endpointLabel` | 当前协议端名字 |
| `endpointStage` | 状态胶囊（文案与 class 都来自后端） |
| `endpointHint` | 下一步提示 |
| `endpointTarget` | 反向 WS 地址 |
| `endpointConfigure` / `endpointStart` / `endpointStop` | 三个能力按钮 |
| `endpointQrcode` | 二维码区块容器 |
| `endpointWebui` | 自带 WebUI 链接 |
| `endpointConflict` | 多协议端冲突警告 |

原来的 `napcatStage` / `napcatConfigure` / `napcatStart` / `napcatStop` / `napcatTarget` / `napcatQrcode` / `napcatWebuiLink` 全部改名成上表，**不要把旧的留着当别名**。

- [ ] **Step 2: 渲染**

`app.js` 里删除 `NAPCAT_STAGE_LABELS` / `NAPCAT_STAGE_CLASS`（这两个常量是"面板认识厂商"的根源），改成：

```js
// 面板不认识任何厂商：标签与严重级都由 /api/endpoints 给出
let endpointState = null;

async function loadEndpoints() {
  try {
    const view = await api('/api/endpoints');
    endpointState = view;
    renderEndpoints(view);
  } catch (error) {
    setStatus(error.message, true);
  }
}

function activeEndpoint() {
  return endpointState === null
    ? null
    : endpointState.endpoints.find((e) => e.id === endpointState.activeId) ?? null;
}

function renderEndpoints(view) {
  // 切换器：多于一个协议端时才显示，避免单协议端用户的界面噪音
  els.endpointTabs.hidden = view.endpoints.length < 2;
  els.endpointTabs.replaceChildren(
    ...view.endpoints.map((e) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = e.label;
      button.className = e.active ? 'endpoint-tab active' : 'endpoint-tab';
      button.addEventListener('click', () => void setActiveEndpoint(e.id));
      return button;
    }),
  );

  const item = activeEndpoint();
  if (item === null) return;

  els.endpointLabel.textContent = item.label;
  els.endpointStage.textContent = item.status.stage.label;
  els.endpointStage.className = `stage-chip ${item.status.stage.severity}`;
  els.endpointHint.textContent = item.status.hint;
  els.endpointTarget.textContent = item.status.targetUrl;

  // 按钮显隐只来自能力声明
  els.endpointConfigure.hidden = !item.capabilities.configure || item.status.stage.key === 'connected';
  els.endpointStart.hidden = !item.capabilities.control || item.process.state !== 'stopped';
  els.endpointStop.hidden = !item.capabilities.control || item.process.state === 'stopped';
  els.endpointQrcode.hidden = !item.capabilities.qrcode;

  // 冲突提示：多个协议端都配好了会同时推事件
  els.endpointConflict.hidden = view.conflicts.length === 0;
  els.endpointConflict.textContent =
    view.conflicts.length === 0 ? '' : `另一个协议端（${view.conflicts.join(', ')}）也配好了，同时连接会产生重复待办。`;

  // 有 webui 能力就给链接（沿用已有的 napcatWebuiUrl 逻辑思想）
  const url = item.status.webui !== null && item.status.webui.enabled ? item.status.webui.url : null;
  els.endpointWebui.hidden = url === null || !item.capabilities.webui;
  if (url !== null) els.endpointWebui.href = url;

  renderEndpointProcess(item.process, item.capabilities);
}
```

切换处理（与上面共用一套渲染）：

```js
async function setActiveEndpoint(id) {
  try {
    await api('/api/endpoints/active', { method: 'PUT', body: JSON.stringify({ id }) });
    await loadEndpoints();
  } catch (error) {
    setStatus(error.message, true);
  }
}
```

保留 `renderEndpointProcess`（原 `renderNapCatProcess` 改名），逻辑不变但**登录阶段文案改用后端给的 label**：`status.loginPhase === null ? '' : status.loginPhase.label`。

- [ ] **Step 3: DOM 校验（真浏览器）**

用 Playwright 起真实进程打开面板，断言：

1. 单协议端时切换器 `hidden`；
2. `stage` 文案等于后端给的 `label`（不是面板里的硬编码字符串）；
3. 把 `capabilities.qrcode` 换成 false（拦截 `/api/endpoints`）后二维码区块 `hidden`；
4. 控制器台无 error。

脚本写在仓库外（`/tmp/...`），跑完删掉；报告里贴原始输出。

- [ ] **Step 4: 提交**

`commitSubject`: `feat(ui): render the endpoint panel from capabilities instead of vendor names`

---

## Task 6: 配置项正名 + 文档

**Files:**
- Modify: `src/config.ts`
- Modify: `.env.example`
- Modify: `README.md`

- [ ] **Step 1: 写失败的测试**

在 `src/config.test.ts` 追加：

```ts
test('ONEBOT_HTTP_URL 生效，且旧名 NAPCAT_HTTP_URL 仍被接受', () => {
  const base = {
    ONEBOT_ACCESS_TOKEN: 't',
    WATCHED_GROUP_IDS: '123456',
  };

  const fresh = loadConfig({ ...base, ONEBOT_HTTP_URL: 'http://127.0.0.1:3000' });
  assert.equal(fresh.config?.onebotHttpUrl, 'http://127.0.0.1:3000');

  const legacy = loadConfig({ ...base, NAPCAT_HTTP_URL: 'http://127.0.0.1:3000' });
  assert.equal(legacy.config?.onebotHttpUrl, 'http://127.0.0.1:3000');
});
```

- [ ] **Step 2: 跑测试确认失败**

```bash
cd /d/project/qtaskdo && node --test src/config.test.ts 2>&1 | tail -10
```

Expected: FAIL —— `onebotHttpUrl` 不存在。

- [ ] **Step 3: 改 `src/config.ts`**

把 `napcatHttpUrl` 字段改名为 `onebotHttpUrl`，读取时两个名字都认：

```ts
  // 旧名保留一个版本，便于已部署的 .env 平滑过渡
  const onebotHttpUrl =
    trimmed(env.ONEBOT_HTTP_URL) ?? trimmed(env.NAPCAT_HTTP_URL);
```

并在读到旧名时于启动日志里提示一句（`config.ts` 不负责打印，返回结构也保持不变——`{ config, errors }` 里没有 warnings 通道，不为此新增机制）：`config.ts` 只加一行注释，`main.ts` 在打印启动信息时判断 `process.env.NAPCAT_HTTP_URL` 仍在且 `ONEBOT_HTTP_URL` 未设，就 `logger.info` 一句“`NAPCAT_HTTP_URL` 已更名为 `ONEBOT_HTTP_URL`，旧名将在下个大版本移除”。

- [ ] **Step 4: 验证**

```bash
cd /d/project/qtaskdo && npm run typecheck; echo "tsc exit=$?"
cd /d/project/qtaskdo && npm test 2>&1 | tail -6
```

- [ ] **Step 5: 更新 `.env.example` 与 README**

`.env.example`：`NAPCAT_HTTP_URL` → `ONEBOT_HTTP_URL`，加一行说明旧名仍可用。

README：把「NapCat」相关措辞从"唯一读取端"改为"当前支持的协议端之一"，并在「已知限制」里保留一句"SnowLuma 适配在下一阶段"。

- [ ] **Step 6: 提交**

`commitSubject`: `refactor(config): rename NAPCAT_HTTP_URL to ONEBOT_HTTP_URL with fallback`

---

## 全量验收

- [ ] `npm test` → 全绿，且通过数 **只增不减**（基线 331）
- [ ] `npm run typecheck` → exit 0
- [ ] `node --test tests/pipe.e2e.test.ts` → 24 pass / 0 fail
- [ ] Playwright 面板检查通过（Task 5 Step 3）
- [ ] `git status` → 干净
- [ ] 全仓库搜索 `/api/napcat` 与 `NAPCAT_STAGE_LABELS` → 无残留

## 明确不做（留给下一份计划）

| 项 | 原因 |
|---|---|
| SnowLuma 适配器 | 依赖本计划落地后的最终文件布局 |
| `src/endpoint/spawn.ts` 抽取 | 第二个消费者出现时才抽，避免为想象出来的复用拆文件 |
| 同时启用两个协议端 | 设计 §4.3：会推两份事件流 |
| 枚举 QQ 进程 | 跨平台成本高、易误判 |
