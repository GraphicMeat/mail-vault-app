// How a row of a list that spans accounts (All Inboxes, a view, a search from
// them) shows which account holds it. Three marks, each on or off:
//   tint     the row's ground washed in the account's colour
//   bar      a thin bar in that colour down the row's left edge
//   sidebar  the account (or its collapsed group) lit in the sidebar while
//            the row is pointed at; desktop only, a phone has no pointer
// Shared by desktop (settingsStore `accountRowMarks`) and the phone (prefs).

export const ACCOUNT_ROW_MARKS = Object.freeze(['tint', 'bar', 'sidebar']);

/** A new install: the rows tinted. */
export const DEFAULT_ACCOUNT_ROW_MARKS = Object.freeze({ tint: true, bar: false, sidebar: false });

/** What every install had before the choice: the sidebar light alone. */
export const LEGACY_ACCOUNT_ROW_MARKS = Object.freeze({ tint: false, bar: false, sidebar: true });

/** `value` as the three switches; anything but an object is `fallback`. A mark not saved `true` is off. */
export function normalizeAccountRowMarks(value, fallback = DEFAULT_ACCOUNT_ROW_MARKS) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : fallback;
  return Object.fromEntries(ACCOUNT_ROW_MARKS.map(mark => [mark, source?.[mark] === true]));
}
