/** 从模型输出里剥出 JSON 数组。容忍 ```json 围栏与前后多余文字。 */
export function extractJsonArray(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === '') throw new Error('模型返回内容为空');

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced !== null && fenced[1] !== undefined ? fenced[1].trim() : trimmed;

  try {
    return JSON.parse(candidate);
  } catch {
    // 模型偶尔会在数组前后加解释文字，退一步只取最外层方括号内容。
    const start = candidate.indexOf('[');
    const end = candidate.lastIndexOf(']');
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        // 落到下面的统一报错
      }
    }
    throw new Error('模型返回的不是合法 JSON');
  }
}
