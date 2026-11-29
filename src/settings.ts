import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * 面板保存的学习通凭据。
 *
 * qtaskdo 对标 `gh` CLI：凭据是「登录态」，属于这台机器上的这个用户，
 * 所以存在 `data/settings.json` 里，与数据库同目录。明文 JSON——本机单人场景
 * 加密只会造成安全的假象（密钥也得放在同一台机器上），真正该做的是收紧文件
 * 权限、不进版本库、不进日志。
 *
 * 优先级：`.env` 高于这里。`.env` 填了账号就以 `.env` 为准，面板字段只读。
 */

export interface ChaoxingSettings {
  username: string;
  password: string;
  /** 学校/机构 fid；null 表示用个人登录默认值 -1 */
  fid: string | null;
}

export interface Settings {
  /** null 表示还没在面板里配过账号 */
  chaoxing: ChaoxingSettings | null;
}

export interface SettingsStore {
  /** 读取当前设置；文件不存在或损坏时返回空设置，不抛错 */
  read(): Settings;
  /** 整体写入；原子替换，并收紧文件权限 */
  write(next: Settings): void;
  /** 文件路径，供日志与排障展示 */
  readonly path: string;
}

const FILE_NAME = 'settings.json';

/**
 * 读回的内容一律当成不可信输入逐字段校验：文件可能被手改坏，
 * 也可能是旧版本写的。校验失败按「未配置」处理，让面板重新引导，
 * 而不是带着半截凭据去登录。
 */
function parseSettings(raw: unknown): Settings {
  if (typeof raw !== 'object' || raw === null) return { chaoxing: null };
  const chaoxingRaw = (raw as { chaoxing?: unknown }).chaoxing;
  if (typeof chaoxingRaw !== 'object' || chaoxingRaw === null) return { chaoxing: null };

  const record = chaoxingRaw as Record<string, unknown>;
  const username = typeof record.username === 'string' ? record.username.trim() : '';
  const password = typeof record.password === 'string' ? record.password : '';
  if (username === '' || password.trim() === '') return { chaoxing: null };

  const fidRaw = record.fid;
  const fid = typeof fidRaw === 'string' && fidRaw.trim() !== '' ? fidRaw.trim() : null;
  return { chaoxing: { username, password, fid } };
}

/**
 * 收紧文件权限。
 *
 * Windows 上 `chmodSync` 基本无效（Node 只映射到只读位），所以额外用 `icacls`
 * 去掉继承并只授权当前用户。失败不抛错：权限收紧是加固，不是功能前提，
 * 在受限环境里不该因此让保存失败。
 */
function restrictPermissions(filePath: string): void {
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // 平台不支持或文件系统只读，继续尝试下面的 icacls
  }

  if (process.platform !== 'win32') return;
  try {
    const user = process.env.USERNAME;
    if (user === undefined || user === '') return;
    // 静默执行：Windows 上权限继承问题不该阻断保存。
    spawnSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:F`], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } catch {
    // 忽略：拿不到 icacls 时保持默认继承权限
  }
}

export function createSettingsStore(dataDir: string): SettingsStore {
  const path = join(dataDir, FILE_NAME);

  return {
    path,

    read(): Settings {
      if (!existsSync(path)) return { chaoxing: null };
      try {
        const text = readFileSync(path, 'utf8');
        return parseSettings(JSON.parse(text) as unknown);
      } catch {
        // 损坏的文件不让进程起不来：当作未配置，用户可以在面板里覆盖。
        return { chaoxing: null };
      }
    },

    write(next: Settings): void {
      mkdirSync(dataDir, { recursive: true });
      const body = JSON.stringify(
        { chaoxing: next.chaoxing === null ? null : { ...next.chaoxing } },
        null,
        2,
      );
      // 多个进程可共用数据目录：只替换最终文件，不复用或清理别人的临时文件。
      const temp = `${path}.${randomUUID()}.tmp`;
      const fd = openSync(temp, 'wx', 0o600);
      try {
        try {
          restrictPermissions(temp);
          writeFileSync(fd, `${body}\n`);
        } finally {
          closeSync(fd);
        }
        renameSync(temp, path);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
    },
  };
}

/** 面板展示用：只露账号首尾，绝不返回密码。 */
export function maskUsername(username: string): string {
  const trimmed = username.trim();
  // 首尾各保留三位时，六位及以下的账号会全部暴露。
  if (trimmed.length <= 6) return '*'.repeat(trimmed.length);
  const head = trimmed.slice(0, 3);
  const tail = trimmed.slice(-3);
  return `${head}${'*'.repeat(Math.max(3, trimmed.length - 6))}${tail}`;
}
