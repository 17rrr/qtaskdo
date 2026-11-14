/**
 * 同一道学习通作业的写操作互斥锁。
 *
 * 草稿保存会走多页 GET + 多次 POST，正式提交是一次 POST；两者如果并发，
 * 后完成的草稿可能覆盖刚提交的作业。草稿服务和提交服务共用同一个锁，
 * 而不是各自维护 inFlight 集合。
 */
export function createSubmissionLock() {
    const active = new Set();
    return {
        tryAcquire(assignmentId) {
            if (active.has(assignmentId))
                return false;
            active.add(assignmentId);
            return true;
        },
        release(assignmentId) {
            active.delete(assignmentId);
        },
    };
}
