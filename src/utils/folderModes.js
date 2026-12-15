import { normalizeSidebarParts } from './sidebarLayouts';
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
 * `pinned` and `smart` filter; every other mode draws all. A folder the user stands in always draws.
 * Smart never hides on missing data: no activity map, or no entry for a folder, counts as active.
 * `parents` adds every listed parent by path, for a flat list (the phone's drawer); a tree passes
 * `parents: false` and lets pruneFolderTree find the parents where it drew them.
 */
export function visibleFolderPaths({ mode, mailboxes, pinned, counts, activity, activePath, now, parents = true } = {}) {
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
  if (parents) {
    for (const path of [...shown]) {
      for (const other of all) if (isParentOf(other, path)) shown.add(other);
    }
  }
  return { shown, hiddenCount: all.size - shown.size };
}

/**
 * What a folded account still draws: its pinned folders, the folder being read and (`parents`, for a
 * flat list) their listed parents.
 * Not Pinned only: Inbox earns no place here unless it is pinned or open. Unknown pins draw nothing.
 */
export function foldedFolderPaths({ mailboxes, pinned, activePath, parents = true } = {}) {
  const list = Array.isArray(mailboxes) ? mailboxes.filter(box => box && typeof box.path === 'string') : [];
  const pins = new Set(Array.isArray(pinned) ? pinned : []);
  const shown = new Set(list.map(box => box.path).filter(path => pins.has(path) || path === activePath));
  if (!parents) return shown;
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

/**
 * `{ [accountId | '__unified']: boolean }`, anything else dropped; at most 500 entries. `true` is a
 * fold, `false` an explicit unfold (what an account tree needs, where an untouched account is folded).
 */
export function normalizeFoldedAccounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw)
    .filter(([id, folded]) => id.length > 0 && id.length <= 200 && typeof folded === 'boolean')
    .slice(-500));
}

/**
 * Where a folder block nobody touched starts: folded, as in the account tree, where All Inboxes
 * (`__unified`) alone starts open. Outside the tree that covers accounts, All Inboxes and groups
 * (`__group:<name>`) alike.
 */
export const foldDefault = (id, mode) => mode !== 'tree' || id !== '__unified';

/** The folder mode a fold is judged in: the settings' pair as the sidebar draws it (a switcher has no tree). */
export const foldModeOf = settings => normalizeSidebarParts(settings?.sidebarAccounts, settings?.sidebarFolders).sidebarFolders;

/** The fold on screen: the saved choice, else the mode's default. */
export const isFoldedAccount = (map, id, mode) => (typeof map?.[id] === 'boolean' ? map[id] : foldDefault(id, mode));

/** `map` with `id` set to `folded`; an unfold is stored only where the mode starts it folded. */
export function withFolded(map, id, folded, mode) {
  const { [id]: _was, ...rest } = map || {};
  if (folded) return normalizeFoldedAccounts({ ...rest, [id]: true });
  return normalizeFoldedAccounts(foldDefault(id, mode) ? { ...rest, [id]: false } : rest);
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

/**
 * The drawn folder tree (buildMailboxTree's nodes: `path`, `children`, `noselect`) without what `keep`
 * leaves out. A node stays when its own path is kept or anything under it stays, so a parent comes
 * from where the tree drew the kept folder (a stand-in parent the server never listed, a Dovecot
 * namespace lifted away, a Gmail folder hoisted out of `[Gmail]`), never from a path prefix. A
 * heading that cannot be opened (`noselect`) and is left with nothing under it goes, even when kept.
 */
export function pruneFolderTree(nodes, keep) {
  const out = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const children = node.children?.length ? pruneFolderTree(node.children, keep) : [];
    if (children.length || (keep?.has(node.path) && !node.noselect)) {
      out.push(children.length === (node.children?.length || 0) && children.every((child, i) => child === node.children[i])
        ? node : { ...node, children });
    }
  }
  return out;
}

/** How many folders a drawn tree holds that can be opened (headings and stand-in parents not counted). */
export function countFolders(nodes) {
  let count = 0;
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node.noselect) count += 1;
    if (node.children?.length) count += countFolders(node.children);
  }
  return count;
}
