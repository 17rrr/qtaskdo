import { ChaoxingLoginError } from "./auth.js";
import { parseHomeworkHtml } from "./parse.js";
import { importChaoxingAssignments } from "./sync.js";
export function createChaoxingPoller(options) {
    const now = options.now ?? (() => new Date());
    let timer = null;
    let generation = 0;
    let running = null;
    async function doTick(owner) {
        if (owner !== generation)
            return { status: 'cancelled' };
        try {
            const fetched = await options.client.fetchHomeworkHtml();
            // 换账号或关闭时不等网络；旧响应不能再写库、更新登录状态或触发通知。
            if (owner !== generation)
                return { status: 'cancelled' };
            if (!fetched.ok) {
                return fetchFailure(fetched.error);
            }
            const parsed = parseHomeworkHtml(fetched.html, {
                now: now(),
                timeZone: options.timeZone,
                baseUrl: options.baseUrl,
            });
            if (!parsed.ok) {
                options.onError?.(`学习通解析失败：${parsed.error.message}`);
                return { status: 'failed', reason: 'parse' };
            }
            for (const warning of parsed.warnings)
                options.onInfo?.(`学习通：${warning}`);
            const imported = importChaoxingAssignments(parsed.assignments, {
                store: options.store,
                now,
                ...(options.includeOverdue === undefined ? {} : { includeOverdue: options.includeOverdue }),
            });
            options.onInfo?.(`学习通：发现 ${String(parsed.assignments.length)} 条作业，新增 ${String(imported.inserted.length)}，更新 ${String(imported.updated.length)}，跳过 ${String(imported.skipped)}，忽略 ${String(imported.ignored)}`);
            const summary = {
                status: 'success',
                inserted: imported.inserted.length,
                updated: imported.updated.length,
                skipped: imported.skipped,
                ignored: imported.ignored,
            };
            // 回调放在 return 之前：调用方可能在 onSynced 里就要用这轮结果。
            // 回调本身抛错不能算同步失败，否则一个 UI 通知错误会让整轮同步白跑。
            try {
                options.onSynced?.(summary);
            }
            catch (error) {
                options.onError?.(`同步后回调失败：${messageOf(error)}`);
            }
            return summary;
        }
        catch (error) {
            if (owner !== generation)
                return { status: 'cancelled' };
            if (error instanceof ChaoxingLoginError) {
                return fetchFailure(error);
            }
            options.onError?.(`学习通同步异常：${messageOf(error)}`);
            return { status: 'failed', reason: 'internal' };
        }
    }
    /** 把同步/登录失败同时喂给日志与登录状态两条通道。 */
    function fetchFailure(error) {
        options.onError?.(`学习通同步失败：${error.message}`);
        const kind = error.kind;
        if (kind === 'auth' ||
            kind === 'verification' ||
            kind === 'network' ||
            kind === 'http') {
            options.onLoginError?.(kind, error.message);
        }
        return { status: 'failed', reason: kind === 'http' || kind === 'unknown' ? 'upstream' : kind };
    }
    const poller = {
        tick() {
            const owner = generation;
            if (running?.generation === owner)
                return running.result;
            // 同一个客户端先让旧请求退场，但不让它的结果冒充新一轮同步。
            const start = () => doTick(owner);
            const work = running === null ? start() : running.result.then(start, start);
            const result = work.finally(() => {
                if (running?.result === result)
                    running = null;
            });
            running = { generation: owner, result };
            return result;
        },
        start() {
            if (timer !== null)
                return;
            void poller.tick();
            timer = setInterval(() => {
                void poller.tick();
            }, options.intervalMs);
            // 定时器不应阻止进程退出。
            timer.unref();
        },
        stop() {
            generation += 1;
            if (timer !== null) {
                clearInterval(timer);
                timer = null;
            }
        },
    };
    return poller;
}
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
