import { test } from 'node:test';
import assert from 'node:assert/strict';
import type {
  EndpointAdapter,
  EndpointId,
  EndpointStatusView,
  ProcessView,
} from './types.ts';
import { createEndpointRegistry } from './registry.ts';
import type { EndpointRegistry } from './registry.ts';

const TARGET = 'ws://127.0.0.1:16700';

function stopped(): ProcessView {
  return {
    state: 'stopped',
    pid: null,
    startedAt: null,
    exitCode: null,
    logTail: [],
    loginPhase: null,
    hasQrcode: false,
    spawnedAuxCount: 0,
  };
}

/** 只关心 stage.key 的假适配器；其余字段填最小值，避免测试被无关数据淹没。 */
function fake(
  id: EndpointId,
  stageKey: string,
  overrides: Partial<EndpointAdapter> = {},
): EndpointAdapter {
  return {
    id,
    label: id,
    capabilities: { configure: true, control: true, qrcode: true, webui: true },
    detect(): EndpointStatusView {
      return {
        stage: { key: stageKey, label: stageKey, severity: 'warn' },
        hint: '',
        targetUrl: TARGET,
        installDir: null,
        configDir: null,
        accounts: [],
        webui: null,
      };
    },
    configure: () => [],
    process: stopped,
    control: async () => stopped(),
    qrcode: () => null,
    ...overrides,
  };
}

/** 把「存过的启用值」放进闭包，模拟 store meta 的读写。 */
function registry(adapters: EndpointAdapter[], stored: string | null): EndpointRegistry {
  let active = stored;
  return createEndpointRegistry({
    adapters,
    readActive: () => active,
    writeActive: (id) => {
      active = id;
    },
    targetUrl: TARGET,
  });
}

test('没有任何已连接/已配置时，取已安装的那个', () => {
  const list = registry(
    [fake('napcat', 'not_installed'), fake('snowluma', 'not_running')],
    null,
  ).list();

  assert.equal(list.activeId, 'snowluma');
});

test('已配置优先于仅已安装', () => {
  const list = registry(
    [fake('napcat', 'configured_offline'), fake('snowluma', 'not_running')],
    null,
  ).list();

  assert.equal(list.activeId, 'napcat');
});

test('已连接优先于已配置', () => {
  const list = registry(
    [fake('napcat', 'configured_offline'), fake('snowluma', 'connected')],
    null,
  ).list();

  assert.equal(list.activeId, 'snowluma');
});

test('存过的选择优先于自动推断', () => {
  const list = registry(
    [fake('napcat', 'connected'), fake('snowluma', 'not_installed')],
    'snowluma',
  ).list();

  assert.equal(list.activeId, 'snowluma');
});

test('存过的 id 已消失时回退到自动推断', () => {
  const list = registry([fake('napcat', 'connected')], 'snowluma').list();

  assert.equal(list.activeId, 'napcat');
});

test('全部未安装时回退到第一个', () => {
  const list = registry(
    [fake('napcat', 'not_installed'), fake('snowluma', 'not_installed')],
    null,
  ).list();

  assert.equal(list.activeId, 'napcat');
});

test('非 active 但已配置的进 conflicts', () => {
  const list = registry(
    [fake('napcat', 'connected'), fake('snowluma', 'configured_offline')],
    'napcat',
  ).list();

  assert.deepEqual(list.conflicts, ['snowluma']);
});

test('一个适配器的 detect() 抛错不影响另一个', () => {
  const broken = fake('napcat', 'connected', {
    detect: () => {
      throw new Error('配置文件读不了');
    },
  });

  const list = registry([broken, fake('snowluma', 'connected')], null).list();

  assert.equal(list.endpoints.length, 2);

  const degraded = list.endpoints.find((item) => item.id === 'napcat');
  assert.ok(degraded !== undefined);
  assert.equal(degraded.status.stage.severity, 'warn');
  assert.match(degraded.status.hint, /配置文件读不了/);

  // 另一个照常报出真实状态，说明异常没漏出去
  const healthy = list.endpoints.find((item) => item.id === 'snowluma');
  assert.ok(healthy !== undefined);
  assert.equal(healthy.status.stage.key, 'connected');
});

test('setActive 只接受已知 id', () => {
  const reg = registry(
    [fake('napcat', 'connected'), fake('snowluma', 'not_running')],
    null,
  );

  assert.equal(reg.setActive('nope'), false);
  assert.equal(reg.list().activeId, 'napcat');

  assert.equal(reg.setActive('snowluma'), true);
  assert.equal(reg.list().activeId, 'snowluma');
});

test('探测抛错的适配器不会因为「看起来已安装」而抢到 active', () => {
  const boom = fake('snowluma', 'connected', {
    detect: () => {
      throw new Error('坏掉了');
    },
  });
  // napcat 干净地报告未安装；snowluma 直接崩了。
  // 崩了不等于装好了 —— active 应该是那个能说清楚自己状态的。
  const r = registry([fake('napcat', 'not_installed'), boom], null);

  assert.equal(r.list().activeId, 'napcat');
});

test('两个降级项不共享同一个 process 对象', () => {
  const boomA = fake('napcat', 'connected', {
    detect: () => {
      throw new Error('A 坏了');
    },
  });
  const boomB = fake('snowluma', 'connected', {
    detect: () => {
      throw new Error('B 坏了');
    },
  });

  // 两边都抛错，比较的必须是同一次 list() 里的两个降级项。
  // 否则这条断言在「共享同一个 STOPPED 常量」的实现上也会通过，钉不住任何东西。
  const items = registry([boomA, boomB], null).list().endpoints;
  assert.equal(items.length, 2);
  assert.notEqual(items[0]?.process, items[1]?.process, '每个降级项要有自己的 process');
  assert.notEqual(items[0]?.process.logTail, items[1]?.process.logTail, 'logTail 也不能共享');
});

test('连 id 都读不到的适配器被跳过，而不是让列表挂掉', () => {
  const broken = fake('snowluma', 'connected');
  Object.defineProperty(broken, 'id', {
    get() {
      throw new Error('id 都读不出来');
    },
  });

  const list = registry([fake('napcat', 'connected'), broken], null).list();
  assert.deepEqual(
    list.endpoints.map((e) => e.id),
    ['napcat'],
  );
});

test('capabilities 的 getter 抛错时降级，不让列表 500', () => {
  const broken = fake('snowluma', 'connected');
  Object.defineProperty(broken, 'capabilities', {
    get() {
      throw new Error('capabilities 坏了');
    },
  });

  const list = registry([fake('napcat', 'connected'), broken], null).list();
  assert.equal(list.endpoints.length, 2);
  const humbled = list.endpoints.find((e) => e.id === 'snowluma');
  // 读不到能力就当作「什么都不能做」：面板会因此藏起所有按钮，
  // 比猜一个能力值安全。状态本身仍可信，所以不必整体降级成 error。
  assert.deepEqual(humbled?.capabilities, {
    configure: false,
    control: false,
    qrcode: false,
    webui: false,
  });
});
