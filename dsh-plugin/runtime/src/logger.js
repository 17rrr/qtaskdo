/** 把文本压成单行，避免一条日志跨多行破坏日志结构 */
function oneLine(text) {
    return text.replace(/\s+/g, ' ').trim();
}
export function createLogger(write) {
    return {
        error(message) {
            write(`[ERROR] ${oneLine(message)}`);
        },
        info(message) {
            write(`[INFO] ${oneLine(message)}`);
        },
    };
}
