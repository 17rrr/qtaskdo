# qtaskdo 里程碑 1：走通管道（NapCat → 控制台）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 NapCat 的消息真正流进本程序 —— 关注群的文本消息在终端打出来，忽略的群/非文本/自己的消息被明确过滤。

**Architecture:** 一个 Node 进程。`config` 读环境变量并校验；`onebot/server` 作为 WebSocket 服务端接收 NapCat 的反向 WS（校验 AccessToken）；`onebot/normalize` 把 OneBot 事件转成内部消息并执行入口过滤；`main.ts` 把三者接起来，把通过过滤的消息打到 stdout。没有任何数据库、AI 调用和 QQ 推送 —— 这一层的唯一职责是证明管道通。

**Tech Stack:** Node 26 + TypeScript（类型擦除直接运行，无构建步骤）、`ws`（唯一的运行时依赖）、`node --test`（内置测试）、`tsc --noEmit`（仅类型检查）。

**为什么先做这一层：** NapCat 能否稳定推送关注群里**非 @ 号主**的普通消息，是第三方行为，只有真实连一次才知道。这个假设若为假，后面所有设计都要重来 —— 而本里程碑的成本约 400 行。

---

## 文件结构

| 文件 | 职责 |
| --- | --- |
| `package.json` | 声明 ESM（`"type": "module"`）、脚本、依赖 |
| `tsconfig.json` | 严格模式 + `erasableSyntaxOnly`（禁止 enum 等需代码生成的语法，因为我们不做编译） |
| `.env.example` | 配置项清单模板（真实 `.env` 已被 gitignore） |
| `src/config.ts` | 从 env 读配置并校验；纯函数，错误以数组返回而非抛异常 |
| `src/config.test.ts` | 配置校验的单元测试 |
| `src/onebot/types.ts` | OneBot v11 事件的类型声明（只声明用到的字段） |
| `src/onebot/normalize.ts` | 事件 → 内部消息 + 入口过滤；纯函数 |
| `src/onebot/normalize.test.ts` | 过滤规则的单元测试 |
| `src/onebot/server.ts` | WS 服务端：监听、校验 token、解析 JSON、上报状态 |
| `src/onebot/server.test.ts` | 服务端单元测试（假客户端连接） |
| `src/logger.ts` | 极简输出，统一格式，可注入以便测试 |
| `src/main.ts` | 组装与启动、优雅退出 |
| `tests/pipe.e2e.test.ts` | **接缝一**：起真实进程 + 假 NapCat 客户端，断言 stdout 出现消息行 |
| `README.md` | 如何配置与运行 |

**边界原则**：`config`、`normalize` 不依赖任何 IO 与第三方库，因此可纯函数测试；`server` 只依赖 `ws`；`main` 是唯一做组装的地方。后续里程碑（存储、AI、推送、面板）只往 `main` 上加接线，不改这四个模块。

---

### Task 1: 工程脚手架

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `.env.example`
- Modify: `.gitignore`（已有内容足够，仅确认 `node_modules/`、`.env`、`dist/` 在列）

- [ ] **Step 1: 创建 package.json**

`"type": "module"` 是必须的：缺少它时 `node --test` 加载 `.ts` 会报 `Cannot use import statement outside a module`（已实测确认）。

```json
{
  "name": "qtaskdo",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "description": "QQ 群消息 → AI 待办 → 官方 Bot 提醒",
  "engines": {
    "node": ">=24.0.0"
  },
  "scripts": {
    "start": "node --env-file-if-exists=.env src/main.ts",
    "test": "node --test",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "ws": "^8.18.0"
  },
  "devDependencies": {
    "@types/node": "^24.0.0",
    "@types/ws": "^8.5.12",
    "typescript": "^5.6.0"
  }
}
```

`--env-file-if-exists=.env` 说明：`node src/main.ts` 默认**不读** `.env` 文件，只读进程环境变量。加上这个内置标志后，有 `.env` 就用、没有就静默跳过（已实测：文件不存在时打印 `Continuing without it.` 并正常启动）。这样 `npm start` 与直接 `node src/main.ts` 行为一致，用户按 README 复制 `.env` 后就能跑。

- [ ] **Step 2: 创建 tsconfig.json**

`erasableSyntaxOnly` 是这个项目的关键开关：因为我们靠 Node 的类型擦除直接跑 `.ts`，任何需要"生成代码"的语法（`enum`、构造函数参数属性、`namespace`）都会在运行时报 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。已实测确认该错误。

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023"],
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "noEmit": true,
    "erasableSyntaxOnly": true,
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts", "tests/**/*.ts"]
}
```

- [ ] **Step 3: 创建 .env.example**

```dotenv
# ── NapCat 反向 WebSocket ────────────────────────────────
# 本服务监听的端口。NapCat 里把它配成 WebSocket 客户端的目标端口。
ONEBOT_WS_PORT=16700
# 与 NapCat 的 WebSocket 客户端配置里填的 token 保持一致。
# 这是唯一必填项，缺失则拒绝启动。
ONEBOT_ACCESS_TOKEN=change-me

# ── 监听范围 ────────────────────────────────────────────
# 关注群的群号，逗号分隔。必须是纯数字。至少填一个。
WATCHED_GROUP_IDS=123456789

# ── 面板 ────────────────────────────────────────────────
# 里程碑 1 尚未使用，预留。
HTTP_PORT=8787
```

- [ ] **Step 4: 安装依赖并确认工具链可用**

```bash
npm install
npx tsc --version
node --version
```

预期：`tsc` 输出 5.x 版本号，`node` 输出 `v24` 或更高。

- [ ] **Step 5: 提交**

```bash
git add package.json package-lock.json tsconfig.json .env.example
git commit -m "chore: scaffold Node + TypeScript project"
```

---

### Task 2: 配置加载与校验

**Files:**
- Create: `src/config.ts`
- Test: `src/config.test.ts`

- [ ] **Step 1: 写失败的测试**

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from './config.ts';

const VALID_ENV = {
  ONEBOT_ACCESS_TOKEN: 'secret-token',
  WATCHED_GROUP_IDS: '111,222',
};

test('合法配置返回 config 且无错误', () => {
  const { config, errors } = loadConfig(VALID_ENV);
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.equal(config.onebotToken, 'secret-token');
  assert.deepEqual([...config.watchedGroupIds], ['111', '222']);
});

test('端口未配置时使用默认值', () => {
  const { config } = loadConfig(VALID_ENV);
  assert.ok(config);
  assert.equal(config.onebotPort, 16700);
  assert.equal(config.httpPort, 8787);
});

test('缺少 token 时报错且不返回 config', () => {
  const { config, errors } = loadConfig({ WATCHED_GROUP_IDS: '111' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('ONEBOT_ACCESS_TOKEN')));
});

test('token 为空白视为缺失', () => {
  const { config, errors } = loadConfig({ ONEBOT_ACCESS_TOKEN: '   ', WATCHED_GROUP_IDS: '111' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('ONEBOT_ACCESS_TOKEN')));
});

test('缺少群号时报错', () => {
  const { config, errors } = loadConfig({ ONEBOT_ACCESS_TOKEN: 't' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('WATCHED_GROUP_IDS')));
});

test('群号不是纯数字时报错', () => {
  const { config, errors } = loadConfig({ ONEBOT_ACCESS_TOKEN: 't', WATCHED_GROUP_IDS: '111,abc' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('abc')));
});

test('端口非法时报错', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, ONEBOT_WS_PORT: 'abc' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('ONEBOT_WS_PORT')));
});

test('端口超出范围时报错', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, ONEBOT_WS_PORT: '70000' });
  assert.equal(config, null);
  assert.ok(errors.some((e) => e.includes('ONEBOT_WS_PORT')));
});

test('端口可以显式设为 0（由系统分配，测试用）', () => {
  const { config, errors } = loadConfig({ ...VALID_ENV, ONEBOT_WS_PORT: '0' });
  assert.deepEqual(errors, []);
  assert.ok(config);
  assert.equal(config.onebotPort, 0);
});

test('群号列表容忍空格与空项', () => {
  const { config } = loadConfig({ ONEBOT_ACCESS_TOKEN: 't', WATCHED_GROUP_IDS: ' 111 , , 222 ' });
  assert.ok(config);
  assert.deepEqual([...config.watchedGroupIds], ['111', '222']);
});
```

- [ ] **Step 2: 运行测试确认失败**

```bash
node --test src/config.test.ts
```

预期：FAIL，报错类似 `Cannot find module './config.ts'`。

- [ ] **Step 3: 写实现**

注意：不能用 `enum`（`erasableSyntaxOnly` 禁止）。配置错误以数组返回而不是抛异常 —— 因为启动时要一次性把所有缺失项报给用户，而不是修一个重启一次。

```typescript
export interface Config {
  /** NapCat 反向 WS 连接的监听端口 */
  onebotPort: number;
  /** 与 NapCat 侧一致的 AccessToken */
  onebotToken: string;
  /** 关注群号白名单 */
  watchedGroupIds: Set<string>;
  /** 面板端口（里程碑 1 未使用） */
  httpPort: number;
}

export interface LoadResult {
  config: Config | null;
  errors: string[];
}

const DEFAULT_ONEBOT_PORT = 16700;
const DEFAULT_HTTP_PORT = 8787;

export function loadConfig(env: Record<string, string | undefined>): LoadResult {
  const errors: string[] = [];

  const required = (key: string): string => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') {
      errors.push(`缺少必填配置 ${key}`);
      return '';
    }
    return raw.trim();
  };

  const port = (key: string, fallback: number): number => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') return fallback;
    const n = Number(raw);
    // 0 表示由操作系统分配端口（测试用），其余必须在合法端口范围内。
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
      errors.push(`配置 ${key} 必须是 0-65535 之间的整数，当前为 "${raw}"`);
      return fallback;
    }
    return n;
  };

  const onebotToken = required('ONEBOT_ACCESS_TOKEN');
  const onebotPort = port('ONEBOT_WS_PORT', DEFAULT_ONEBOT_PORT);
  const httpPort = port('HTTP_PORT', DEFAULT_HTTP_PORT);

  const watchedGroupIds = new Set(
    (env.WATCHED_GROUP_IDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  );

  if (watchedGroupIds.size === 0) {
    errors.push('配置 WATCHED_GROUP_IDS 至少需要一个群号');
  }

  for (const id of watchedGroupIds) {
    if (!/^\d+$/.test(id)) {
      errors.push(`配置 WATCHED_GROUP_IDS 中的 "${id}" 不是合法群号（应为纯数字）`);
    }
  }

  if (errors.length > 0) return { config: null, errors };

  return {
    config: { onebotPort, onebotToken, watchedGroupIds, httpPort },
    errors,
  };
}
```

- [ ] **Step 4: 运行测试确认通过**

```bash
node --test src/config.test.ts
```

预期：`pass 10`，`fail 0`。

- [ ] **Step 5: 提交**

```bash
git add src/config.ts src/config.test.ts
git commit -m "feat: add config loading with validation"
```

---

### Task 3: OneBot 事件类型

**Files:**
- Create: `src/onebot/types.ts`

这个文件没有测试 —— 纯类型声明，运行时零代码，测不了也不该测。类型正确性由 `tsc --noEmit` 与下游使用来保证。

- [ ] **Step 1: 写类型声明**

只声明我们真正读的字段。OneBot v11 的事件字段很多，全量建模是浪费。

```typescript
/**
 * OneBot v11 事件类型（仅本程序需要的字段）。
 * 参考：https://github.com/botuniverse/onebot-11/blob/master/event/README.md
 */

export interface OneBotSender {
  user_id?: number | string;
  nickname?: string;
  /** 群名片，可能为空 */
  card?: string;
}

export interface OneBotMessageSegment {
  type: string;
  data?: Record<string, unknown>;
}

/** 收到的原始事件。字段一律可选，因为来源不可信，一律在 normalize 里校验。 */
export interface OneBotRawEvent {
  post_type?: string;
  message_type?: string;
  self_id?: number | string;
  group_id?: number | string;
  user_id?: number | string;
  message_id?: number | string;
  time?: number;
  raw_message?: string;
  message?: OneBotMessageSegment[] | string;
  sender?: OneBotSender;
  [key: string]: unknown;
}

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';
```

- [ ] **Step 2: 类型检查**

```bash
npx tsc --noEmit
```

预期：无输出（成功）。

- [ ] **Step 3: 提交**

```bash
git add src/onebot/types.ts
git commit -m "feat: add OneBot v11 event types"
```

---

### Task 4: 消息规整与入口过滤

**Files:**
- Create: `src/onebot/normalize.ts`
- Test: `src/onebot/normalize.test.ts`

这是整个里程碑里逻辑密度最高的一块，也是最值得单测的一块 —— 它的错误在端到端测试里只会表现为「什么都没打印」，无法定位。

- [ ] **Step 1: 写失败的测试**

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGroupMessage } from './normalize.ts';

const WATCHED = new Set(['111', '222']);

function groupEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 999,
    group_id: 111,
    message_id: 1001,
    time: 1761500000,
    message: [{ type: 'text', data: { text: '明天下午三点前把报告交到群里' } }],
    sender: { user_id: 555, nickname: '张三', card: '' },
    ...overrides,
  };
}

test('关注群的文本消息被接受', () => {
  const result = normalizeGroupMessage(groupEvent(), WATCHED);
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.message.groupId, '111');
  assert.equal(result.message.senderId, '555');
  assert.equal(result.message.senderName, '张三');
  assert.equal(result.message.text, '明天下午三点前把报告交到群里');
  assert.equal(result.message.messageId, '1001');
});

test('非关注群被过滤', () => {
  const result = normalizeGroupMessage(groupEvent({ group_id: 777 }), WATCHED);
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'group_not_watched');
});

test('非 message 事件（如心跳）被过滤', () => {
  const result = normalizeGroupMessage(groupEvent({ post_type: 'meta_event' }), WATCHED);
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'not_message');
});

test('私聊消息被过滤', () => {
  const result = normalizeGroupMessage(groupEvent({ message_type: 'private' }), WATCHED);
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'not_group');
});

test('纯图片消息被过滤', () => {
  const result = normalizeGroupMessage(
    groupEvent({ message: [{ type: 'image', data: { file: 'a.jpg' } }] }),
    WATCHED,
  );
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'no_text');
});

test('空白文本被过滤', () => {
  const result = normalizeGroupMessage(
    groupEvent({ message: [{ type: 'text', data: { text: '   ' } }] }),
    WATCHED,
  );
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'no_text');
});

test('自己发的消息被过滤', () => {
  const result = normalizeGroupMessage(
    groupEvent({ sender: { user_id: 999, nickname: '我' } }),
    WATCHED,
  );
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'self_message');
});

test('文本与图片混合时只取文本', () => {
  const result = normalizeGroupMessage(
    groupEvent({
      message: [
        { type: 'text', data: { text: '看这个 ' } },
        { type: 'image', data: { file: 'a.jpg' } },
        { type: 'text', data: { text: '记得回复' } },
      ],
    }),
    WATCHED,
  );
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.equal(result.message.text, '看这个 记得回复');
});

test('有群名片时优先用群名片', () => {
  const result = normalizeGroupMessage(
    groupEvent({ sender: { user_id: 555, nickname: '张三', card: '实验室-张三' } }),
    WATCHED,
  );
  assert.ok(result.ok);
  assert.equal(result.message.senderName, '实验室-张三');
});

test('没有群名片时退回昵称', () => {
  const result = normalizeGroupMessage(
    groupEvent({ sender: { user_id: 555, nickname: '张三', card: '' } }),
    WATCHED,
  );
  assert.ok(result.ok);
  assert.equal(result.message.senderName, '张三');
});

test('两者都没有时退回 QQ 号', () => {
  const result = normalizeGroupMessage(groupEvent({ sender: { user_id: 555 } }), WATCHED);
  assert.ok(result.ok);
  assert.equal(result.message.senderName, '555');
});

test('发送时间换算为 ISO8601', () => {
  const result = normalizeGroupMessage(groupEvent({ time: 1761500000 }), WATCHED);
  assert.ok(result.ok);
  assert.equal(result.message.sentAt, new Date(1761500000 * 1000).toISOString());
});

test('字符串形式的 message 字段也能取到文本', () => {
  const result = normalizeGroupMessage(
    groupEvent({ message: '纯字符串消息', sender: { user_id: 555, nickname: '张三' } }),
    WATCHED,
  );
  assert.ok(result.ok);
  assert.equal(result.message.text, '纯字符串消息');
});

test('缺少 sender 时被过滤', () => {
  const result = normalizeGroupMessage(
    groupEvent({ sender: undefined, user_id: undefined }),
    WATCHED,
  );
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.reason, 'no_sender');
});
```

- [ ] **Step 2: 运行测试确认失败**

```bash
node --test src/onebot/normalize.test.ts
```

预期：FAIL，报错 `Cannot find module './normalize.ts'`。

- [ ] **Step 3: 写实现**

用可辨识联合（`ok: true | false`）而不是抛异常或返回 `null` —— 因为过滤原因要能上报到面板（里程碑 7 会用），而 `null` 丢掉了原因。

```typescript
import type { OneBotRawEvent } from './types.ts';

export interface IncomingMessage {
  groupId: string;
  /** 里程碑 1 无从得知群名，留空；里程碑 2 由 NapCat API 与本地库补全 */
  groupName: string;
  senderId: string;
  senderName: string;
  messageId: string;
  text: string;
  /** ISO8601，由事件里的秒级时间戳换算 */
  sentAt: string;
}

export type NormalizeResult =
  | { ok: true; message: IncomingMessage }
  | { ok: false; reason: string };

/**
 * 把一条原始 OneBot 事件转成内部消息，并执行入口过滤。
 * 任一过滤规则不满足即返回 ok: false 与机器可读的 reason。
 */
export function normalizeGroupMessage(
  event: OneBotRawEvent,
  watchedGroupIds: Set<string>,
): NormalizeResult {
  if (event.post_type !== 'message') {
    return { ok: false, reason: 'not_message' };
  }
  if (event.message_type !== 'group') {
    return { ok: false, reason: 'not_group' };
  }

  const groupId = String(event.group_id ?? '');
  if (groupId === '' || !watchedGroupIds.has(groupId)) {
    return { ok: false, reason: 'group_not_watched' };
  }

  const text = extractText(event);
  if (text === '') {
    return { ok: false, reason: 'no_text' };
  }

  const senderId = String(event.sender?.user_id ?? event.user_id ?? '');
  if (senderId === '') {
    return { ok: false, reason: 'no_sender' };
  }
  if (senderId === String(event.self_id ?? '')) {
    return { ok: false, reason: 'self_message' };
  }

  const card = event.sender?.card?.trim();
  const nickname = event.sender?.nickname?.trim();

  return {
    ok: true,
    message: {
      groupId,
      groupName: '',
      senderId,
      senderName: card !== undefined && card !== '' ? card : nickname !== undefined && nickname !== '' ? nickname : senderId,
      messageId: String(event.message_id ?? ''),
      text,
      sentAt: new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    },
  };
}

/** 提取消息中的纯文本。图片、表情、文件等非文本段一律忽略。 */
function extractText(event: OneBotRawEvent): string {
  if (typeof event.message === 'string') {
    return event.message.trim();
  }
  if (Array.isArray(event.message)) {
    return event.message
      .filter((seg) => seg.type === 'text')
      .map((seg) => (typeof seg.data?.text === 'string' ? seg.data.text : ''))
      .join('')
      .trim();
  }
  return (event.raw_message ?? '').trim();
}
```

- [ ] **Step 4: 运行测试确认通过**

```bash
node --test src/onebot/normalize.test.ts
```

预期：`pass 14`，`fail 0`。

- [ ] **Step 5: 提交**

```bash
git add src/onebot/normalize.ts src/onebot/normalize.test.ts
git commit -m "feat: add message normalization with entry filters"
```

---

### Task 5: WebSocket 服务端

**Files:**
- Create: `src/onebot/server.ts`
- Test: `src/onebot/server.test.ts`

- [ ] **Step 1: 写失败的测试**

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { createOneBotServer } from './server.ts';
import type { ConnectionStatus } from './types.ts';

const TOKEN = 'test-token';

async function startServer(
  onEvent: (event: unknown) => void,
  onStatus?: (s: ConnectionStatus) => void,
  onError?: (m: string) => void,
): Promise<{ port: number; stop: () => Promise<void> }> {
  const server = createOneBotServer({
    port: 0,
    token: TOKEN,
    onEvent,
    onStatus,
    onError,
  });
  const port = await server.start();
  return { port, stop: server.stop };
}

function connect(port: number, token?: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, {
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
  });
  return new Promise((resolve, reject) => {
    socket.on('open', () => resolve(socket));
    socket.on('error', reject);
  });
}

test('携带正确 token 的客户端能连上', async () => {
  const statuses: ConnectionStatus[] = [];
  const { port, stop } = await startServer(() => {}, (s) => statuses.push(s));

  const socket = await connect(port, TOKEN);
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(statuses.includes('connected'));
  socket.close();
  await stop();
});

test('token 错误的客户端被拒绝', async (t) => {
  const errors: string[] = [];
  const events: unknown[] = [];
  const statuses: ConnectionStatus[] = [];
  const { port, stop } = await startServer(
    (e) => events.push(e),
    (s) => statuses.push(s),
    (m) => errors.push(m),
  );
  t.after(stop);

  // 注意：不能用 assert.rejects(connect(...))。ws 在握手（101）完成之后才在服务端触发
  // 'connection'，所以鉴权失败的客户端一定是先 'open' 再收到 close(4001)。
  // 断言必须落在 close code 上，否则等的是一个永远不会发生的拒绝。
  const { code } = await connectExpectingClose(port, 'wrong-token');

  assert.equal(code, 4001);
  await new Promise((r) => setTimeout(r, 50));

  assert.ok(errors.some((e) => e.includes('AccessToken')));
  // 安全属性：被拒绝的连接既不算作 connected，也无法投递事件。
  assert.ok(!statuses.includes('connected'));
  assert.equal(events.length, 0);
});

test('收到的事件被传给 onEvent', async () => {
  const events: unknown[] = [];
  const { port, stop } = await startServer((e) => events.push(e));

  const socket = await connect(port, TOKEN);
  socket.send(JSON.stringify({ post_type: 'message', message_type: 'group', group_id: 111 }));
  await new Promise((r) => setTimeout(r, 100));

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { post_type: 'message', message_type: 'group', group_id: 111 });

  socket.close();
  await stop();
});

test('无法解析的 JSON 被上报但不崩溃', async () => {
  const errors: string[] = [];
  const events: unknown[] = [];
  const { port, stop } = await startServer((e) => events.push(e), undefined, (m) => errors.push(m));

  const socket = await connect(port, TOKEN);
  socket.send('这不是 JSON');
  await new Promise((r) => setTimeout(r, 100));

  assert.equal(events.length, 0);
  assert.ok(errors.some((e) => e.includes('无法解析')));
  assert.equal(socket.readyState, WebSocket.OPEN);

  socket.close();
  await stop();
});

test('所有客户端断开后状态变为 disconnected', async () => {
  const statuses: ConnectionStatus[] = [];
  const { port, stop } = await startServer(() => {}, (s) => statuses.push(s));

  const socket = await connect(port, TOKEN);
  await new Promise((r) => setTimeout(r, 50));
  socket.close();
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(statuses[statuses.length - 1], 'disconnected');

  await stop();
});

test('port 传 0 时返回实际监听端口', async () => {
  const { port, stop } = await startServer(() => {});
  assert.ok(port > 0);
  await stop();
});
```

- [ ] **Step 2: 运行测试确认失败**

```bash
node --test src/onebot/server.test.ts
```

预期：FAIL，`Cannot find module './server.ts'`。

- [ ] **Step 3: 写实现**

三个细节必须做对：

1. **`port: 0` 时必须返回真实端口** —— 测试要并发跑，不能抢固定端口。
2. **token 用定时比较**（逐字符 XOR 累加）而不是 `===` —— 避免时序侧信道。虽然这是本机服务，但成本为零。
3. **鉴权失败用 `close(4001)`** 而不是直接丢弃 —— NapCat 侧能看到明确的关闭码。

```typescript
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type { IncomingMessage as HttpRequest } from 'node:http';
import type { ConnectionStatus } from './types.ts';

export interface OneBotServerOptions {
  /** 监听端口，传 0 表示由系统分配 */
  port: number;
  /** 与 NapCat 侧一致的 AccessToken */
  token: string;
  onEvent: (event: unknown) => void;
  onStatus?: (status: ConnectionStatus) => void;
  onError?: (message: string) => void;
}

export interface OneBotServer {
  /** 返回实际监听端口 */
  start(): Promise<number>;
  stop(): Promise<void>;
}

export function createOneBotServer(options: OneBotServerOptions): OneBotServer {
  let wss: WebSocketServer | null = null;
  const sockets = new Set<WebSocket>();

  return {
    start(): Promise<number> {
      return new Promise<number>((resolve, reject) => {
        const server = new WebSocketServer({ port: options.port, host: '127.0.0.1' });
        wss = server;

        server.on('listening', () => {
          const address = server.address();
          const port = typeof address === 'object' && address !== null ? address.port : options.port;
          options.onStatus?.('connecting');
          resolve(port);
        });

        server.on('error', (err: Error) => {
          options.onError?.(`WS 服务启动失败：${err.message}`);
          reject(err);
        });

        server.on('connection', (socket: WebSocket, request: HttpRequest) => {
          if (!isAuthorized(request.headers.authorization, options.token)) {
            options.onError?.('拒绝连接：AccessToken 不匹配');
            socket.close(4001, 'invalid token');
            return;
          }

          sockets.add(socket);
          options.onStatus?.('connected');

          socket.on('message', (raw: RawData) => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw.toString());
            } catch {
              options.onError?.('收到无法解析的 WS 消息（不是合法 JSON）');
              return;
            }
            options.onEvent(parsed);
          });

          socket.on('close', () => {
            sockets.delete(socket);
            if (sockets.size === 0) options.onStatus?.('disconnected');
          });

          socket.on('error', (err: Error) => {
            options.onError?.(`WS 连接错误：${err.message}`);
          });
        });
      });
    },

    stop(): Promise<void> {
      return new Promise<void>((resolve) => {
        for (const socket of sockets) socket.close();
        sockets.clear();
        if (wss === null) {
          resolve();
          return;
        }
        const server = wss;
        wss = null;
        server.close(() => resolve());
      });
    },
  };
}

/** 校验 Authorization 头。接受 "Bearer <token>" 形式，也接受裸 token。 */
function isAuthorized(header: string | undefined, expected: string): boolean {
  if (header === undefined || header === '') return false;
  const trimmed = header.trim();
  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  const provided = match !== null && match[1] !== undefined ? match[1] : trimmed;
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i += 1) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}
```

- [ ] **Step 4: 运行测试确认通过**

```bash
node --test src/onebot/server.test.ts
```

预期：`pass 6`，`fail 0`。

- [ ] **Step 5: 提交**

```bash
git add src/onebot/server.ts src/onebot/server.test.ts
git commit -m "feat: add WebSocket server for NapCat reverse WS"
```

---

### Task 6: 日志输出

**Files:**
- Create: `src/logger.ts`
- Test: `src/logger.test.ts`

- [ ] **Step 1: 写失败的测试**

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from './logger.ts';

test('消息行包含群号、发送者与文本', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.message({
    groupId: '111',
    groupName: '',
    senderId: '555',
    senderName: '张三',
    messageId: '1001',
    text: '交报告',
    sentAt: '2026-10-26T07:00:00.000Z',
  });

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('111'));
  assert.ok(lines[0]?.includes('张三'));
  assert.ok(lines[0]?.includes('交报告'));
});

test('被过滤的消息在 debug 级别输出原因', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.filtered('group_not_watched');

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('group_not_watched'));
});

test('错误行带 ERROR 前缀', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.error('WS 服务启动失败');

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('ERROR'));
  assert.ok(lines[0]?.includes('WS 服务启动失败'));
});

test('状态变化行带 STATUS 前缀', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.status('connected');

  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.includes('STATUS'));
  assert.ok(lines[0]?.includes('connected'));
});

test('文本中的换行被压成空格，保证一行一条', () => {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));

  log.message({
    groupId: '111',
    groupName: '',
    senderId: '555',
    senderName: '张三',
    messageId: '1001',
    text: '第一行\n第二行',
    sentAt: '2026-10-26T07:00:00.000Z',
  });

  assert.equal(lines.length, 1);
  assert.ok(!lines[0]?.includes('\n'));
});
```

- [ ] **Step 2: 运行测试确认失败**

```bash
node --test src/logger.test.ts
```

预期：FAIL，`Cannot find module './logger.ts'`。

- [ ] **Step 3: 写实现**

输出函数可注入 —— 测试里替换成推数组，生产里替换成 `console.log`。这是为了端到端测试能直接断言 stdout。

```typescript
import type { IncomingMessage } from './onebot/normalize.ts';
import type { ConnectionStatus } from './onebot/types.ts';

export interface Logger {
  message(msg: IncomingMessage): void;
  filtered(reason: string): void;
  error(message: string): void;
  status(status: ConnectionStatus): void;
  info(message: string): void;
}

/** 把文本压成单行，避免一条日志跨多行破坏日志结构 */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function createLogger(write: (line: string) => void): Logger {
  return {
    message(msg: IncomingMessage): void {
      const group = msg.groupName === '' ? msg.groupId : `${msg.groupName}(${msg.groupId})`;
      write(`[消息] ${group} | ${msg.senderName} | ${oneLine(msg.text)}`);
    },
    filtered(reason: string): void {
      write(`[过滤] ${reason}`);
    },
    error(message: string): void {
      write(`[ERROR] ${oneLine(message)}`);
    },
    status(status: ConnectionStatus): void {
      write(`[STATUS] ${status}`);
    },
    info(message: string): void {
      write(`[INFO] ${oneLine(message)}`);
    },
  };
}
```

- [ ] **Step 4: 运行测试确认通过**

```bash
node --test src/logger.test.ts
```

预期：`pass 5`，`fail 0`。

- [ ] **Step 5: 提交**

```bash
git add src/logger.ts src/logger.test.ts
git commit -m "feat: add logger with injectable output"
```

---

### Task 7: 组装与启动

**Files:**
- Create: `src/main.ts`

- [ ] **Step 1: 写实现**

启动顺序很重要：**先校验配置，再开端口**。配置缺失时不该占用端口，也不该打印误导性的「已启动」。

```typescript
import { loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { createOneBotServer } from './onebot/server.ts';
import { normalizeGroupMessage } from './onebot/normalize.ts';

async function main(): Promise<void> {
  const logger = createLogger((line) => {
    process.stdout.write(`${line}\n`);
  });

  const { config, errors } = loadConfig(process.env);
  if (config === null) {
    logger.error('配置校验失败，无法启动：');
    for (const error of errors) {
      logger.error(`  - ${error}`);
    }
    logger.info('参考仓库中的 .env.example，或设置环境变量后重试。');
    process.exitCode = 1;
    return;
  }

  const server = createOneBotServer({
    port: config.onebotPort,
    token: config.onebotToken,
    onEvent: (event) => {
      const raw = event as Record<string, unknown>;
      const result = normalizeGroupMessage(raw, config.watchedGroupIds);
      if (result.ok) {
        logger.message(result.message);
      } else {
        logger.filtered(result.reason);
      }
    },
    onStatus: (status) => logger.status(status),
    onError: (message) => logger.error(message),
  });

  const port = await server.start();
  logger.info(`OneBot WebSocket 已监听 127.0.0.1:${port}`);
  logger.info(`关注群：${[...config.watchedGroupIds].join(', ')}`);
  logger.info('请在 NapCat 中配置反向 WebSocket 指向上述地址。');

  const shutdown = (): void => {
    logger.info('收到退出信号，正在关闭…');
    void server.stop().then(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[FATAL] ${message}\n`);
  process.exit(1);
});
```

- [ ] **Step 2: 人工验证启动**

```bash
ONEBOT_ACCESS_TOKEN=test-token WATCHED_GROUP_IDS=111 npm start
```

预期输出三行：

```
[INFO] OneBot WebSocket 已监听 127.0.0.1:16700
[INFO] 关注群：111
[INFO] 请在 NapCat 中配置反向 WebSocket 指向上述地址。
```

按 `Ctrl+C`，预期打印「收到退出信号，正在关闭…」并退出。

- [ ] **Step 3: 人工验证配置缺失时报错**

```bash
npm start
```

预期：打印若干 `[ERROR]` 与「配置校验失败，无法启动：」，退出码为 1。

- [ ] **Step 4: 类型检查**

```bash
npx tsc --noEmit
```

预期：无输出。

- [ ] **Step 5: 提交**

```bash
git add src/main.ts
git commit -m "feat: wire up server, normalize and logger"
```

---

### Task 8: 端到端测试（接缝一）

**Files:**
- Create: `tests/pipe.e2e.test.ts`

这是**主接缝**。它起一个真实的子进程，用假的 NapCat 客户端连进去发消息，断言 stdout 上出现了正确的消息行。它不 import 任何 `src/` 内部模块 —— 这是刻意的：只要外部行为不变，内部怎么重构都不用改这个测试。

- [ ] **Step 1: 写失败的测试**

```typescript
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { WebSocket } from 'ws';

const TOKEN = 'test-token';
const GROUP_ID = '111';

interface RunningServer {
  process: ChildProcessWithoutNullStreams;
  port: number;
  output: () => string;
  stop: () => Promise<void>;
}

/** 启动真实进程，等它把端口打到 stdout 后返回。 */
async function startServer(): Promise<RunningServer> {
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/main.ts'], {
    env: {
      ...process.env,
      ONEBOT_ACCESS_TOKEN: TOKEN,
      WATCHED_GROUP_IDS: GROUP_ID,
      ONEBOT_WS_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let buffer = '';
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`服务未在 10 秒内报告端口。已捕获输出：\n${buffer}`));
    }, 10_000);

    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const match = /已监听 127\.0\.0\.1:(\d+)/.exec(buffer);
      if (match !== null && match[1] !== undefined) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`服务提前退出，退出码 ${String(code)}。输出：\n${buffer}`));
    });
  });

  return {
    process: child,
    port,
    output: () => buffer,
    stop: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.on('exit', () => resolve());
        child.kill('SIGTERM');
      }),
  };
}

function connect(port: number, token: string): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return new Promise((resolve, reject) => {
    socket.on('open', () => resolve(socket));
    socket.on('error', reject);
  });
}

/** 轮询等待输出中出现某个字符串。不用固定 sleep，避免慢机器上抖动。 */
async function waitForOutput(
  server: RunningServer,
  predicate: (output: string) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(server.output())) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`等待输出超时。当前输出：\n${server.output()}`);
}

function groupMessageEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    post_type: 'message',
    message_type: 'group',
    self_id: 999,
    group_id: Number(GROUP_ID),
    message_id: 1001,
    time: 1761500000,
    message: [{ type: 'text', data: { text: '明天下午三点前把报告交到群里' } }],
    sender: { user_id: 555, nickname: '张三', card: '' },
    ...overrides,
  };
}

test('关注群的文本消息出现在 stdout 上', async () => {
  const server = await startServer();
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent()));

    await waitForOutput(server, (out) => out.includes('明天下午三点前把报告交到群里'));

    const output = server.output();
    assert.ok(output.includes(`${GROUP_ID}`), '应包含群号');
    assert.ok(output.includes('张三'), '应包含发送者');
    socket.close();
  } finally {
    await server.stop();
  }
});

test('非关注群的消息不出现在 stdout 上', async () => {
  const server = await startServer();
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(JSON.stringify(groupMessageEvent({ group_id: 777, message: [{ type: 'text', data: { text: '不该出现的消息' } }] })));

    await waitForOutput(server, (out) => out.includes('group_not_watched'));
    assert.ok(!server.output().includes('不该出现的消息'), '被过滤的消息文本不应打印');
    socket.close();
  } finally {
    await server.stop();
  }
});

test('自己发的消息不出现在 stdout 上', async () => {
  const server = await startServer();
  try {
    const socket = await connect(server.port, TOKEN);
    socket.send(
      JSON.stringify(
        groupMessageEvent({
          sender: { user_id: 999, nickname: '我' },
          message: [{ type: 'text', data: { text: '我自己说的话' } }],
        }),
      ),
    );

    await waitForOutput(server, (out) => out.includes('self_message'));
    assert.ok(!server.output().includes('我自己说的话'));
    socket.close();
  } finally {
    await server.stop();
  }
});

test('错误 token 无法连接', async () => {
  const server = await startServer();
  try {
    // 握手会成功（101），随后服务端以 4001 关闭——见 Task 5 的说明。
    const closed = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      const timer = setTimeout(() => reject(new Error('错误 token 的连接既未关闭也未报错')), 2000);
      socket.on('error', () => {});
      socket.on('close', (code: number) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(closed, 4001);
    await waitForOutput(server, (out) => out.includes('AccessToken'));
  } finally {
    await server.stop();
  }
});

test('缺少必填配置时进程以非零码退出', async () => {
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/main.ts'], {
    env: { ...process.env, ONEBOT_ACCESS_TOKEN: '', WATCHED_GROUP_IDS: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });

  const code = await new Promise<number | null>((resolve) => {
    child.on('exit', (c) => resolve(c));
  });

  assert.equal(code, 1);
  assert.ok(output.includes('ONEBOT_ACCESS_TOKEN'), `退出前的输出应提示缺失项：\n${output}`);
});
```

- [ ] **Step 2: 运行测试确认失败**

先临时把 `src/main.ts` 里的日志行改掉一个字符（比如 `已监听` 改成 `LISTENING`），或者直接运行看它是否通过 —— 若一开始就通过，说明测试没有真正验证行为。

```bash
node --test tests/pipe.e2e.test.ts
```

预期：通过 5 项。若全部通过，做一次临时破坏验证（改掉日志文案后重跑，应失败），确认测试有效后改回。

- [ ] **Step 3: 运行全量测试**

```bash
npm test
```

预期：全部通过（config 10 + normalize 14 + server 6 + logger 5 + e2e 5 = 40 项）。

- [ ] **Step 4: 类型检查**

```bash
npx tsc --noEmit
```

预期：无输出。注意 `tests/` 也在 `include` 里，所以测试代码同样受类型检查。

- [ ] **Step 5: 提交**

```bash
git add tests/pipe.e2e.test.ts
git commit -m "test: add end-to-end pipe test at process seam"
```

---

### Task 9: 文档

**Files:**
- Modify: `README.md`

- [ ] **Step 1: 写 README**

```markdown
# qtaskdo

把 QQ 群里的消息转成待办事项，并通过官方 QQ 机器人提醒你。

## 当前进度

**里程碑 1：走通管道。** NapCat 的消息能流进本程序并打印到终端，非关注群、非文本、自己发的消息会被过滤并显示过滤原因。

尚未实现：待办存储、AI 判断、QQ 推送、Web 面板。

## 这是什么架构

```
NapCat（你的 QQ 大号）  --反向 WebSocket-->  本程序
```

- **读取**：NapCat 登录你的 QQ 大号，以「反向 WebSocket 客户端」的身份连到本程序的端口。
- **推送**（后续里程碑）：走官方 QQ 机器人，与 NapCat 解耦，大号掉线时提醒仍能送达。

## 环境要求

- Node.js 24 或更高（本机开发用 26 验证）
- NapCat（尚未安装？见 [NapCat 文档](https://doc.napneko.icu/)）

## 快速开始

1. 安装依赖：

   ```bash
   npm install
   ```

2. 复制配置模板并填写：

   ```bash
   cp .env.example .env
   ```

   必填两项：

   - `ONEBOT_ACCESS_TOKEN`：自己定一个随机字符串，稍后要填到 NapCat 里
   - `WATCHED_GROUP_IDS`：要监听的群号，逗号分隔

3. 启动：

   ```bash
   npm start
   ```

   看到 `OneBot WebSocket 已监听 127.0.0.1:16700` 即成功。

4. 在 NapCat 的 WebUI 里配置网络：

   - 新建 **WebSocket 客户端**
   - URL 填 `ws://127.0.0.1:16700`
   - Token 填与 `ONEBOT_ACCESS_TOKEN` 相同的值

5. 在关注群里发一条消息，终端应出现：

   ```
   [消息] 111 | 张三 | 明天下午三点前把报告交到群里
   ```

## 配置项

| 变量 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- |
| `ONEBOT_ACCESS_TOKEN` | 是 | — | 与 NapCat 侧一致 |
| `WATCHED_GROUP_IDS` | 是 | — | 关注群号，逗号分隔 |
| `ONEBOT_WS_PORT` | 否 | `16700` | 反向 WS 监听端口 |
| `HTTP_PORT` | 否 | `8787` | 面板端口（尚未使用） |

## 开发

```bash
npm test          # 全部测试
npm run typecheck # 类型检查
```

TypeScript 由 Node 直接运行（类型擦除），没有构建步骤。因此 `tsconfig.json` 开启了
`erasableSyntaxOnly`：不能用 `enum`、构造函数参数属性、`namespace` 等需要代码生成的语法。

## 风险提示

NapCat 属第三方协议端，用它登录你的 QQ 大号存在**封号风险**。建议先用小号或低活跃群验证。
```

- [ ] **Step 2: 提交**

```bash
git add README.md
git commit -m "docs: document milestone 1 setup and usage"
```

---

## 验收标准

本里程碑完成时，以下全部为真：

- [ ] `npm test` 全绿（40 项）
- [ ] `npm run typecheck` 无输出
- [ ] `npm start` 在配置完整时打印监听地址与关注群
- [ ] 配置缺失时进程以退出码 1 结束，并指出缺失的配置项名
- [ ] 用真实 NapCat 连上后，关注群里别人发的普通消息（不需要 @）会打印到终端
- [ ] 非关注群的消息不会打印，但会打印 `[过滤] group_not_watched`
- [ ] 自己在群里说的话不会打印，但会打印 `[过滤] self_message`
- [ ] 纯图片消息不会打印，打印 `[过滤] no_text`

**最后四条需要你亲自用真实 NapCat 验证** —— 尤其是第 5 条，它是整个项目成立的前提。如果非 @ 的普通消息收不到，请告诉我，后续设计需要换思路（可能只能用 @ 消息或改走别的接入方式）。
