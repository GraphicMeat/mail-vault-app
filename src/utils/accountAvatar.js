// An account's avatar: its initial(s) on its colour. Kept out of the store so
// pure UI modules (and tests that mock the store) can draw an account too.

export const AVATAR_COLORS = [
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
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

// Get the initial letter(s) for an account avatar
export function getAccountInitial(account, displayName) {
  const name = displayName || account.name;
  if (name) {
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return name[0].toUpperCase();
  }
  return (account.email || '?')[0].toUpperCase();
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
