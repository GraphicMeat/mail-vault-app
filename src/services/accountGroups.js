export function normalizeGroupName(raw) {
  return String(raw ?? '').trim().replace(/\s+/g, ' ').slice(0, 40).trim() || null;
}

export function resolveGroupName(raw, existingNames) {
  const name = normalizeGroupName(raw);
  if (!name) return null;
  return existingNames.find(existing => existing.toLocaleLowerCase() === name.toLocaleLowerCase()) || name;
}

export function groupNames(accountGroups) {
  const names = new Map();
  for (const value of Object.values(accountGroups)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const key = value.toLocaleLowerCase();
    if (names.has(key)) names.get(key).count++;
    else names.set(key, { name: value, count: 1 });
  }
  return [...names.values()];
}

/** Every group the user has: those with members plus registered empty ones (count 0), one per name
 *  whatever its case. */
export function allGroups(accountGroups, accountGroupList) {
  const groups = groupNames(accountGroups || {});
  const seen = new Set(groups.map(group => group.name.toLocaleLowerCase()));
  for (const raw of Array.isArray(accountGroupList) ? accountGroupList : []) {
    const name = normalizeGroupName(raw);
    const key = name?.toLocaleLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    groups.push({ name, count: 0 });
  }
  return groups;
}

export function matchGroups(groups, draft) {
  const name = normalizeGroupName(draft);
  const query = name?.toLocaleLowerCase();
  return {
    matches: query ? groups.filter(group => group.name.toLocaleLowerCase().includes(query)) : groups,
    canCreate: !!name && !groups.some(group => group.name.toLocaleLowerCase() === query),
  };
}

export { groupAccounts } from '../utils/groupAccounts';

export function accountsInScope(accounts, { hiddenAccounts = {}, accountGroups = {}, group = null } = {}) {
  return (accounts || []).filter(account => !hiddenAccounts?.[account.id]
    && (group === null || accountGroups?.[account.id] === group));
}

export function groupUnread(accounts, group, { unreadPerAccount = {}, ...scope } = {}) {
  return accountsInScope(accounts, { ...scope, group })
    .reduce((sum, account) => sum + (unreadPerAccount?.[account.id] || 0), 0);
}

// Sidebar group row: 'tinted' (fold arrow, then the inbox glyph in the group colour), 'bubble'
// (fold arrow, then a badge in the group colour) or 'trailing' (badge first, fold arrow last).
export const GROUP_STYLES = ['tinted', 'bubble', 'trailing'];
export const normalizeGroupStyle = style => GROUP_STYLES.includes(style) ? style : 'tinted';

const HEX = /^#[0-9a-f]{6}$/i;
export const isGroupColor = color => typeof color === 'string' && HEX.test(color);

/** `{ [lowercased group name]: '#rrggbb' }`, anything else dropped; at most 100 groups. */
export function normalizeGroupColors(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [name, color] of Object.entries(raw)) {
    const key = normalizeGroupName(name)?.toLocaleLowerCase();
    if (key && name.trim().length <= 40 && isGroupColor(color)) out[key] = color.toLowerCase();
  }
  return Object.fromEntries(Object.entries(out).slice(-100));
}

const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** A group icon: exactly one grapheme, at most 16 UTF-16 units; null for anything else. */
export function normalizeGroupIcon(raw) {
  if (typeof raw !== 'string') return null;
  const icon = raw.trim();
  if (!icon || icon.length > 16) return null;
  if (segmenter) return [...segmenter.segment(icon)].length === 1 ? icon : null;
  return [...icon].length === 1 ? icon : null;
}

/** `{ [lowercased group name]: emoji }`, anything else dropped; at most 100 groups. */
export function normalizeGroupIcons(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    const key = normalizeGroupName(name)?.toLocaleLowerCase();
    const icon = normalizeGroupIcon(value);
    if (key && name.trim().length <= 40 && icon) out[key] = icon;
  }
  return Object.fromEntries(Object.entries(out).slice(-100));
}

/** Registered group names: normalized, one per name whatever its case, at most 100. */
export function normalizeGroupList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const name = typeof item === 'string' ? normalizeGroupName(item) : null;
    const key = name?.toLocaleLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.slice(0, 100);
}
