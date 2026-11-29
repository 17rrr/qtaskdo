import { createHash } from 'node:crypto';
import { baseUrlOf } from './config.js';

const owner = 'qtaskdo-dsh-plugin';
const envKey = 'QTASKDO_HTTP_PASSWORD';
const migrationHint = '旧 httpPassword 已保留。请在 DSH 启用 credentials 和 configEditor 后重新加载插件，或按插件 README 迁移到 QTASKDO_HTTP_PASSWORD。';

function getService(ctx, name) {
  try { return ctx.get?.(name) ?? ctx[name]; } catch { return undefined; }
}

function recordKey(ctx, baseUrl) {
  // 同一 profile 可有多个实例；切换地址后绝不复用另一台 sidecar 的凭据。
  const row = ctx.fiber?.entry?.options?.id || owner;
  const id = createHash('sha256').update(JSON.stringify([row, baseUrl])).digest('hex');
  return owner + '/http-' + id;
}

function keyOf(record) {
  return record?.kind === 'api-key' && typeof record.key === 'string' ? record.key : '';
}

/**
 * 新安装只需可选环境变量。只有升级前已有明文才导入 DSH 的持久记录；
 * 不读其他插件凭据，不把读写异常原文写日志（provider 错误可能含值）。
 */
export function createHttpAccess(ctx, config, baseUrl, env = process.env) {
  const legacy = typeof config?.httpPassword === 'string' ? config.httpPassword : '';
  const reference = config?.httpCredentialRef || '';
  const key = recordKey(ctx, baseUrl);

  async function read() {
    if (legacy) return legacy;
    if (env[envKey]) return env[envKey];
    if (!reference) return '';
    if (reference !== key) throw new Error('qtaskdo 凭据与当前地址或插件实例不匹配；请为新目标设置 QTASKDO_HTTP_PASSWORD。');
    let value;
    try { value = keyOf(await getService(ctx, 'credentials')?.readRecord(key)); } catch { /* 不披露 provider 错误。 */ }
    if (!value) throw new Error('qtaskdo 的 DSH 凭据不可用：请恢复 credentials 服务及对应记录，或设置 QTASKDO_HTTP_PASSWORD。');
    return value;
  }

  async function migrate(log, signal) {
    if (!legacy || signal.aborted) return;
    const explicit = env[envKey];
    if (explicit && explicit !== legacy) {
      log('qtaskdo：旧 httpPassword 与 QTASKDO_HTTP_PASSWORD 不一致，仍使用旧值；请先明确应使用哪个密码。');
      return;
    }
    const credentials = getService(ctx, 'credentials');
    const editor = getService(ctx, 'configEditor');
    const entry = ctx.fiber?.entry;
    if (!entry || !editor?.edit || !credentials?.modifyRecord || !credentials?.readRecord) {
      log('qtaskdo：' + migrationHint);
      return;
    }
    if (reference && reference !== key) {
      log('qtaskdo：已有其他凭据引用，未修改记录或配置。' + migrationHint);
      return;
    }
    try {
      await credentials.modifyRecord(key, async (current) => current === undefined
        ? { kind: 'api-key', key: legacy } : undefined);
      if (signal.aborted) return;
      if (keyOf(await credentials.readRecord(key)) !== legacy) {
        log('qtaskdo：现有凭据不同或写入未通过读回验证，未覆盖。' + migrationHint);
        return;
      }
      if (signal.aborted) return;
      await editor.edit(entry, (current, inherited) => {
        // 编辑器串行化期间用户可能已换了账号/目标。旧回调不得清掉新值，
        // 也不能用覆盖行掩盖仍保存在上层的明文。
        if (signal.aborted || current.httpPassword !== legacy || inherited?.httpPassword
          || recordKey(ctx, baseUrlOf(current)) !== key
          || (current.httpCredentialRef && current.httpCredentialRef !== key)) throw new Error('配置已变化或继承旧值');
        const { httpPassword: _old, ...rest } = current;
        return { ...rest, httpCredentialRef: key };
      });
    } catch {
      if (!signal.aborted) log('qtaskdo：未完成原配置的安全迁移；请检查凭据服务、配置所有层及写入权限。' + migrationHint);
    }
  }

  function installMigration(log) {
    if (!legacy) return;
    ctx.effect(() => {
      const controller = new AbortController();
      // 配置编辑只允许在 fiber 已激活后进行，且成功后可能重新激活本插件。
      const timer = setTimeout(() => { void migrate(log, controller.signal); }, 0);
      return () => { clearTimeout(timer); controller.abort(); };
    }, 'qtaskdo: migrate legacy HTTP credential');
  }
  return { read, installMigration };
}
