/**
 * 从 NapCat 拉取群列表（OneBot v11 `get_group_list`）。
 *
 * 为什么走 HTTP 而不是 WS：本服务是 WS **服务端**，NapCat 是客户端。
 * 主动调 API 需要一条「我 → NapCat」的通道，用 OneBot 的 HTTP API 端口最直接，
 * 不引入额外的 WS 连接管理。
 *
 * 这个能力是可选的：没配置 `NAPCAT_HTTP_URL` 时面板退化为手工输入群号，
 * 用户故事 9（从列表勾选）在那种配置下不可用，但功能不缺失。
 */

export interface NapCatGroup {
  groupId: string;
  groupName: string;
}

export interface NapCatApi {
  /**
   * 拉取群列表。
   * 失败时返回 `{ ok: false, reason }` 而不是抛异常：面板要把原因显示出来，
   * 而不是让整个页面崩掉。
   */
  listGroups(): Promise<{ ok: true; groups: NapCatGroup[] } | { ok: false; reason: string }>;
}

export interface NapCatApiOptions {
  /** NapCat 的 HTTP API 基址，如 http://127.0.0.1:3000 */
  baseUrl: string;
  /** 与 NapCat 侧一致的 AccessToken；未配置则不带鉴权头 */
  token: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 5000;

/** OneBot v11 HTTP API 的群信息形状（只取我们用到的两个字段）。 */
interface RawGroup {
  group_id?: number | string;
  group_name?: string;
}

export function createNapCatApi(options: NapCatApiOptions): NapCatApi {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = options.baseUrl.replace(/\/+$/, '');

  return {
    async listGroups() {
      const headers: Record<string, string> = {};
      if (options.token !== null && options.token !== '') {
        headers.authorization = `Bearer ${options.token}`;
      }

      let payload: unknown;
      try {
        const response = await fetchImpl(`${base}/get_group_list`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({}),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await response.text();
        if (!response.ok) {
          return { ok: false, reason: `NapCat 群列表接口返回 HTTP ${String(response.status)}` };
        }
        try {
          payload = JSON.parse(text);
        } catch {
          return { ok: false, reason: 'NapCat 返回的不是合法 JSON' };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, reason: `连接 NapCat 失败：${message}` };
      }

      // OneBot 响应形如 { status: "ok", retcode: 0, data: [...] }
      const record = payload as Record<string, unknown>;
      if (record.status !== undefined && record.status !== 'ok') {
        return { ok: false, reason: `NapCat 返回状态 ${String(record.status)}` };
      }
      const data = record.data;
      if (!Array.isArray(data)) {
        return { ok: false, reason: 'NapCat 返回的群列表不是数组' };
      }

      const groups: NapCatGroup[] = [];
      for (const item of data) {
        if (typeof item !== 'object' || item === null) continue;
        const raw = item as RawGroup;
        const groupId = raw.group_id === undefined ? '' : String(raw.group_id);
        if (groupId === '') continue;
        const name = typeof raw.group_name === 'string' ? raw.group_name.trim() : '';
        groups.push({ groupId, groupName: name === '' ? `群 ${groupId}` : name });
      }

      return { ok: true, groups };
    },
  };
}
