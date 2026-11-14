import { isValidTimeZone } from "./time.js";
const DEFAULT_HTTP_PORT = 8787;
const DEFAULT_DATA_DIR = 'data';
const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
const DEFAULT_HTTP_HOST = '127.0.0.1';
const DEFAULT_CHAOXING_BASE_URL = 'https://mooc1.chaoxing.com';
const DEFAULT_CHAOXING_LOGIN_BASE_URL = 'https://passport2.chaoxing.com';
const DEFAULT_CHAOXING_POLL_MS = 30 * 60 * 1000;
/** 学习通有风控，轮询不能太快；一分钟是硬下限。 */
const MIN_CHAOXING_POLL_MS = 60 * 1000;
function isLoopbackHost(hostname) {
    // URL.hostname 对 IPv6 会保留方括号（如 [::1]），比较前去掉。
    const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}
export function loadConfig(env) {
    const errors = [];
    const port = (key, fallback) => {
        const raw = env[key];
        if (raw === undefined || raw.trim() === '')
            return fallback;
        const n = Number(raw);
        // 0 表示由操作系统分配端口（测试用），其余必须在合法端口范围内。
        if (!Number.isInteger(n) || n < 0 || n > 65535) {
            errors.push(`配置 ${key} 必须是 0-65535 之间的整数，当前为 "${raw}"`);
            return fallback;
        }
        return n;
    };
    /** 正整数配置项。min 为下界（含）。 */
    const positiveInt = (key, fallback, min) => {
        const raw = env[key];
        if (raw === undefined || raw.trim() === '')
            return fallback;
        const n = Number(raw);
        if (!Number.isInteger(n) || n < min) {
            errors.push(`配置 ${key} 必须是不小于 ${min} 的整数，当前为 "${raw}"`);
            return fallback;
        }
        return n;
    };
    const optional = (key) => {
        const raw = env[key];
        if (raw === undefined || raw.trim() === '')
            return undefined;
        return raw.trim();
    };
    /**
     * 与 optional 相同，但保留原始空白。
     * 密码可能以空格开头/结尾，不能在这里 trim；账号在 auth 模块里单独 trim。
     */
    const optionalRaw = (key) => {
        const raw = env[key];
        if (raw === undefined || raw === '')
            return undefined;
        return raw;
    };
    /**
     * 校验并规范化 HTTP 基址：只保留 origin + pathname，不允许账号、查询串、
     * 片段；明文 http 只允许回环地址，避免会话 Cookie / 密码明文过网。
     */
    const httpBaseUrl = (key, raw) => {
        try {
            const parsed = new URL(raw);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                throw new Error('unsupported protocol');
            }
            if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
                errors.push(`配置 ${key} 使用明文 http 时只允许回环地址（127.0.0.1 / localhost / ::1），其余必须用 https`);
            }
            if (parsed.username !== '' ||
                parsed.password !== '' ||
                parsed.search !== '' ||
                parsed.hash !== '') {
                errors.push(`配置 ${key} 不能包含账号、查询串或片段，只填 scheme + host + 可选路径`);
            }
            return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
        }
        catch {
            errors.push(`配置 ${key} 不是合法的 http(s) URL，当前为 "${raw}"`);
            return raw.replace(/\/+$/, '');
        }
    };
    const httpPort = port('HTTP_PORT', DEFAULT_HTTP_PORT);
    // 面板默认只监听回环地址：不配置就绝不暴露到局域网。
    const httpHost = optional('HTTP_HOST') ?? DEFAULT_HTTP_HOST;
    // 外网访问必须显式设口令，否则任何人都能改你的作业。
    const httpPassword = optional('HTTP_PASSWORD') ?? null;
    const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
    if (!loopbackHosts.has(httpHost) && httpPassword === null) {
        errors.push(`配置 HTTP_HOST=${httpHost} 不是回环地址，必须同时设置 HTTP_PASSWORD，否则面板会对局域网无口令开放`);
    }
    const dataDir = optional('DATA_DIR') ?? DEFAULT_DATA_DIR;
    const timeZone = optional('TZ') ?? DEFAULT_TIME_ZONE;
    if (!isValidTimeZone(timeZone)) {
        errors.push(`配置 TZ 不是合法时区名，当前为 "${timeZone}"`);
    }
    // 学习通是唯一来源：账号密码是产品默认，Cookie 保留为兼容/调试模式。
    // 两者互斥，避免「Cookie 已过期但账号密码可用」时行为取决于实现细节。
    const chaoxingUsername = optional('CHAOXING_USERNAME');
    const chaoxingPassword = optionalRaw('CHAOXING_PASSWORD');
    const chaoxingCookie = optional('CHAOXING_COOKIE');
    const hasUsername = chaoxingUsername !== undefined;
    const hasPassword = chaoxingPassword !== undefined;
    const hasAnyPasswordCredential = hasUsername || hasPassword;
    if (chaoxingPassword !== undefined && chaoxingPassword.trim() === '') {
        errors.push('配置 CHAOXING_PASSWORD 不能只包含空白字符');
    }
    // 连接参数与凭据分开：面板里保存的凭据也要用同一套基址与轮询间隔。
    const chaoxingPollMs = positiveInt('CHAOXING_POLL_MS', DEFAULT_CHAOXING_POLL_MS, MIN_CHAOXING_POLL_MS);
    const chaoxingBaseUrl = httpBaseUrl('CHAOXING_BASE_URL', optional('CHAOXING_BASE_URL') ?? DEFAULT_CHAOXING_BASE_URL);
    const loginBaseUrl = httpBaseUrl('CHAOXING_LOGIN_BASE_URL', optional('CHAOXING_LOGIN_BASE_URL') ?? DEFAULT_CHAOXING_LOGIN_BASE_URL);
    let auth = null;
    if (hasAnyPasswordCredential && chaoxingCookie !== undefined) {
        // 先报冲突，再报缺项：用户已经有一只脚踩在两种模式上时，
        // 先告诉他「只能留一种」比只报「密码没填」更接近真实修复动作。
        errors.push('学习通账号密码与 CHAOXING_COOKIE 只能配置一种');
    }
    else if (hasUsername !== hasPassword) {
        errors.push('学习通账号密码配置不完整，必须同时设置 CHAOXING_USERNAME 和 CHAOXING_PASSWORD');
    }
    else if (chaoxingUsername !== undefined && chaoxingPassword !== undefined) {
        auth = {
            kind: 'password',
            username: chaoxingUsername,
            password: chaoxingPassword,
            fid: optional('CHAOXING_FID') ?? null,
        };
    }
    else if (chaoxingCookie !== undefined) {
        // Cookie 会原样放进 HTTP 头。控制字符（含 CR/LF/NUL）会破坏请求或造成头注入，
        // 统一在这里拒绝，让配置错误在启动时暴露，而不是变成运行时同步失败。
        if (/[\u0000-\u001f\u007f]/.test(chaoxingCookie)) {
            errors.push('配置 CHAOXING_COOKIE 不能包含控制字符（换行、制表符等）');
        }
        auth = { kind: 'cookie', cookie: chaoxingCookie };
    }
    // 没配置凭据不是启动错误：进程要能起来，好让用户在面板里填账号。
    // 真正的「必须配置」由面板首屏的配置引导承担。
    if (errors.length > 0)
        return { config: null, errors };
    return {
        config: {
            httpPort,
            httpHost,
            httpPassword,
            dataDir,
            timeZone,
            chaoxing: {
                auth,
                pollMs: chaoxingPollMs,
                baseUrl: chaoxingBaseUrl,
                loginBaseUrl,
            },
        },
        errors,
    };
}
