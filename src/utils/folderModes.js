// Which of an account's folders the sidebar draws for the Pinned only and Smart folder modes, the
// Tabs chip row's contents, and the cleanup of the per-device fold and pin state. Pure: the settings
// store, the sidebar, the phone drawer and the daemon-fed activity map meet here without importing
// each other.

/** Smart keeps a folder whose newest message is at most this old: 7 days, by message date. */
export const SMART_WINDOW_MS = 7 * 24 * 3600 * 1000;

/** Folders no mode may hide. */
export const isAlwaysShown = node => !!node
  && (String(node.path ?? '').toLowerCase() === 'inbox' || node.specialUse === '\\Inbox');

const SYSTEM_TABS = ['\\Sent', '\\Drafts', '\\Archive', '\\Junk', '\\Trash'];
const SEPARATORS = ['/', '.'];

const isParentOf = (parent, child) => child.length > parent.length && child.startsWith(parent)
  && SEPARATORS.includes(child[parent.length]);

/**
 * The folder paths a mode draws and how many it leaves behind its "more folders" row.
 * `pinned` and `smart` filter; every other mode draws all. A folder the user stands in and the
 * parents of every drawn folder always draw. Smart never hides on missing data: no activity map,
 * or no entry for a folder, counts as active.
 */
export function visibleFolderPaths({ mode, mailboxes, pinned, counts, activity, activePath, now } = {}) {
  const list = Array.isArray(mailboxes) ? mailboxes.filter(box => box && typeof box.path === 'string') : [];
  const all = new Set(list.map(box => box.path));
  if (mode !== 'pinned' && mode !== 'smart') return { shown: all, hiddenCount: 0 };

  const pins = new Set(Array.isArray(pinned) ? pinned : []);
  const stamp = Number.isFinite(now) ? now : Date.now();
  const shown = new Set();
  for (const box of list) {
    const { path } = box;
    let keep = isAlwaysShown(box) || pins.has(path) || path === activePath;
    if (!keep && mode === 'smart') {
      const newest = activity ? activity[path] : undefined;
      keep = (counts?.[path]?.unseen || 0) > 0
        || typeof newest !== 'number' || !Number.isFinite(newest)
        || stamp - newest <= SMART_WINDOW_MS;
    }
    if (keep) shown.add(path);
  }
  for (const path of [...shown]) {
    for (const other of all) if (isParentOf(other, path)) shown.add(other);
  }
  return { shown, hiddenCount: all.size - shown.size };
}

/**
 * What a folded account still draws: its pinned folders, the folder being read and their parents.
 * Not Pinned only: Inbox earns no place here unless it is pinned or open. Unknown pins draw nothing.
 */
export function foldedFolderPaths({ mailboxes, pinned, activePath } = {}) {
  const list = Array.isArray(mailboxes) ? mailboxes.filter(box => box && typeof box.path === 'string') : [];
  const pins = new Set(Array.isArray(pinned) ? pinned : []);
  const shown = new Set(list.map(box => box.path).filter(path => pins.has(path) || path === activePath));
  for (const path of [...shown]) {
    for (const box of list) if (isParentOf(box.path, path)) shown.add(box.path);
  }
  return shown;
}

/** The Tabs chip row: Inbox, the pinned folders in pin order, then the system folders that exist. */
export function tabFolders({ mailboxes, pinned } = {}) {
  const list = Array.isArray(mailboxes) ? mailboxes.filter(box => box && typeof box.path === 'string') : [];
  const out = [];
  const seen = new Set();
  const add = box => {
    if (box && !seen.has(box.path)) { seen.add(box.path); out.push(box); }
  };
  add(list.find(isAlwaysShown));
  for (const path of Array.isArray(pinned) ? pinned : []) add(list.find(box => box.path === path));
  for (const use of SYSTEM_TABS) add(list.find(box => box.specialUse === use));
  return out;
}

/** `{ [accountId | '__unified']: true }`, anything else dropped; at most 500 entries. */
export function normalizeFoldedAccounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw)
    .filter(([id, folded]) => id.length > 0 && id.length <= 200 && folded === true)
    .slice(-500));
}

/** `{ [accountId]: string[] }` of distinct non-empty paths; empty lists dropped. */
export function normalizePinnedFolders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [id, paths] of Object.entries(raw)) {
    if (!id || id.length > 200 || !Array.isArray(paths)) continue;
    const clean = [...new Set(paths.filter(path => typeof path === 'string' && path.length > 0 && path.length <= 1000))].slice(0, 200);
    if (clean.length) out[id] = clean;
  }
  return Object.fromEntries(Object.entries(out).slice(-500));
}
