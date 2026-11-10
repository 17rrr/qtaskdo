import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  daysInMonth,
  isValidTimeZone,
  offsetMsAt,
  parseIso,
  toIsoWithOffset,
  wallClockAt,
  zonedToInstant,
} from './time.ts';
import { toStorageTime } from './store/index.ts';

const SHANGHAI = 'Asia/Shanghai';

test('上海时区偏移为 +08:00', () => {
  assert.equal(offsetMsAt(new Date('2025-10-27T00:00:00Z'), SHANGHAI), 8 * 3600_000);
});

test('带偏移的 ISO 字符串原样解析为同一瞬时', () => {
  const parsed = parseIso('2025-10-27T15:00:00+08:00', SHANGHAI);
  assert.ok(parsed);
  assert.equal(parsed.toISOString(), '2025-10-27T07:00:00.000Z');
});

test('裸时间按给定时区的墙钟解释', () => {
  const parsed = parseIso('2025-10-27T15:00:00', SHANGHAI);
  assert.ok(parsed);
  assert.equal(parsed.toISOString(), '2025-10-27T07:00:00.000Z');
});

test('只给日期时落在该时区的零点', () => {
  const parsed = parseIso('2025-10-27', SHANGHAI);
  assert.ok(parsed);
  assert.equal(parsed.toISOString(), '2025-10-26T16:00:00.000Z');
});

test('无法解析的时间返回 null 而不是抛异常', () => {
  assert.equal(parseIso('明天下午三点', SHANGHAI), null);
  assert.equal(parseIso('', SHANGHAI), null);
  assert.equal(parseIso('2025-13-01', SHANGHAI), null);
  assert.equal(parseIso('2025-02-30', SHANGHAI), null);
});

test('格式化结果带本时区偏移并可反解析回同一瞬时', () => {
  const instant = new Date('2025-10-27T07:00:00Z');
  const text = toIsoWithOffset(instant, SHANGHAI);
  assert.equal(text, '2025-10-27T15:00:00+08:00');
  const back = parseIso(text, SHANGHAI);
  assert.ok(back);
  assert.equal(back.getTime(), instant.getTime());
});

test('墙钟投影按目标时区而非 UTC', () => {
  const wall = wallClockAt(new Date('2025-10-26T17:30:00Z'), SHANGHAI);
  assert.deepEqual(wall, { year: 2025, month: 10, day: 27, hour: 1, minute: 30 });
});

test('墙钟转瞬时与反向投影自洽', () => {
  const wall = { year: 2025, month: 10, day: 27, hour: 1, minute: 33 };
  const instant = zonedToInstant(wall, SHANGHAI);
  assert.equal(instant.toISOString(), '2025-10-26T17:33:00.000Z');
  assert.deepEqual(wallClockAt(instant, SHANGHAI), wall);
});

test('addDays 跨月与跨年正确', () => {
  assert.deepEqual(addDays({ year: 2025, month: 1, day: 31, hour: 9, minute: 0 }, 1), {
    year: 2025,
    month: 2,
    day: 1,
    hour: 9,
    minute: 0,
  });
  assert.deepEqual(addDays({ year: 2025, month: 12, day: 31, hour: 9, minute: 0 }, 1), {
    year: 2026,
    month: 1,
    day: 1,
    hour: 9,
    minute: 0,
  });
});

test('daysInMonth 处理闰年', () => {
  assert.equal(daysInMonth(2024, 2), 29);
  assert.equal(daysInMonth(2025, 2), 28);
  assert.equal(daysInMonth(2025, 10), 31);
});

test('非法时区被识别出来', () => {
  assert.equal(isValidTimeZone(SHANGHAI), true);
  assert.equal(isValidTimeZone('Not/AZone'), false);
});

test('越界时刻被判为非法，而不是静默滚到次日', () => {
  // Date 会把 24:00 滚成次日 00:00、25:00 滚成次日 01:00 —— 必须拒掉，
  // 否则 AI 编出来的假时间会以「合法」身份入库，绕过 needs_review。
  for (const bad of [
    '2025-10-27T24:00:00',
    '2025-10-27T25:00:00',
    '2025-10-27T24:00:00+08:00',
    '2025-10-27T10:60:00',
    '2025-10-27T10:00:60',
    '2025-10-27T10:00:00+08:00',
  ]) {
    if (bad === '2025-10-27T10:00:00+08:00') {
      assert.ok(parseIso(bad, SHANGHAI), '合法时间应通过');
      continue;
    }
    assert.equal(parseIso(bad, SHANGHAI), null, `${bad} 应判为非法`);
  }
});

test('合法带偏移时间带小数秒也能解析', () => {
  const parsed = parseIso('2025-10-27T15:00:00.500+08:00', SHANGHAI);
  assert.ok(parsed);
  assert.equal(parsed.toISOString(), '2025-10-27T07:00:00.500Z');
});

test('Z 结尾的 UTC 时间必须能解析（库里所有时间戳都是这个格式）', () => {
  // 回归：OFFSET_DATE_TIME 曾只认 `+08:00`，把库里的 `Z` 串全判成非法，
  // 连带让依赖库内时间的展示与排序退回系统时钟。
  const parsed = parseIso('2025-10-27T01:00:00.000Z', SHANGHAI);
  assert.ok(parsed, 'Z 结尾必须合法');
  assert.equal(parsed.toISOString(), '2025-10-27T01:00:00.000Z');

  const noMs = parseIso('2025-10-27T01:00:00Z', SHANGHAI);
  assert.ok(noMs);
  assert.equal(noMs.toISOString(), '2025-10-27T01:00:00.000Z');
});

test('Z 结尾的越界时刻同样被拒绝', () => {
  assert.equal(parseIso('2025-10-27T24:00:00Z', SHANGHAI), null);
  assert.equal(parseIso('2025-02-30T00:00:00Z', SHANGHAI), null);
});

test('toStorageTime 输出定长 UTC 串，可被 parseIso 原样读回', () => {
  const instant = new Date('2025-10-27T07:00:00Z');
  const stored = toStorageTime(instant);
  assert.equal(stored, '2025-10-27T07:00:00.000Z');
  assert.equal(stored.length, 24, '定长是字符串比较成立的前提');
  const back = parseIso(stored, SHANGHAI);
  assert.ok(back);
  assert.equal(back.getTime(), instant.getTime());
});
