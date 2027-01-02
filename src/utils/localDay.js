// Date controls use local calendar days ('YYYY-MM-DD'). Comparing day strings keeps both
// endpoints of a range inclusive, across daylight saving changes too.
const two = (n) => String(n).padStart(2, '0');

/** The local calendar day `date` falls on. */
export function localDay(date) {
  return [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join('-');
}

/** The first local second of `day`. */
export const dayStart = (day) => new Date(day + 'T00:00:00');

/** The last local second of `day`. */
export const dayEnd = (day) => new Date(day + 'T23:59:59');

const unixSeconds = (date) => (Number.isNaN(date.getTime()) ? null : Math.floor(date.getTime() / 1000));

/** The bounds of a range of days in unix seconds, as searches and views send them; null for no day. */
export const dayStartSeconds = (day) => (day ? unixSeconds(dayStart(day)) : null);
export const dayEndSeconds = (day) => (day ? unixSeconds(dayEnd(day)) : null);
