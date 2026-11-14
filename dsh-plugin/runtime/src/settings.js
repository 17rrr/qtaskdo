import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
const FILE_NAME = 'settings.json';
/**
 * 读回的内容一律当成不可信输入逐字段校验：文件可能被手改坏，
 * 也可能是旧版本写的。校验失败按「未配置」处理，让面板重新引导，
 * 而不是带着半截凭据去登录。
 */
function parseSettings(raw) {
    if (typeof raw !== 'object' || raw === null)
        return { chaoxing: null };
    const chaoxingRaw = raw.chaoxing;
    if (typeof chaoxingRaw !== 'object' || chaoxingRaw === null)
        return { chaoxing: null };
    const record = chaoxingRaw;
    const username = typeof record.username === 'string' ? record.username.trim() : '';
    const password = typeof record.password === 'string' ? record.password : '';
    if (username === '' || password.trim() === '')
        return { chaoxing: null };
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
function restrictPermissions(filePath) {
    try {
        chmodSync(filePath, 0o600);
    }
    catch {
        // 平台不支持或文件系统只读，继续尝试下面的 icacls
    }
    if (process.platform !== 'win32')
        return;
    try {
        const user = process.env.USERNAME;
        if (user === undefined || user === '')
            return;
        // 静默执行：Windows 上权限继承问题不该阻断保存。
        spawnSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:F`], {
            stdio: 'ignore',
            windowsHide: true,
        });
    }
    catch {
        // 忽略：拿不到 icacls 时保持默认继承权限
    }
}
export function createSettingsStore(dataDir) {
    const path = join(dataDir, FILE_NAME);
    return {
        path,
        read() {
            if (!existsSync(path))
                return { chaoxing: null };
            try {
                const text = readFileSync(path, 'utf8');
                return parseSettings(JSON.parse(text));
            }
            catch {
                // 损坏的文件不让进程起不来：当作未配置，用户可以在面板里覆盖。
                return { chaoxing: null };
            }
        },
        write(next) {
            mkdirSync(dataDir, { recursive: true });
            const body = JSON.stringify({ chaoxing: next.chaoxing === null ? null : { ...next.chaoxing } }, null, 2);
            // 先写临时文件再 rename：避免进程中途退出留下半个 JSON。
            const temp = `${path}.tmp`;
            writeFileSync(temp, `${body}\n`, { mode: 0o600 });
            renameSync(temp, path);
            restrictPermissions(path);
        },
    };
}
/** 面板展示用：只露账号首尾，绝不返回密码。 */
export function maskUsername(username) {
    const trimmed = username.trim();
    if (trimmed.length <= 4)
        return '*'.repeat(trimmed.length);
    const head = trimmed.slice(0, 3);
    const tail = trimmed.slice(-3);
    return `${head}${'*'.repeat(Math.max(3, trimmed.length - 6))}${tail}`;
}
