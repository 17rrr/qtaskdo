/**
 * AI 答案文本 → 学习通选项/填空的通用格式判断。
 *
 * 手机端草稿与电脑端正式提交使用不同的表单，但「A」「A,C」「对/错」
 * 这些答案写法是同一套。这里只做纯文本解析，不碰任何 HTML 或请求。
 */

export const TRUE_OPTION_VALUES = new Set(['true', '1', '对', '正确', '是', '√']);
export const FALSE_OPTION_VALUES = new Set(['false', '0', '错', '错误', '否', '×', 'x']);

/** 单选题答案应为单个选项字母；允许「选 A」「A. ...」等模型常见写法。 */
export function singleChoiceLetter(answer: string): string | null {
  const explicit = /选\s*([A-Z])/i.exec(answer);
  if (explicit?.[1] !== undefined) return explicit[1].toUpperCase();
  const match = /^\s*([A-Z])(?:\b|[.、．:：\s])/i.exec(answer);
  return match?.[1] === undefined ? null : match[1].toUpperCase();
}

/**
 * 多选答案里的所有选项字母，去重并排序。
 *
 * 支持 `AC`、`A,C`、`A、C`、`A和C`、换行分隔的 `A. 甲\nB. 乙`。
 * 不能只取第一段连续字母：`A和C` 会被截成 `A`，正式提交就会漏选。
 */
export function multipleChoiceLetters(answer: string): string[] {
  // 括号里通常是解释（「A,C（B不对）」），不能把解释里的字母当成选项。
  const upper = answer.toUpperCase().replace(/[（(][^）)]*[）)]/g, ' ');

  // 先找被分隔符包围的单个字母：A、C / A,C / A和C / A. 甲\nB. 乙 / 选A。
  // 用「非字母数字」作边界，中文连接词和标点都能命中，同时不会把
  // ALPHA 这类单词拆成 A/L/P/H/A。
  const letters = new Set<string>();
  for (const match of upper.matchAll(/(?:^|[^A-Z0-9])([A-Z])(?=$|[^A-Z0-9])/g)) {
    if (match[1] !== undefined) letters.add(match[1]);
  }
  if (letters.size > 0) return [...letters].sort();

  // 没有分隔符时再接受连续的选项字母：AC、ABCD。
  const run = /\b([A-Z]{2,6})\b/.exec(upper);
  return run?.[1] === undefined ? [] : [...new Set(run[1].split(''))].sort();
}

export function trueFalsePolarity(answer: string): 'positive' | 'negative' | null {
  if (/^(对|正确|是|true|t|√)$/i.test(answer)) return 'positive';
  if (/^(错|错误|否|false|f|×|x)$/i.test(answer)) return 'negative';
  return null;
}

/** 多空填空按换行/分号分段；单空填空由调用方直接使用整段答案。 */
export function splitBlankAnswer(answer: string): string[] {
  return answer
    .split(/\n|；|;/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}
