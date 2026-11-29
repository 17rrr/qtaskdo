/**
 * 学习通草稿保存与正式提交的回执。只有明确的成功状态才算平台收件；
 * 明确拒绝与无法确认要区分，否则调用方可能让用户重复提交已经收到的作业。
 */

export type FormStatusResult =
  | { outcome: 'accepted' }
  | { outcome: 'rejected' | 'unknown'; message: string };

export function parseFormStatus(body: string, actionLabel: string): FormStatusResult {
  const text = body.trim();
  if (text === '') {
    return { outcome: 'unknown', message: `学习通未返回${actionLabel}结果，请到网页确认` };
  }
  if (!text.startsWith('{')) {
    return { outcome: 'unknown', message: `学习通未返回可识别的${actionLabel}结果，请到网页确认` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { outcome: 'unknown', message: `学习通返回了无法解析的${actionLabel}结果，请到网页确认` };
  }
  if (typeof parsed !== 'object' || parsed === null || !('status' in parsed)) {
    return { outcome: 'unknown', message: `学习通未返回${actionLabel}状态，请到网页确认` };
  }

  const { status } = parsed;
  if (status === true || status === 'true' || status === 1 || status === '1') {
    return { outcome: 'accepted' };
  }
  if (status === false || status === 'false' || status === 0 || status === '0') {
    const message = 'msg' in parsed && typeof parsed.msg === 'string' ? parsed.msg.trim() : '';
    return {
      outcome: 'rejected',
      message: message === '' ? `学习通拒绝了${actionLabel}` : message,
    };
  }
  return { outcome: 'unknown', message: `学习通返回了无法识别的${actionLabel}状态，请到网页确认` };
}
