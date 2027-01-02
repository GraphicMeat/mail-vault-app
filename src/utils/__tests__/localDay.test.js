import { afterEach, expect, it } from 'vitest';
import { localDay, dayStart, dayEnd, dayStartSeconds, dayEndSeconds } from '../localDay';
import { viewDefFromSearch } from '../viewDefFromSearch';

const zone = process.env.TZ;
afterEach(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });

it('names a date by its local calendar day, and a day by its first and last local second', () => {
  expect(localDay(new Date(2025, 0, 5, 23, 59))).toBe('2025-01-05');
  expect(localDay(new Date(2025, 11, 31, 0, 0))).toBe('2025-12-31');
  expect(dayStart('2025-03-09').getTime()).toBe(new Date(2025, 2, 9, 0, 0, 0).getTime());
  expect(dayEnd('2025-03-09').getTime()).toBe(new Date(2025, 2, 9, 23, 59, 59).getTime());
  // Round trip: the day a moment falls on contains it.
  const now = new Date(2025, 9, 26, 12);
  expect(dayStart(localDay(now)) <= now && now <= dayEnd(localDay(now))).toBe(true);
});

it.each([['America/New_York', '-05:00'], ['Asia/Tokyo', '+09:00']])('a searched or saved range covers whole days in %s', (tz, offset) => {
  process.env.TZ = tz;
  const from = Date.parse(`2026-01-01T00:00:00${offset}`) / 1000;
  const to = Date.parse(`2026-01-31T23:59:59${offset}`) / 1000;
  expect([dayStartSeconds('2026-01-01'), dayEndSeconds('2026-01-31')]).toEqual([from, to]);
  expect(viewDefFromSearch('after:2026-01-01 before:2026-02-01')).toMatchObject({ dateFrom: from, dateTo: to });
  expect([dayStartSeconds(null), dayEndSeconds(''), dayStartSeconds('nonsense')]).toEqual([null, null, null]);
});
