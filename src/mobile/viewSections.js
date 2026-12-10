// A saved view's Presentation on the phone (ViewResults.jsx), as desktop's view shows it: its rows
// under headings by sender or by month (`def.group`), and the month timeline (`def.showTimeline`).
// The rows are the pages loaded so far, newest first: a section stands where its newest row
// stands, so later pages only add rows to sections or sections after them. A grouping the phone's
// rows carry nothing for (a custom field) shows one section, as no grouping does.
import { getMobileLocale } from './i18n.js';
import { displayText } from '../utils/bidiText.js';

const monthKey = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};
const monthOf = (key) => {
  const [y, m] = key.split('-').map(Number);
  return new Date(y, m - 1, 1);
};
const senderKey = (row) => String(row.fromAddress || row.fromName || '').toLowerCase();
const senderName = (row) => displayText(row.fromName, '') || displayText(row.fromAddress, '') || '';

/** The months `rows` span, newest first: `[{ key: 'yyyy-mm', label: 'Dec 2026' }]`. */
export function viewMonths(rows, locale = getMobileLocale()) {
  const fmt = new Intl.DateTimeFormat(locale, { month: 'short', year: 'numeric' });
  const keys = [...new Set((rows || []).filter((r) => Number.isFinite(r.dateMs)).map((r) => monthKey(r.dateMs)))];
  return keys.sort().reverse().map((key) => ({ key, label: fmt.format(monthOf(key)) }));
}

/**
 * `rows` in sections by `group` (`sender`, `date`, else none): `[{ key, label, rows }]`, in the
 * order each section's first row comes. No grouping is one section with no label.
 */
export function viewSections(rows, group, locale = getMobileLocale()) {
  const list = rows || [];
  let keyOf;
  let labelOf;
  if (group === 'sender') {
    keyOf = senderKey;
    labelOf = senderName;
  } else if (group === 'date') {
    const fmt = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' });
    keyOf = (r) => (Number.isFinite(r.dateMs) ? monthKey(r.dateMs) : 'unknown');
    labelOf = (r) => (Number.isFinite(r.dateMs) ? fmt.format(monthOf(monthKey(r.dateMs))) : '');
  } else {
    return [{ key: 'all', label: null, rows: list }];
  }
  const sections = new Map();
  for (const row of list) {
    const key = keyOf(row);
    if (!sections.has(key)) sections.set(key, { key, label: labelOf(row), rows: [] });
    sections.get(key).rows.push(row);
  }
  return [...sections.values()];
}
