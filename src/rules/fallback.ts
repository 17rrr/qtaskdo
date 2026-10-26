import type { ExtractedTodo } from '../ai/validate.ts';
import type { IncomingMessage } from '../onebot/normalize.ts';
import type { TodoPriority } from '../domain.ts';
import {
  addDays,
  daysInMonth,
  parseIso,
  toIsoWithOffset,
  wallClockAt,
  zonedToInstant,
  type WallClock,
} from '../time.ts';

/**
 * 规则兜底：AI 不可用或彻底失败时的降级路径。
 *
 * 目标不是「猜得准」，而是「不丢信息」：所有产出一律标记 needsReview，
 * 让号主在面板上复核。宁可多一条待确认，也不要静默丢掉别人交代的事。
 */

/** 出现这些词的句子更可能是交代任务 */
const ACTION_HINTS = [
  '交',
  '提交',
  '回复',
  '发',
  '确认',
  '准备',
  '整理',
  '填',
  '写',
  '干',
  '做',
  '带',
  '参加',
  '开会',
  '记得',
  '别忘',
  '帮',
  '催',
  '处理',
  '看',
  '核',
];

const HIGH_PRIORITY_HINTS = ['急', '尽快', '马上', '立刻', '今天', '截止', '最后', '务必'];
const LOW_PRIORITY_HINTS = ['有空', '方便时', '不急', '顺便'];

const CN_DIGITS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

/** 解析中文数字（支持「十」「十二」「二十」「三十一」这类到 99 的表达） */
export function parseChineseNumber(raw: string): number | null {
  if (raw === '') return null;
  if (/^\d+$/.test(raw)) return Number(raw);

  const tenIndex = raw.indexOf('十');
  if (tenIndex === -1) {
    if (raw.length === 1) {
      const digit = CN_DIGITS[raw];
      return digit === undefined ? null : digit;
    }
    return null;
  }

  const head = raw.slice(0, tenIndex);
  const tail = raw.slice(tenIndex + 1);
  const tens = head === '' ? 1 : CN_DIGITS[head];
  if (tens === undefined) return null;
  if (tail === '') return tens * 10;
  const ones = CN_DIGITS[tail];
  if (ones === undefined) return null;
  return tens * 10 + ones;
}

function priorityOf(text: string): TodoPriority | null {
  if (HIGH_PRIORITY_HINTS.some((hint) => text.includes(hint))) return 'high';
  if (LOW_PRIORITY_HINTS.some((hint) => text.includes(hint))) return 'low';
  return null;
}

/**
 * 从一句话里解析出截止时间。
 * 基准是消息的发送时间（不是当前时间）—— 这就是 spec 要求「以消息发送时间为基准」的原因：
 * 早上说「明天下午三点」，晚上才被抽取，得到的应当还是同一个绝对时间。
 */
export function parseDueAt(text: string, sentAt: Date, timeZone: string): string | null {
  const wall = wallClockAt(sentAt, timeZone);

  // ── 相对日 ────────────────────────────────────────
  // 顺序关键：「大后天」必须先于「后天」判断，否则前者永远被后者抢先命中
  // （「大后天」包含「后天」子串），解析结果会少一天。
  let dayOffset: number | null = null;
  if (/(今天|今日|今晚|今早)/.test(text)) dayOffset = 0;
  else if (/(明天|明日|明早|明晚)/.test(text)) dayOffset = 1;
  else if (/(大后天)/.test(text)) dayOffset = 3;
  else if (/(后天)/.test(text)) dayOffset = 2;

  // ── 周几 ──────────────────────────────────────────
  if (dayOffset === null) {
    const weekMatch = /(?:下下|下|这|本)?(?:周|星期|礼拜)([一二三四五六日天1-7])/.exec(text);
    if (weekMatch !== null && weekMatch[1] !== undefined) {
      const token = weekMatch[1];
      const weekday = /^\d$/.test(token)
        ? Number(token)
        : token === '日' || token === '天'
          ? 7
          : (['一', '二', '三', '四', '五', '六'].indexOf(token) + 1);

      const prefix = weekMatch[0].startsWith('下下') ? 2 : weekMatch[0].startsWith('下') ? 1 : 0;
      const todayIso = new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay();
      // JS 里周日为 0，本项目周一到周日用 1..7
      const todayWeekday = todayIso === 0 ? 7 : todayIso;
      let delta = weekday - todayWeekday;
      if (delta < 0) delta += 7;
      if (prefix === 1 && delta === 0) delta = 7;
      if (prefix === 2) delta += 7;
      dayOffset = delta;
    }
  }

  // ── 月内日期（「15 号」「月底」「月初」）─────────────
  let explicitDay: number | null = null;
  let monthOffset = 0;
  if (dayOffset === null) {
    if (/月底|月末/.test(text)) {
      explicitDay = daysInMonth(wall.year, wall.month);
    } else if (/月初/.test(text)) {
      explicitDay = 1;
    } else {
      const dayMatch = /(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[号日]/.exec(text);
      if (dayMatch !== null && dayMatch[1] !== undefined) {
        const parsed = parseChineseNumber(dayMatch[1]);
        if (parsed !== null && parsed >= 1 && parsed <= 31) {
          explicitDay = parsed;
          // 「5 号」但已过 5 号 → 指下个月
          if (parsed < wall.day) monthOffset = 1;
        }
      }
    }
  }

  // ── 时与分 ────────────────────────────────────────
  let hour: number | null = null;
  let minute = 0;

  const clockMatch = /(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[点時时](?:\s*(\d{1,2}|[一二三四五六七八九十]{1,3})\s*分?)?/.exec(
    text,
  );
  if (clockMatch !== null && clockMatch[1] !== undefined) {
    const parsedHour = parseChineseNumber(clockMatch[1]);
    if (parsedHour !== null && parsedHour >= 0 && parsedHour <= 24) {
      hour = parsedHour === 24 ? 0 : parsedHour;
      if (clockMatch[2] !== undefined) {
        const parsedMinute = parseChineseNumber(clockMatch[2]);
        if (parsedMinute !== null && parsedMinute >= 0 && parsedMinute < 60) minute = parsedMinute;
      }
      // 「下午三点」「晚上八点」需要 +12
      if (/(下午|傍晚|晚上|夜里)/.test(text) && hour < 12) hour += 12;
      if (/(中午)/.test(text) && hour < 11) hour += 12;
      // 「凌晨」「早上」的十二点实际是 0 点
      if (/(凌晨|午夜)/.test(text) && hour === 12) hour = 0;
    }
  }

  // 什么都没解析到 → 没有截止时间
  if (dayOffset === null && explicitDay === null && hour === null) return null;

  // 只有时间没有日期：若已过该时刻，顺延到明天（「三点前交」在下午说通常指明天）
  let target: WallClock;
  if (dayOffset !== null) {
    const base = addDays(wall, dayOffset);
    target = { ...base, hour: hour ?? 23, minute: hour === null ? 59 : minute };
  } else if (explicitDay !== null) {
    const year = monthOffset === 1 && wall.month === 12 ? wall.year + 1 : wall.year;
    const month = monthOffset === 1 ? (wall.month === 12 ? 1 : wall.month + 1) : wall.month;
    target = {
      year,
      month,
      day: Math.min(explicitDay, daysInMonth(year, month)),
      hour: hour ?? 23,
      minute: hour === null ? 59 : minute,
    };
  } else {
    const h = hour ?? 0;
    const passed = h < wall.hour || (h === wall.hour && minute <= wall.minute);
    const base = passed ? addDays(wall, 1) : wall;
    target = { ...base, hour: h, minute };
  }

  return toIsoWithOffset(zonedToInstant(target, timeZone), timeZone);
}

/** 从一句话里提炼一个短标题：去掉时间状语后截断。 */
export function deriveTitle(text: string): string {
  let title = text
    // 相对日
    // 相对日。「大后天」必须排在「后天」前面：JS 的 replace 按交替顺序取首个匹配，
    // 若「后天」在前，「大后天」会被削成「大」，先少一天再残留一个「大」字。
    .replace(/(今天|今日|大后天|后天|明天|明日|今早|明早|今晚|明晚)/g, '')
    // 周几
    .replace(/(下下|下|这|本)?(周|星期|礼拜)[一二三四五六日天1-7]/g, '')
    // 时刻
    .replace(/[一二三四五六七八九十百\d]{1,3}\s*[点時时](?:\s*[一二三四五六七八九十\d]{1,2}\s*分?)?/g, '')
    // 月内日期
    .replace(/(\d{1,2}|[一二三四五六七八九十]{1,3})\s*[号日]/g, '')
    // 时段词：与「三点」分开写，必须单独剥掉，否则标题会残留「下午」
    .replace(/(上午|下午|中午|傍晚|晚上|夜里|凌晨|早上|明早|今晚)/g, '')
    .replace(/月底|月末|月初/g, '')
    .replace(/(之前|以前|截止|为止)/g, '')
    .replace(/[，。、；：！？,\s]+/g, ' ')
    .trim();

  // 剥掉时间状语后常残留结构：
  // 「明天下午三点前把报告交到群里」→ 剥完时间词后是「前把报告交到群里」，
  // 先去掉句首残留的「前」，再去掉「把/将」，顺序不能颠倒。
  title = title.replace(/^(前|以前|之前)+/, '').trim();
  title = title.replace(/^[把将在于到]/, '').trim();
  title = title.replace(/(前|以前|之前)$/, '').trim();
  if (title === '') title = text.trim();
  return title.length > 40 ? `${title.slice(0, 40)}…` : title;
}

/**
 * 规则抽取：从一批消息里产出待办草案。
 * 只挑含动作词或时间表达的消息，其余忽略，避免把闲聊全部变成待办。
 */
export function extractByRules(
  messages: IncomingMessage[],
  options: { timeZone: string; batchStartedAt: string },
): ExtractedTodo[] {
  const todos: ExtractedTodo[] = [];
  // 单条消息时间戳损坏时的兜底参照点：用批次起始时间，而不是系统当前时间。
  // 用系统时钟会让测试结果依赖「跑测试的那一天」，也偏离「以消息时间为基准」的语义。
  const fallback = parseIso(options.batchStartedAt, options.timeZone);

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined) continue;
    const text = message.text.trim();
    if (text === '') continue;

    // 解析不出时退回批次时间而不是 `new Date(非法串)`：
    // 后者得到 Invalid Date，随后 wallClockAt 里的 toISOString() 会抛 RangeError，
    // 异常冒到批处理层会把**整批消息连同其它合法消息一起丢掉** ——
    // 这与「任何一条路径都不会让整批消息静默消失」直接冲突。
    const sentAt = parseIso(message.sentAt, options.timeZone) ?? fallback ?? new Date();
    const dueAt = parseDueAt(text, sentAt, options.timeZone);

    const hasAction = ACTION_HINTS.some((hint) => text.includes(hint));
    // 没有动作词也没有时间表达 → 当闲聊跳过
    if (!hasAction && dueAt === null) continue;

    todos.push({
      title: deriveTitle(text),
      detail: null,
      dueAt,
      priority: priorityOf(text),
      confidence: null,
      sourceMessageIndex: index,
      // 规则产出永远需要人工确认
      needsReview: true,
    });
  }

  return todos;
}
