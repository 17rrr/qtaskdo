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
