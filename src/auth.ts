/**
 * 常数时间的 token 比较。
 *
 * 为什么单独提取：OneBot 接入（校验 NapCat 的 AccessToken）与面板（校验访问口令）
 * 需要完全相同的语义 —— 「接受 Bearer 前缀也可接受裸 token，比较过程不因首个不同字节而提前返回」。
 * 两处各写一遍会随时间分叉：一处补了 trim、另一处没补，就会留下一个只在某条路径上成立的漏洞。
 *
 * 用异或累加而不是 `===`：字符串比较在首个不同字符处就短路，
 * 攻击者可以靠响应时间差逐字符猜出密钥。这里遍历完整长度，耗时与匹配位置无关。
 */
export function hashCode(provided: string, expected: string): boolean {
  // 长度不同直接返回，但先做一次固定量的工作，避免长度本身成为可测量的强信号。
  if (provided.length !== expected.length) {
    let sink = 0;
    for (let i = 0; i < expected.length; i += 1) sink |= expected.charCodeAt(i);
    return sink === Number.MIN_VALUE; // 恒为 false，仅为消耗时间
  }

  let diff = 0;
  for (let i = 0; i < provided.length; i += 1) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 从 Authorization 头里取出候选 token。
 * 接受 `Bearer <token>` 与裸 token 两种形式：NapCat 侧两种写法都有人用，
 * 面板前端统一发 Bearer。
 */
export function extractToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (trimmed === '') return null;
  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  return match !== null && match[1] !== undefined ? match[1] : trimmed;
}
