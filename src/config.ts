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
