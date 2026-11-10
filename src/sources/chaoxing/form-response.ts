/**
 * 学习通写操作（草稿保存 / 正式提交）的应答判定。
 *
 * 同一族接口出现过 `status: true | 'true' | 1` 等多种写法。写操作不能因为
 * 「没看到 false」就告诉用户成功：空响应、HTML 错误页、无法识别的 JSON
 * 一律按失败处理。
 */

export type FormStatusResult = { ok: true } | { ok: false; message: string };

export function parseFormStatus(body: string, actionLabel: string): FormStatusResult {
  const text = body.trim();
  if (text === '') {
    return { ok: false, message: `学习通未返回${actionLabel}结果，请到网页确认` };
  }
  if (!text.startsWith('{')) {
    return { ok: false, message: `学习通未返回可识别的${actionLabel}结果，请到网页确认` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: `学习通返回了无法解析的${actionLabel}结果，请到网页确认` };
  }
  if (typeof parsed !== 'object' || parsed === null || !('status' in parsed)) {
    return { ok: false, message: `学习通未返回${actionLabel}状态，请到网页确认` };
  }

  const status = (parsed as { status: unknown }).status;
  if (status === true || status === 'true' || status === 1 || status === '1') {
    return { ok: true };
  }
  if (status === false || status === 'false' || status === 0 || status === '0') {
    const message =
      'msg' in parsed && typeof (parsed as { msg: unknown }).msg === 'string'
        ? (parsed as { msg: string }).msg.trim()
        : '';
    return {
      ok: false,
      message: message === '' ? `学习通拒绝了${actionLabel}` : message,
    };
  }
  return { ok: false, message: `学习通返回了无法识别的${actionLabel}状态，请到网页确认` };
}
