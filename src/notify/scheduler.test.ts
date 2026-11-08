import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from './scheduler.ts';
import type { QqBotClient, SendResult } from './qqbot.ts';
import { openStore, type Store } from '../store/index.ts';
import type { NewTodo } from '../domain.ts';

const TZ = 'Asia/Shanghai';

function freshStore(now?: () => Date): Store {
  const store = openStore({ dataDir: ':memory:', ...(now === undefined ? {} : { now }) });
  store.migrate();
  return store;
}

function sampleTodo(overrides: Partial<NewTodo> = {}): NewTodo {
  return {
    title: '交实验报告',
    detail: null,
    dueAt: null,
    priority: 'normal',
    needsReview: false,
    sourceGroupId: '111',
    sourceSenderId: '555',
    sourceSenderName: '张三',
    sourceMessageId: '1001',
    sourceSnippet: '明天下午三点前把报告交到群里',
    sourceKind: 'qq_group',
    sourceUrl: null,
    aiConfidence: 0.9,
    ...overrides,
  };
}

/** 记录推送内容的假客户端 */
function fakeClient(responder?: (content: string) => SendResult): QqBotClient & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async sendToOwner(content: string): Promise<SendResult> {
      sent.push(content);
      return responder === undefined ? { ok: true, error: null } : responder(content);
    },
    resetToken(): void {},
  };
}

test('并发 pushNewTodos 串行执行，只发一条', async () => {
  const store = freshStore();
  store.insertTodo(sampleTodo({ dueAt: null }));

  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent: string[] = [];
  const client: QqBotClient = {
    async sendToOwner(content: string): Promise<SendResult> {
      sent.push(content);
      await gate;
      return { ok: true, error: null };
    },
    resetToken(): void {},
  };
  const scheduler = createScheduler({
    store,
    client,
    timeZone: 'Asia/Shanghai',
    dueLeadMs: 3_600_000,
  });

  const first = scheduler.pushNewTodos();
  const second = scheduler.pushNewTodos();
  // 让第一个调用真正进入 sendToOwner，再放行；第二个必须排队。
  await Promise.resolve();
  release();

  const [a, b] = await Promise.all([first, second]);
  assert.equal(sent.length, 1, '并发的第二次调用不应重复发送');
  assert.equal(a.newPushed, 1);
  assert.equal(b.newPushed, 0);
  store.close();
});

test('并发 tick 与 pushNewTodos 也只发一条', async () => {
  const store = freshStore();
  store.insertTodo(sampleTodo({ dueAt: null }));

  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent: string[] = [];
  const client: QqBotClient = {
    async sendToOwner(content: string): Promise<SendResult> {
      sent.push(content);
      await gate;
      return { ok: true, error: null };
    },
    resetToken(): void {},
  };
  const scheduler = createScheduler({
    store,
    client,
    timeZone: 'Asia/Shanghai',
    dueLeadMs: 3_600_000,
  });

  const first = scheduler.tick();
  const second = scheduler.pushNewTodos();
  await Promise.resolve();
  release();
  await Promise.all([first, second]);

  assert.equal(sent.length, 1);
  store.close();
});

test('新待办被推送一次并写入 notified_at，第二次不再推', async () => {
  const store = freshStore();
  store.insertTodo(sampleTodo());
  const client = fakeClient();
  const scheduler = createScheduler({ store, client, timeZone: TZ, dueLeadMs: 3600_000 });

  const first = await scheduler.pushNewTodos();
  assert.equal(first.newPushed, 1);
  assert.equal(client.sent.length, 1);
  assert.match(client.sent[0] ?? '', /新待办：交实验报告/);

  const second = await scheduler.pushNewTodos();
  assert.equal(second.newPushed, 0, '已推送的不应重复推');
  assert.equal(client.sent.length, 1);

  assert.ok(store.listTodos()[0]?.notifiedAt, '成功后应写入 notified_at');
  store.close();
});

test('推送失败不写时间戳，下次 tick 会自动重试', async () => {
  const store = freshStore();
  store.insertTodo(sampleTodo());

  let attempts = 0;
  const client = fakeClient(() => {
    attempts += 1;
    return attempts === 1
      ? { ok: false, error: { kind: 'network', message: '网络抖动' } }
      : { ok: true, error: null };
  });
  const scheduler = createScheduler({ store, client, timeZone: TZ, dueLeadMs: 3600_000 });

  const first = await scheduler.pushNewTodos();
  assert.equal(first.newPushed, 0);
  assert.equal(first.failed, 1);
  assert.equal(store.listTodos()[0]?.notifiedAt, null, '失败时不能写时间戳');

  const second = await scheduler.pushNewTodos();
  assert.equal(second.newPushed, 1, '重试应成功');
  assert.ok(store.listTodos()[0]?.notifiedAt);
  store.close();
});

test('到期提醒只在进入窗口后触发，且各只推一次', async () => {
  let current = new Date('2025-10-28T10:00:00+08:00');
  const clock = (): Date => current;
  // store 与 scheduler 必须共用同一个时钟，否则 created_at 与窗口判断不同源
  const store = freshStore(clock);

  store.insertTodo(sampleTodo({ title: '两小时后到期', dueAt: '2025-10-28T12:00:00+08:00' }));
  const client = fakeClient();
  const scheduler = createScheduler({ store, client, timeZone: TZ, dueLeadMs: 3600_000, now: clock });

  // 距到期 2 小时 > 提前量 1 小时 → 不该推
  const early = await scheduler.scanDue();
  assert.equal(early.duePushed, 0, '未进入提醒窗口不应推送');
  assert.equal(client.sent.length, 0);

  // 推进到距到期 30 分钟 → 应推
  current = new Date('2025-10-28T11:30:00+08:00');
  const inWindow = await scheduler.scanDue();
  assert.equal(inWindow.duePushed, 1);
  assert.equal(client.sent.length, 1);
  assert.match(client.sent[0] ?? '', /即将到期/);

  // 再扫一次不应重复
  const again = await scheduler.scanDue();
  assert.equal(again.duePushed, 0, '到期提醒只应发生一次');
  assert.equal(client.sent.length, 1);
  store.close();
});

test('已完成的待办不再触发到期提醒', async () => {
  const store = freshStore();
  const created = store.insertTodo(sampleTodo({ dueAt: '2025-10-28T12:00:00+08:00' }));
  store.updateTodo(created.id, { status: 'done' });

  const client = fakeClient();
  const scheduler = createScheduler({
    store,
    client,
    timeZone: TZ,
    dueLeadMs: 3600_000,
    now: () => new Date('2025-10-28T11:30:00+08:00'),
  });
  const result = await scheduler.scanDue();
  assert.equal(result.duePushed, 0);
  assert.equal(client.sent.length, 0);
  store.close();
});

test('已过期的待办仍会提醒（用户仍需要知道）', async () => {
  const store = freshStore();
  store.insertTodo(sampleTodo({ dueAt: '2025-10-28T09:00:00+08:00' }));

  const client = fakeClient();
  const scheduler = createScheduler({
    store,
    client,
    timeZone: TZ,
    dueLeadMs: 3600_000,
    now: () => new Date('2025-10-28T11:00:00+08:00'),
  });
  const result = await scheduler.scanDue();
  assert.equal(result.duePushed, 1, '过期未推送的仍应通知');
  store.close();
});

test('tick 同时处理新待办与到期，同一条不在一次节拍里连发两条', async () => {
  const store = freshStore();
  store.insertTodo(sampleTodo({ title: '新待办' }));
  store.insertTodo(sampleTodo({ title: '快到期', dueAt: '2025-10-28T12:00:00+08:00' }));

  const client = fakeClient();
  const scheduler = createScheduler({
    store,
    client,
    timeZone: TZ,
    dueLeadMs: 3600_000,
    now: () => new Date('2025-10-28T11:30:00+08:00'),
  });

  const result = await scheduler.tick();
  // 两条都从未推过「新待办」，所以都走新待办路径
  assert.equal(result.newPushed, 2);
  // 「快到期」刚推过新待办，同一节拍里不应再推到达到期
  assert.equal(result.duePushed, 0, '刚推过新待办的同一条不应在同一节拍里再推到期');
  assert.equal(client.sent.length, 2, '两条待办各收到一条消息');

  // 下一节拍才补上「到期」提醒
  const next = await scheduler.tick();
  assert.equal(next.newPushed, 0);
  assert.equal(next.duePushed, 1, '下一节拍补到期提醒');
  store.close();
});

test('推送失败会回报可读错误，不抛异常', async () => {
  const store = freshStore();
  store.insertTodo(sampleTodo());
  const errors: string[] = [];
  const client = fakeClient(() => ({
    ok: false,
    error: { kind: 'passive_msg_disabled', message: '请开启允许主动发送' },
  }));
  const scheduler = createScheduler({
    store,
    client,
    timeZone: TZ,
    dueLeadMs: 3600_000,
    onError: (m) => errors.push(m),
  });

  const result = await scheduler.pushNewTodos();
  assert.equal(result.failed, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? '', /passive_msg_disabled/);
  store.close();
});
