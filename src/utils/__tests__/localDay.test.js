import { expect, it } from 'vitest';
import { localDay, dayStart, dayEnd } from '../localDay';

it('names a date by its local calendar day, and a day by its first and last local second', () => {
  expect(localDay(new Date(2025, 0, 5, 23, 59))).toBe('2025-01-05');
  expect(localDay(new Date(2025, 11, 31, 0, 0))).toBe('2025-12-31');
  expect(dayStart('2025-03-09').getTime()).toBe(new Date(2025, 2, 9, 0, 0, 0).getTime());
  expect(dayEnd('2025-03-09').getTime()).toBe(new Date(2025, 2, 9, 23, 59, 59).getTime());
  // Round trip: the day a moment falls on contains it.
  const now = new Date(2025, 9, 26, 12);
  expect(dayStart(localDay(now)) <= now && now <= dayEnd(localDay(now))).toBe(true);
});
