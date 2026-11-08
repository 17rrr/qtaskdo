import { daysInMonth, toIsoWithOffset, wallClockAt, zonedToInstant } from '../../time.ts';
import type {
  ChaoxingAssignment,
  ChaoxingParseResult,
  ChaoxingStatus,
} from './types.ts';

/**
 * 解析学习通「我的作业」页面。
 *
 * 采用 `/work/stu-work?ut=s`（移动/旧版页面）：一次返回所有课程的作业，
 * 只需 Cookie，不需要每门课动态生成的 enc 令牌。它是服务端渲染的 HTML，
 * 没有 JSON 接口，所以这里做的是「只认已知结构」的解析：
 *
 * - 只读取 `<li ... goTask ...>` 条目；
 * - 只接受 chaoxing.com 的 https 链接；
 * - 一个条目都认不出来、页面也不像「暂无作业」时，返回 parse 错误，
 *   绝不把「页面改版」伪装成「今天没有作业」。
 *
 * 这不是通用 HTML 解析器。平台改版时应当在这里补 fixture / 修规则，
 * 而不是让上层去猜空数组的含义。
 */

const DEFAULT_BASE_URL = 'https://mooc1.chaoxing.com';

// 只认明确指「作业为空」的文案。`暂无数据` / `无作业` 太宽泛：
// 页面改版后仍可能残留这类通用空态节点，把它们当「今天没作业」会静默漏掉全部作业。
const NO_HOMEWORK_MARKERS = ['暂无作业', '没有作业', '暂无任务', '空空如也'];

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** 解码学习通页面里常见的 HTML 实体；不认识的实体原样保留。 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return isValidCodePoint(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return isValidCodePoint(code) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function isValidCodePoint(code: number): boolean {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff;
}

/** 去标签 + 解实体 + 压成单行。用于标题、状态、截止时间这类短文本。 */
export function cleanHtmlText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]*>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 读开始标签里的属性；支持双引号、单引号与裸值。 */
function readAttribute(tag: string, name: string): string | null {
  const pattern = new RegExp(
    `\\b${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  );
  const match = pattern.exec(tag);
  if (match === null) return null;
  const raw = match[1] ?? match[2] ?? match[3] ?? '';
  const value = decodeHtmlEntities(raw).trim();
  return value === '' ? null : value;
}

/** 取指定标签的文本；classHint 存在时要求 class 里包含它。 */
function textOfElement(
  html: string,
  tagName: string,
  classHint: string | null = null,
): string | null {
  const pattern =
    classHint === null
      ? new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i')
      : new RegExp(
          `<${tagName}\\b[^>]*class\\s*=\\s*["'][^"']*${escapeRegExp(classHint)}[^"']*["'][^>]*>([\\s\\S]*?)<\\/${tagName}>`,
          'i',
        );
  const match = pattern.exec(html);
  if (match === null || match[1] === undefined) return null;
  const text = cleanHtmlText(match[1]);
  return text === '' ? null : text;
}

/**
 * 状态文案 → 统一状态。
 *
 * 顺序很重要：「已批阅」既像已完成也像待批阅，这里按「已完成」优先；
 * 「未提交」不能命中「已提交」。
 */
export function normalizeStatus(label: string): ChaoxingStatus {
  const text = label.trim();
  if (text === '') return 'unknown';
  if (/已截止|已过期|已结束/.test(text)) return 'overdue';
  if (/已完成|已批改|已批阅|已互评|已评价|已通过/.test(text)) return 'completed';
  if (/待批阅|待批改|已提交/.test(text)) return 'submitted';
  if (/未交|未提交|待重做|待互评|待评价|未完成|未开始/.test(text)) return 'pending';
  return 'unknown';
}

/** 只有 pending / unknown 需要用户行动；unknown 保留但会标记待确认。 */
export function isActionable(status: ChaoxingStatus): boolean {
  return status === 'pending' || status === 'unknown';
}

/**
 * 把截止时间文案转成绝对时间。
 *
 * 支持：
 * - 相对：`剩余7天`、`剩余90小时37分钟`、`剩余1天2小时`
 * - 绝对：`2026-11-10 23:59`、`2026年11月10日 23:59`
 * - 缺年份：`11-10 23:59`、`11月10日 23:59`（按当前年份推断，跨年时加一年）
 * - 已截止/已过期 → null
 *
 * 认不出就返回 null。上层会把「有截止文案但解析失败」标成 needsReview，
 * 不猜一个假时间。
 */
export function parseDeadlineLabel(
  label: string | null,
  now: Date,
  timeZone: string,
): string | null {
  if (label === null) return null;

  const text = label.replace(/\u00a0/g, ' ').replace(/：/g, ':').trim();
  if (text === '' || /已截止|已过期|已结束/.test(text)) return null;

  const relative =
    /剩余(?:时间)?\s*:?\s*(?:约)?\s*(?:(\d+)\s*天)?\s*(?:(\d+)\s*(?:小时|时))?\s*(?:(\d+)\s*分(?:钟)?)?/.exec(
      text,
    );
  if (
    relative !== null &&
    (relative[1] !== undefined || relative[2] !== undefined || relative[3] !== undefined)
  ) {
    const days = Number(relative[1] ?? 0);
    const hours = Number(relative[2] ?? 0);
    const minutes = Number(relative[3] ?? 0);
    const deltaMs = ((days * 24 + hours) * 60 + minutes) * 60_000;
    return toIsoWithOffset(new Date(now.getTime() + deltaMs), timeZone);
  }

  const fullDate =
    /(\d{4})\s*[年\-/]\s*(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?\s*(?:T|\s)\s*(\d{1,2}):(\d{2})/.exec(
      text,
    );
  if (fullDate !== null) {
    return toIsoIfValid(
      Number(fullDate[1]),
      Number(fullDate[2]),
      Number(fullDate[3]),
      Number(fullDate[4]),
      Number(fullDate[5]),
      timeZone,
    );
  }

  const monthDay =
    /(?:^|[^\d])(\d{1,2})\s*[月\-/]\s*(\d{1,2})\s*日?\s*(?:T|\s)\s*(\d{1,2}):(\d{2})/.exec(text);
  if (monthDay !== null) {
    const month = Number(monthDay[1]);
    const day = Number(monthDay[2]);
    const hour = Number(monthDay[3]);
    const minute = Number(monthDay[4]);
    if (!isValidWallClock(2000, month, day, hour, minute)) return null;

    const currentYear = wallClockAt(now, timeZone).year;
    let instant = instantIfValid(currentYear, month, day, hour, minute, timeZone);
    if (instant === null) return null;

    // 学习通常把「1 月 5 日」写在没有年份的截止文案里。若按今年算出来
    // 已经比现在早了一个月以上，几乎可以确定是明年的截止时间。
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    if (instant.getTime() < now.getTime() - thirtyDaysMs) {
      instant = instantIfValid(currentYear + 1, month, day, hour, minute, timeZone);
      if (instant === null) return null;
    }
    return toIsoWithOffset(instant, timeZone);
  }

  return null;
}

function isValidWallClock(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): boolean {
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59
  );
}

function instantIfValid(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date | null {
  if (!isValidWallClock(year, month, day, hour, minute)) return null;
  return zonedToInstant({ year, month, day, hour, minute }, timeZone);
}

function toIsoIfValid(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): string | null {
  const instant = instantIfValid(year, month, day, hour, minute, timeZone);
  return instant === null ? null : toIsoWithOffset(instant, timeZone);
}

/** 只接受 chaoxing.com 的 https 链接，避免把 javascript:/外部域写进待办。 */
export function normalizeAssignmentUrl(
  raw: string,
  baseUrl: string = DEFAULT_BASE_URL,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(decodeHtmlEntities(raw), baseUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== 'chaoxing.com' && !host.endsWith('.chaoxing.com')) return null;
  return parsed.toString();
}

/** 从详情页 URL 里取稳定的作业 ID；取不到时退回完整 URL。 */
function externalIdOf(url: URL): string {
  return (
    url.searchParams.get('workId') ??
    url.searchParams.get('workid') ??
    url.searchParams.get('taskrefId') ??
    url.searchParams.get('taskrefid') ??
    url.toString()
  );
}

function findStatusLabel(inner: string): string {
  const direct = textOfElement(inner, 'p', 'status') ?? textOfElement(inner, 'span', 'status');
  if (direct !== null) return direct;

  // 部分版本不带 class="status"，状态只是 div 里的一行文本。
  // 按「先具体、后宽泛」的顺序找，避免「已提交」被「提交」抢先。
  const text = cleanHtmlText(inner);
  const candidates = [
    '未提交',
    '未交',
    '待重做',
    '待互评',
    '待批阅',
    '待批改',
    '已提交',
    '已完成',
    '已批改',
    '已批阅',
    '已互评',
    '已评价',
    '已通过',
    '已截止',
    '已过期',
    '未完成',
    '未开始',
  ];
  return candidates.find((candidate) => text.includes(candidate)) ?? '';
}

interface ParseItemOptions {
  now: Date;
  timeZone: string;
  baseUrl: string;
}

/** 解析单个 `<li>` 条目；结构不完整时写 warning 并返回 null。 */
function parseItem(
  opening: string,
  inner: string,
  options: ParseItemOptions,
  warnings: string[],
): ChaoxingAssignment | null {
  const rawUrl = readAttribute(opening, 'data');
  if (rawUrl === null) {
    warnings.push('跳过一条没有 data 链接的作业');
    return null;
  }
  const normalizedUrl = normalizeAssignmentUrl(rawUrl, options.baseUrl);
  if (normalizedUrl === null) {
    warnings.push(`跳过一条非 chaoxing.com 的作业链接：${rawUrl.slice(0, 80)}`);
    return null;
  }

  const title = textOfElement(inner, 'p', 'overHidden2') ?? textOfElement(inner, 'p');
  if (title === null) {
    warnings.push(`跳过一条没有标题的作业：${normalizedUrl.slice(0, 80)}`);
    return null;
  }

  const url = new URL(normalizedUrl);
  const statusLabel = findStatusLabel(inner);
  let status = normalizeStatus(statusLabel);
  // 已完成作业的图标是绿色 tag；状态文案缺失时用它兜底。
  if (status === 'unknown' && /icon-zy-g/.test(inner)) status = 'completed';

  const courseMatch = /《([^》]+)》/.exec(cleanHtmlText(inner));
  const deadlineLabel =
    textOfElement(inner, 'span', 'fr') ??
    textOfElement(inner, 'div', 'time') ??
    textOfElement(inner, 'p', 'time');

  return {
    externalId: externalIdOf(url),
    title,
    courseName: courseMatch?.[1]?.trim() || null,
    courseId: url.searchParams.get('courseId') ?? url.searchParams.get('courseid'),
    classId:
      url.searchParams.get('classId') ??
      url.searchParams.get('clazzId') ??
      url.searchParams.get('clazzid'),
    statusLabel,
    status,
    dueAt: parseDeadlineLabel(deadlineLabel, options.now, options.timeZone),
    deadlineLabel,
    url: normalizedUrl,
    unread: /redPoint/.test(inner) || /redPoint/.test(opening),
  };
}

/**
 * 解析一页「我的作业」。
 *
 * `now` 与 `timeZone` 只用于把相对截止时间换算成绝对时间；调用方注入它们，
 * 测试里不出现真实时钟。
 */
export function parseHomeworkHtml(
  html: string,
  options: { now: Date; timeZone: string; baseUrl?: string },
): ChaoxingParseResult {
  const itemOptions: ParseItemOptions = {
    now: options.now,
    timeZone: options.timeZone,
    baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
  };
  const assignments: ChaoxingAssignment[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  const itemPattern = /(<li\b[^>]*\bgoTask\b[^>]*>)([\s\S]*?)<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemPattern.exec(html)) !== null) {
    const assignment = parseItem(match[1] ?? '', match[2] ?? '', itemOptions, warnings);
    if (assignment === null || seen.has(assignment.externalId)) continue;
    seen.add(assignment.externalId);
    assignments.push(assignment);
  }

  if (assignments.length > 0) return { ok: true, assignments, warnings };

  const text = cleanHtmlText(html);
  if (NO_HOMEWORK_MARKERS.some((marker) => text.includes(marker))) {
    return { ok: true, assignments: [], warnings };
  }
  return {
    ok: false,
    error: {
      kind: 'parse',
      message: '未识别到作业条目，学习通页面结构可能已变化（或 Cookie 已失效）',
    },
  };
}
