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
  /** 取适配器本身：configure / control / qrcode 需要穿透调用 */
  adapter(id: string): EndpointAdapter | null;
  /** 起停。调用方（HTTP 层）负责先做能力门禁。 */
  control(id: string, action: 'start' | 'stop'): Promise<ProcessView>;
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

/**
 * 「已安装」的定义要排除 'error'：适配器探测抛错时会降级成 'error'，
 * 而它不是一种安装状态。不排除的话，一个崩掉的适配器会被当成「已安装」，
 * 从而压过一个干净报告「未安装」的适配器，抢到 active。
 */
const isInstalled = (status: EndpointStatusView): boolean =>
  status.stage.key !== 'not_installed' && status.stage.key !== 'error';

/**
 * 挑「当前启用」。
 *
 * 存过的值优先（那是用户的选择）；否则按「已连接 > 已配置 > 已安装」推断。
 * 一个都没装时取第一个 —— 面板仍要显示某个协议端的安装指引，
 * 否则用户第一次打开面板会看到一片空白。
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

  const first = items[0];
  if (first !== undefined) return first.id;
  return 'napcat';
}

/** 适配器抛错时，把它变成一条能被面板显示的降级项，而不是让整个列表 500。
 *
 * id / label / capabilities 由调用方在 try 里读好再传进来：
 * 这里不能再去碰 adapter —— 任一个 getter 抛错都会让异常从 list() 逃出去，
 * 而本函数存在的意义就是「一个坏适配器不能拖垮列表」。
 */
function degrade(
  id: EndpointId,
  label: string,
  capabilities: Capabilities,
  targetUrl: string,
  error: unknown,
): EndpointListItem {
  const message = error instanceof Error ? error.message : String(error);
  return {
    id,
    label,
    capabilities,
    status: {
      stage: { key: 'error', label: '检测出错', severity: 'warn' },
      hint: `检测 ${label} 时出错：${message}`,
      targetUrl,
      installDir: null,
      configDir: null,
      accounts: [],
      webui: null,
    },
    process: { ...STOPPED, logTail: [] },
    active: false,
  };
}

const NO_CAPABILITIES: Capabilities = {
  configure: false,
  control: false,
  qrcode: false,
  webui: false,
};

export function createEndpointRegistry(options: EndpointRegistryOptions): EndpointRegistry {
  function items(): EndpointListItem[] {
    const out: EndpointListItem[] = [];
    for (const adapter of options.adapters) {
      // 连 id 都读不到的适配器无法列入列表（没有 id 就没法寻址），只能跳过。
      // 这是唯一会「静默消失一个协议端」的分支，所以它只对真正坏掉的实现生效。
      let id: EndpointId;
      try {
        id = adapter.id;
      } catch {
        continue;
      }

      // label/capabilities 在 try 外但各自包安全读：它们也可能由抛错的 getter 提供
      let label: string = id;
      try {
        label = adapter.label;
      } catch {
        // 用 id 当名字
      }
      let capabilities = NO_CAPABILITIES;
      try {
        capabilities = adapter.capabilities;
      } catch {
        // 宁可显示成不支持任何能力，也不要让列表挂掉
      }

      try {
        out.push({
          id,
          label,
          capabilities,
          status: adapter.detect(),
          process: adapter.process(),
          active: false,
        });
      } catch (error) {
        // 一个适配器坏掉不能拖垮另一个，更不能让 /api/endpoints 500
        out.push(degrade(id, label, capabilities, options.targetUrl, error));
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

  function find(id: string): EndpointAdapter | null {
    return options.adapters.find((adapter) => adapter.id === id) ?? null;
  }

  return {
    list,
    get(id: string): EndpointListItem | null {
      return list().endpoints.find((item) => item.id === id) ?? null;
    },
    setActive(id: string): boolean {
      if (find(id) === null) return false;
      options.writeActive(id);
      return true;
    },
    adapter: find,
    async control(id: string, action: 'start' | 'stop'): Promise<ProcessView> {
      const adapter = find(id);
      if (adapter === null) throw new Error(`未知协议端：${id}`);
      return adapter.control(action);
    },
  };
}
