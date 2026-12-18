// What a person may change about the sidebar (Customize Sidebar…, Settings > Appearance > Layout):
// which shortcuts it shows, whether they sit above or below the accounts, and whether the bottom
// bar (Focus session and the toolbar) is there.

/** The rows the sidebar can hide, in the order it draws them. */
export const SIDEBAR_SHORTCUTS = ['scheduled', 'insights', 'views', 'notes', 'contacts'];

/** The catalog key that names each shortcut, as its own row does (edit mode, Settings > Layout). */
export const SHORTCUT_LABELS = Object.freeze({
  scheduled: 'scheduled.sidebar.label',
  insights: 'insights.title',
  views: 'views.section',
  notes: 'notes.title',
  contacts: 'contacts.title',
});

/**
 * The other rows that can be hidden: the All Inboxes row, the bottom bar's links (report a bug,
 * refer a friend, Discord, X) and the download progress.
 */
export const SIDEBAR_ITEMS = ['allInboxes', 'links', 'progress', 'version'];

/** The hidden map as stored: every known key, each a boolean; anything else dropped. */
export function normalizeSidebarHidden(value) {
  const saved = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return Object.fromEntries([...SIDEBAR_SHORTCUTS, ...SIDEBAR_ITEMS].map(key => [key, key === 'version' ? saved.version !== false : saved[key] === true]));
}

/**
 * The hidden map a new install starts with: the extra shortcuts and the download progress hidden;
 * All Inboxes and the links shown (the links on a row of their own, the bottom bar being off). An
 * install from before keeps what it had (the settings store's v20 migration fills the old
 * all-shown map).
 */
export const NEW_INSTALL_SIDEBAR_HIDDEN = Object.freeze(normalizeSidebarHidden({
  scheduled: true, insights: true, views: true, notes: true, contacts: true, progress: true, version: true,
}));

/** Where the shortcuts sit: `bottom` (below the accounts) or `top`, the default. */
export const normalizeShortcutsAt = value => (value === 'bottom' ? 'bottom' : 'top');

/** Where the download progress sits: `top` (under the header) or `bottom`, the default (the bottom bar). */
export const normalizeProgressAt = value => (value === 'top' ? 'top' : 'bottom');

/**
 * `fullIds` (every account, in its saved order, hidden ones too) with the shown accounts put back
 * into their own slots in the order `shownIds` gives. A hidden account keeps its place.
 */
export function reorderVisibleAccounts(fullIds, shownIds) {
  const shown = new Set(shownIds);
  const next = [...shownIds];
  return fullIds.map(id => (shown.has(id) ? next.shift() : id));
}

/** `fullIds` with `id` moved one step (`delta` -1 or 1) among the shown accounts `shownIds`. */
export function moveVisibleAccount(fullIds, shownIds, id, delta) {
  const from = shownIds.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= shownIds.length) return [...fullIds];
  const order = [...shownIds];
  [order[from], order[to]] = [order[to], order[from]];
  return reorderVisibleAccounts(fullIds, order);
}
