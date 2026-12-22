import { firstLetter } from './firstLetter.js';
// An account's avatar: its initial(s) on its colour. Kept out of the store so
// pure UI modules (and tests that mock the store) can draw an account too.

// The colours an account (or a group) can wear: 12 hues in 4 tones, one row per tone, so the
// picker reads as a tonal grid (ColorSwatches draws it 12 or 6 across). The first row is the
// bright tone; the deeper ones carry white initials more strongly.
const HUES = ['rose', 'orange', 'amber', 'lime', 'green', 'teal', 'cyan', 'blue', 'violet', 'fuchsia', 'pink', 'slate'];
const TONES = {
  rose: ['#f43f5e', '#e11d48', '#be123c', '#9f1239'],
  orange: ['#f97316', '#ea580c', '#c2410c', '#9a3412'],
  amber: ['#f59e0b', '#d97706', '#b45309', '#92400e'],
  lime: ['#84cc16', '#65a30d', '#4d7c0f', '#3f6212'],
  green: ['#22c55e', '#16a34a', '#15803d', '#166534'],
  teal: ['#14b8a6', '#0d9488', '#0f766e', '#115e59'],
  cyan: ['#06b6d4', '#0891b2', '#0e7490', '#155e75'],
  blue: ['#3b82f6', '#2563eb', '#1d4ed8', '#1e40af'],
  violet: ['#8b5cf6', '#7c3aed', '#6d28d9', '#5b21b6'],
  fuchsia: ['#d946ef', '#c026d3', '#a21caf', '#86198f'],
  pink: ['#ec4899', '#db2777', '#be185d', '#9d174d'],
  slate: ['#64748b', '#475569', '#334155', '#1e293b'],
};
export const AVATAR_COLORS = [0, 1, 2, 3].flatMap(tone => HUES.map(hue => TONES[hue][tone]));

// An account that never picked a colour wears one hashed from its address over these eight, the
// palette before it grew: a bigger palette must not repaint every such account.
export const HASHED_COLORS = [
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#14b8a6', // teal
  '#06b6d4', // cyan
  '#84cc16', // lime
  '#64748b', // slate
  '#d946ef', // fuchsia
  '#f43f5e', // rose
];

// Deterministic color from email string
export function hashColor(email) {
  let hash = 0;
  for (let i = 0; i < email.length; i++) {
    hash = ((hash << 5) - hash) + email.charCodeAt(i);
    hash |= 0;
  }
  return HASHED_COLORS[Math.abs(hash) % HASHED_COLORS.length];
}

// Get the initial letter(s) for an account avatar
export function getAccountInitial(account, displayName) {
  const name = displayName || account.name;
  if (name) {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) return firstLetter(parts[0]) + firstLetter(parts[1]);
    return firstLetter(name);
  }
  return firstLetter(account.email);
}

// Get avatar color for an account (user override or deterministic)
export function getAccountColor(accountColors, account) {
  return accountColors[account.id] || hashColor(account.email || account.id);
}

// A group's colour: the user's pick, keyed by the lowercased name (names match
// case-insensitively), else one hashed from that name. Own keys only: a group
// named `toString` must not read Object.prototype.
export const groupColorKey = name => String(name ?? '').toLocaleLowerCase();
export function getGroupColor(groupColors, name) {
  const key = groupColorKey(name);
  return (groupColors && Object.hasOwn(groupColors, key) && groupColors[key]) || hashColor(key);
}

// An account's own picture: a small png, jpeg or webp data URL (never a file path), drawn instead
// of the initial. ~160px square pictures are a few KB; the cap leaves room and refuses a raw photo.
export const ACCOUNT_IMAGE_MAX_CHARS = 200 * 1024;
const ACCOUNT_IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;
export function isAccountImage(value) {
  return typeof value === 'string' && value.length <= ACCOUNT_IMAGE_MAX_CHARS && ACCOUNT_IMAGE.test(value);
}

/** `{ [accountId]: data URL }` with every entry that is not an account picture left out. */
export function normalizeAccountImages(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([id, image]) => id && isAccountImage(image)));
}
