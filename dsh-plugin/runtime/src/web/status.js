import { toIsoWithOffset } from "../time.js";
const MAX_ERRORS = 20;
export function createStatusTracker(now = () => new Date()) {
    const errors = [];
    let login = { kind: 'unknown' };
    let credentialSource = 'none';
    return {
        recordError(source, message) {
            errors.push({ at: now().toISOString(), source, message });
            // 只保留最近若干条：面板是排障入口，不是日志系统。
            if (errors.length > MAX_ERRORS)
                errors.splice(0, errors.length - MAX_ERRORS);
        },
        recordLogin(state) {
            login = state;
        },
        setCredentialSource(source) {
            credentialSource = source;
        },
        snapshot(options) {
            return {
                recentErrors: [...errors].reverse(),
                credentialSource,
                login,
                now: toIsoWithOffset(now(), options.timeZone),
            };
        },
    };
}
/** 把学习通登录错误映射成面板能读懂的状态。 */
export function loginStateFromError(kind, message, at = new Date()) {
    const stamp = at.toISOString();
    if (kind === 'verification')
        return { kind: 'verification', at: stamp, message };
    if (kind === 'auth')
        return { kind: 'auth', at: stamp, message };
    if (kind === 'network' || kind === 'http')
        return { kind: 'network', at: stamp, message };
    return { kind: 'unknown' };
}
