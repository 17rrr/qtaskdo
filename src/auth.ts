/**
 * 常数时间的 token 比较。
 *
 * 为什么单独提取：OneBot 接入（校验 NapCat 的 AccessToken）与面板（校验访问口令）
 * 需要完全相同的语义 —— 「接受 Bearer 前缀也可接受裸 token，比较过程不因首个不同字节而提前返回」。
 * 两处各写一遍会随时间分叉：一处补了 trim、另一处没补，就会留下一个只在某条路径上成立的漏洞。
 *
 * 实现取舍（诚实说明边界）：
 * - 等长时用异或累加遍历完整长度，耗时与「第几个字节开始不同」无关，这是本函数真正提供的保证。
 * - **长度不等时直接返回 false**。不试图用空循环把耗时抹平：JS 引擎会消掉无副作用的循环，
 *   那种写法只是看起来常数时间，实际既不可靠又误导读者。
 * - 长度差异会通过响应时间暴露 token 长度；对「与 NapCat 共享的长随机串」和
 *   「回环地址下的人工口令」来说，这点信息不值得用不可靠的手法去掩盖。
 */
export function hashCode(provided: string, expected: string): boolean {
  if (provided.length !== expected.length) return false;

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
 *
 * 取不到内容一律返回 null（而不是空串）：空串会在「口令为空」的边界上
 * 与 hashCode('', '') 组合出 true，让一个残缺的头通过校验。
 */
export function extractToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (trimmed === '') return null;

  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  if (match !== null && match[1] !== undefined) {
    const token = match[1].trim();
    return token === '' ? null : token;
  }

  // 裸 token 形式。但 "Bearer"（后面什么都没有）不能当成 token ——
  // trim 之后它就是个普通字符串，会一路通过比较、甚至在空口令时返回 true。
  if (/^Bearer$/i.test(trimmed)) return null;
  return trimmed;
}
