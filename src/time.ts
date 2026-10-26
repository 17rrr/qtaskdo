/**
 * 时区算术工具。
 *
 * 为什么不用 Temporal：本机 Node 26 已内置 Temporal，但当前 TypeScript 尚未为其提供
 * 类型声明（`Cannot find name 'Temporal'`），而 `erasableSyntaxOnly` 下也无法用
 * `declare global` 安全补声明。用 `Intl.DateTimeFormat` 自己做一层换算，代价很小且类型完整。
 *
 * 约定：全项目对外一律用带偏移的 ISO8601 字符串（如 `2025-10-27T01:33:20+08:00`），
 * 语义等价于瞬时时间；展示时才按目标时区渲染。
 */

/** 一个墙钟时间点：在某个时区里「看到」的年月日时分 */
export interface WallClock {
  year: number;
  /** 1-12 */
  month: number;
  /** 1-31 */
  day: number;
  /** 0-23 */
  hour: number;
  minute: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached !== undefined) return cached;
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  formatterCache.set(timeZone, created);
  return created;
}

/** 校验时区名是否被运行时接受，供配置校验使用。 */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** 把瞬时时间投影到指定时区的墙钟时间。 */
export function wallClockAt(instant: Date, timeZone: string): WallClock {
  const parts = formatter(timeZone).formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const found = parts.find((p) => p.type === type);
    return found === undefined ? 0 : Number(found.value);
  };
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
  };
}

/** 指定时区在某一瞬间相对 UTC 的偏移毫秒数（东八区为 +28800000）。 */
export function offsetMsAt(instant: Date, timeZone: string): number {
  const wall = wallClockAt(instant, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  // 墙钟按分钟精度取值，因此瞬时时间也先截到分钟再比较，避免秒/毫秒造成假偏移。
  const truncated = Math.floor(instant.getTime() / 60000) * 60000;
  return asUtc - truncated;
}

/**
 * 把某时区的墙钟时间换算成瞬时时间。
 * 落进夏令时空档或重叠时按最接近的合法时刻处理；本项目默认时区无夏令时，属边界兜底。
 */
export function zonedToInstant(wall: WallClock, timeZone: string): Date {
  const guess = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const firstOffset = offsetMsAt(new Date(guess), timeZone);
  const candidate = new Date(guess - firstOffset);
  // 用候选时刻的偏移再校正一次，处理跨 DST 边界的偏差。
  const secondOffset = offsetMsAt(candidate, timeZone);
  if (secondOffset === firstOffset) return candidate;
  return new Date(guess - secondOffset);
}

const ISO_WITH_OFFSET = /([+-](\d{2}):(\d{2})|Z)$/i;

/**
 * 带偏移的日期时间：`2025-10-27T15:00:00+08:00`、`2025-10-27T07:00:00Z`、
 * `2025-10-27T07:00:00.500Z` 都算合法。`Z` 必须与 `+08:00` 同等对待 ——
 * 库里所有时间戳都是 `Z` 结尾，只认 `+08:00` 会把它们全判成非法。
 */
const OFFSET_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[+-]\d{2}:\d{2}|Z)$/i;

/** 把瞬时时间格式化为带偏移的 ISO8601 字符串，偏移取自指定时区。 */
export function toIsoWithOffset(instant: Date, timeZone: string): string {
  const offsetMs = offsetMsAt(instant, timeZone);
  const sign = offsetMs < 0 ? '-' : '+';
  const absMinutes = Math.round(Math.abs(offsetMs) / 60000);
  const hours = String(Math.floor(absMinutes / 60)).padStart(2, '0');
  const minutes = String(absMinutes % 60).padStart(2, '0');
  const local = new Date(instant.getTime() + offsetMs);
  const base = local.toISOString().slice(0, 19);
  return `${base}${sign}${hours}:${minutes}`;
}

/**
 * 解析 ISO8601 时间字符串。
 * 无偏移的裸时间按 `defaultTimeZone` 解释（例如 AI 返回 `2025-10-27T15:00:00`）。
 * 无法解析返回 null —— 调用方据此把该字段置空，而不是录进一个假时间。
 */
export function parseIso(value: string, defaultTimeZone: string): Date | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;

  const withOffset = ISO_WITH_OFFSET.exec(trimmed);
  if (withOffset !== null) {
    // 与裸时间分支同一口径：Date 会静默把 24:00 / 13 月滚成别的时刻，
    // 这里先按字段校验，越界一律判非法，避免「编出来的时间」蒙混过关。
    const fields = OFFSET_DATE_TIME.exec(trimmed);
    if (fields === null) return null;
    const year = Number(fields[1]);
    const month = Number(fields[2]);
    const day = Number(fields[3]);
    const hour = Number(fields[4]);
    const minute = Number(fields[5]);
    const second = Number(fields[6] ?? '0');
    if (!isValidCalendarDate(year, month, day)) return null;
    if (hour > 23 || minute > 59 || second > 59) return null;

    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  // 裸时间：按给定时区的墙钟解释。
  const naive = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
  if (naive !== null) {
    const [year, month, day, hour, minute, second] = [
      Number(naive[1]),
      Number(naive[2]),
      Number(naive[3]),
      Number(naive[4]),
      Number(naive[5]),
      Number(naive[6] ?? '0'),
    ];
    if (!isValidCalendarDate(year, month, day)) return null;
    // 24:00 与 25:00 这类越界时刻必须拒掉：Date.UTC 会把它们静默滚到次日，
    // 结果是「AI 编了个时间」却看起来合法，白白绕过 needs_review 标记。
    if (hour > 23 || minute > 59 || second > 59) return null;
    const instant = zonedToInstant({ year, month, day, hour, minute }, defaultTimeZone);
    return new Date(instant.getTime() + second * 1000);
  }

  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly !== null) {
    const [year, month, day] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    if (!isValidCalendarDate(year, month, day)) return null;
    return zonedToInstant({ year, month, day, hour: 0, minute: 0 }, defaultTimeZone);
  }

  return null;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12) return false;
  if (day < 1) return false;
  return day <= daysInMonth(year, month);
}

/** 指定年月的天数，处理闰年。 */
export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 在给定墙钟上加减天数，返回新的墙钟。 */
export function addDays(wall: WallClock, days: number): WallClock {
  const shifted = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + days, wall.hour, wall.minute));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: wall.hour,
    minute: wall.minute,
  };
}
