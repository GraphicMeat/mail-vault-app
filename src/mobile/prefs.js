// The phone's preferences (engine `mobile.prefs.*`, `settings.rs` PREFS) and the pure helpers
// that read them. The defaults are the phone's behaviour before there were preferences, and the
// engine's own defaults: a page that has not read them yet behaves as before. A desktop import
// sets them once (W1a); the user changes them in Settings.

import { applyCustomPalette } from '../utils/customPalette.js';
import { normalizeSidebarParts } from '../utils/sidebarLayouts.js';
import { normalizeProgressAt, normalizeShortcutsAt } from '../utils/sidebarCustomize.js';

export const PREF_DEFAULTS = Object.freeze({
  theme: 'system',
  palette: 'blue',
  // The Custom palette's colours (src/utils/customPalette.js); `{}` is its default colours.
  customPalette: Object.freeze({}),
  markAsReadMode: 'auto',
  markAsReadDelay: 3,
  confirmBeforeDelete: false,
  // What the plain Delete does ('trash' | 'everywhere'), and whether deleting everywhere asks first.
  deleteAction: 'trash',
  confirmDeleteEverywhere: true,
  afterDeleteSelect: 'next',
  swipeLeftAction: 'delete',
  swipeRightAction: 'toggleRead',
  mobileLessonState: '',
  previewTextRecognition: false,
  mailChime: 'Glass',
  sendDelay: 0,
  holdExternalContent: true,
  trackerBlockingEnabled: true,
  dateFormat: 'auto',
  customDateFormat: '',
  timeFormat: 'auto',
  emailViewerTheme: 'system',
  // Link safety (Viewer.jsx): the engine scans links; a flagged one asks before it opens.
  linkSafetyEnabled: true,
  linkSafetyClickConfirm: true,
  // Account pictures from Gravatar (accountImages.js, engine `mobile.gravatar.get`); off: no lookup.
  gravatarEnabled: true,
  // Conversations (desktop's default): the list shows one row per conversation; flat lists every
  // message. The phone opens a conversation on a screen of its own in either threaded mode.
  threadMode: 'expandable',
  threadSortOrder: 'oldest-first',
  // Mail view: the message list, or chat (people, then their conversations: ChatView.jsx).
  viewStyle: 'list',
  // The home screen icon (appIcon.js; the shell switches the OS icon).
  appIcon: 'blue',
  // Compose asks before sending a message that mentions an attachment and carries none.
  attachmentReminder: true,
  // Settings > Search index (SearchIndexSettings.jsx): body words, and attachment text (Premium).
  searchIndexBodies: true,
  searchIndexAttachments: true,
  searchIndexImageText: true,
  searchMailboxConcurrency: 3,
  searchHistoryLimit: 20,
  topFiltersLimit: 20,
  filterHistoryPeriodDays: 30,
  // Local to this device: never taken from an account or settings transfer.
  searchHistory: Object.freeze([]),
  filterUsageHistory: Object.freeze([]),
  emailListGrouping: 'chronological',
  fetchMode: 'keepRecent',
  // Compose's "Templates": `[{name, body}]` (Settings > Mail preferences).
  templates: Object.freeze([]),
  // Hide view mail (HideViewMailSheet.jsx): the picked views' mail leaves the folder lists. A pick
  // of null is desktop's "every view" (its default).
  hideViewMail: false,
  hideViewMailViews: null,
  // Desktop's notes about Premium pinned in the inbox (LifecycleNotes.jsx).
  lifecycleMessages: true,
  // The shared sidebar's account picker, folder presentation and saved view folders.
  sidebarAccounts: 'list',
  sidebarStyle: 'list',
  viewFolderMode: 'fold',
  sidebarFolders: 'shared',
  sidebarHidden: Object.freeze({}),
  // Customize Sidebar (drawer/DrawerCustomize.jsx), desktop's names: the shortcuts above or below
  // the folders, the bottom bar (Focus, the privacy switch), and the accounts' order (their ids).
  sidebarShortcutsAt: 'top',
  sidebarProgressAt: 'bottom',
  sidebarFooter: true,
  accountOrder: Object.freeze([]),
  // Desktop's Explorer (Explorer.jsx): the folder as the list or the Explorer, and how it groups.
  emailListView: 'list',
  explorerGrouping: 'date',
  explorerDateDepth: 'month',
  // Appearance: the page's text size and font (applyLook), list rows (rowHeight, MessageRow.jsx),
  // signatures in a message (mailFrame.js `foldSignatures`), the viewer toolbar (Viewer.jsx).
  textScale: 1,
  appFont: 'instrument-sans',
  listDensity: 'comfortable',
  listPreviewLines: 2,
  // Desktop's account marks on an All Inboxes row (src/utils/accountRowMarks.js): the engine
  // tints a new install's rows and leaves an existing one's as they were (`{}`, none).
  accountRowMarks: Object.freeze({ tint: true, bar: false, sidebar: false }),
  signatureDisplay: 'always-show',
  actionButtonDisplay: 'icon-only',
  // Mail: rows swipe (MessageRow.jsx); a sync on launch and on coming back to the front (store.js
  // `init`, App.jsx); attachments fetched as a message opens (AttachmentChip.jsx); the row after a
  // delete in All Inboxes (afterDeletePick).
  trackpadSwipeEnabled: true,
  refreshOnLaunch: true,
  // Desktop's automatic refresh, minutes (0: never): App.jsx syncs the open folder this often while
  // the app is in front.
  refreshInterval: 0,
  autoDownloadAttachments: false,
  afterDeleteSameAccount: false,
  // Notifications (engine: the background run's `sound` and `badge`, posted by the shell).
  notificationSound: true,
  badgeEnabled: true,
  badgeMode: 'unread',
  // Folder glyph colours (drawer/folderColor.js): `colorful` is one colour per kind of folder,
  // `theme` the one accent; `folderIconColors` maps `<accountId>|<path>` to a colour picked for
  // that folder (hold a folder in the drawer). Desktop's `folderIconStyle` / `folderIconColors`.
  folderIconStyle: 'colorful',
  folderIconColors: Object.freeze({}),
  // Desktop's layout choices the phone draws (Settings > Appearance): message rows on two lines
  // (`compact`) or one (`default`, MessageRow.jsx); the drawer's row spacing (FolderDrawer.jsx); a
  // view's drawer badge (`viewBadge`); an account group's row (drawer/AccountGroups.jsx).
  emailListStyle: 'compact',
  // Where the open message docks on a split screen (layout.js `splitMode`): beside the list
  // (desktop's three-column) or below it (two-column).
  layoutMode: 'three-column',
  sidebarDensity: 'comfortable',
  viewCountMode: 'unread',
  sidebarGroupStyle: 'tinted',
  // The viewer's bar, in order (quickActions.js; Settings > Appearance > Quick actions).
  quickActionsReader: Object.freeze(['toggleRead', 'flag', 'move', 'delete']),
  // The list row's wheel and the selection bar: desktop's `quickActions` object, `{}` until
  // changed or imported (quickActions/config.js puts the phone's defaults under it).
  quickActions: Object.freeze({}),
  // Desktop's account groups, from a desktop import (engine transfer.rs `apply_groups`):
  // `{ list: [{ name, color?, icon?, collapsed? }], members: { <account id>: <group name> } }`.
  accountGroups: Object.freeze({}),
  // Settings > Logs: Standard masks addresses in the engine's log file, Verbose keeps them.
  logVerbosity: 'standard',
  // Settings > AI providers (settings/AiProviders.jsx; the engine's `ai.rs` reads them): off, no endpoint.
  aiEnabled: false,
  aiEndpointUrl: '',
  aiEndpointModel: '',
  aiSkipPreview: false,
  // Settings > Storage > Deleted emails: days the engine's bin keeps a deleted message (bin.rs).
  deletedRetentionDays: 1,
  // Settings shows every page (Advanced) rather than Regular's few (settingsTier.js). The engine
  // answers true for a store from before the setting.
  settingsAdvanced: false,
});

export const THREAD_MODES = ['grouped', 'expandable', 'flat'];
export const THREAD_ORDERS = ['oldest-first', 'newest-first'];

/** Whether the list shows conversations (`threadMode` grouped or expandable). */
export const threadedList = (prefs) => (prefs || PREF_DEFAULTS).threadMode !== 'flat';

/** The messages a list row stands for: a conversation's every message, else its own. */
export const rowUids = (row) => (Array.isArray(row?.threadUids) && row.threadUids.length ? row.threadUids : [row.uid]);

/** What a swipe may do on the phone (the engine's SWIPES). */
export const SWIPE_ACTIONS = ['toggleRead', 'delete', 'flag', 'move', 'none'];
export const THEMES = ['system', 'light', 'dark'];
export const PALETTES = ['indigo', 'graphite', 'teal', 'mono', 'slate', 'stone', 'sage', 'clay', 'blue', 'custom'];
/** Desktop's `TEXT_SCALES` (src/utils/appFont.js; a test keeps them equal). */
export const TEXT_SCALES = [0.9, 1, 1.1, 1.25, 1.5];
/** The phone's text at size 1 next to desktop's: a 20px root, so body text is 17.5px and a row's
 *  date and preview 15px, Apple Mail's default sizes (a phone reads at arm's length). mobile.css
 *  sets the same root for the first paint. */
export const PHONE_TEXT_BASE = 1.25;
const textScale = (p) => PHONE_TEXT_BASE * (TEXT_SCALES.includes(p?.textScale) ? p.textScale : 1);
/**
 * Desktop's bundled `APP_FONTS` (src/utils/appFont.js, copied: that module loads Google fonts
 * through the desktop daemon). Every family ships in styles/fonts.css; the phone fetches none.
 */
export const APP_FONTS = Object.freeze([
  { id: 'system' },
  { id: 'instrument-sans', family: 'Instrument Sans' },
  { id: 'inter', family: 'Inter' },
  { id: 'atkinson', family: 'Atkinson Hyperlegible Next' },
  { id: 'ibm-plex-sans', family: 'IBM Plex Sans' },
  { id: 'source-sans', family: 'Source Sans 3' },
  { id: 'jetbrains-mono', family: 'JetBrains Mono', mono: true },
  { id: 'fira-code', family: 'Fira Code', mono: true },
  { id: 'ibm-plex-mono', family: 'IBM Plex Mono', mono: true },
]);
export const LIST_DENSITIES = ['comfortable', 'compact'];
export const PREVIEW_LINES = [0, 1, 2, 3];
export const SIGNATURE_DISPLAYS = ['smart', 'collapsed', 'always-show', 'always-hide'];
export const ACTION_BUTTON_DISPLAYS = ['icon-only', 'icon-label', 'text-only'];

const SYSTEM_STACK = "system-ui, -apple-system, 'Segoe UI', Roboto, Ubuntu, sans-serif";

/** The CSS font stack of an `APP_FONTS` id, as desktop's `fontStack` builds it. */
export function fontStack(id) {
  const font = APP_FONTS.find((f) => f.id === id) || APP_FONTS.find((f) => f.id === PREF_DEFAULTS.appFont);
  if (!font.family) return SYSTEM_STACK;
  return `'${font.family}', ${font.mono ? 'ui-monospace, monospace' : 'system-ui, sans-serif'}`;
}

/**
 * A list row's height in px (every row the same, so the virtualizer never measures): the sender
 * and subject lines, `listPreviewLines` lines of the message's text, all scaled by `textScale`,
 * and the padding `listDensity` gives, at the phone's base text size (PHONE_TEXT_BASE).
 */
export function rowHeight(prefs) {
  const p = prefs || PREF_DEFAULTS;
  // One-line rows (desktop's `default` message rows): sender, subject and date on one line.
  const single = p.emailListStyle === 'default';
  const lines = single ? 0 : PREVIEW_LINES.includes(p.listPreviewLines) ? p.listPreviewLines : PREF_DEFAULTS.listPreviewLines;
  // The line heights mobile.css gives in rem, at a 16px rem.
  const text = ((single ? 22 : 40) + 18 * lines) * textScale(p);
  return Math.ceil(text) + (p.listDensity === 'compact' ? 10 : 18);
}

/**
 * A view's drawer badge by desktop's `viewCountMode` (SidebarViews.jsx ViewCount): `unread` the
 * unread count (none at zero), `total` every message (none at zero), `both` `unread/total`, or the
 * total alone while nothing is unread. `{ text, unread }` (`unread`: drawn as an unread count), or null.
 */
export function viewBadge(mode, total, unread) {
  const cap = (n) => (n > 99 ? '99+' : String(n));
  const all = Number(total) || 0;
  const fresh = Number(unread) || 0;
  if (mode === 'total' || (mode === 'both' && !fresh)) return all ? { text: cap(all), unread: false } : null;
  if (!fresh) return null;
  return { text: mode === 'both' ? `${cap(fresh)}/${cap(all)}` : cap(fresh), unread: true };
}

/**
 * The theme a message is shown in, as desktop decides it: the email viewer's own choice, else the
 * app's theme, else the system's (`systemLight`).
 */
export function viewerTheme(systemLight, prefs) {
  const own = prefs?.emailViewerTheme;
  if (own === 'light' || own === 'dark') return own;
  const app = prefs?.theme;
  if (app === 'light' || app === 'dark') return app;
  return systemLight ? 'light' : 'dark';
}

// A switcher has no account row to nest folders in. Use the same fallback
// as the shared settings store when restoring an older or imported layout.
export function readSidebarPrefs(reply) {
  return {
    ...normalizeSidebarParts(reply?.sidebarAccounts, reply?.sidebarFolders),
    sidebarStyle: reply?.sidebarStyle === 'tagcloud' ? 'tagcloud' : PREF_DEFAULTS.sidebarStyle,
    sidebarShortcutsAt: normalizeShortcutsAt(reply?.sidebarShortcutsAt),
    sidebarProgressAt: normalizeProgressAt(reply?.sidebarProgressAt),
    viewFolderMode: ['inbox', 'all'].includes(reply?.viewFolderMode) ? reply.viewFolderMode : PREF_DEFAULTS.viewFolderMode,
  };
}

/** The engine's answer over the defaults; a value of the wrong type keeps the default. */
export function readPrefs(reply) {
  const out = { ...PREF_DEFAULTS };
  if (!reply || typeof reply !== 'object') return out;
  for (const key of Object.keys(PREF_DEFAULTS)) {
    const list = Array.isArray(PREF_DEFAULTS[key]);
    if (list ? Array.isArray(reply[key]) : typeof reply[key] === typeof PREF_DEFAULTS[key]) out[key] = reply[key];
  }
  return { ...out, ...readSidebarPrefs(reply) };
}

/**
 * The accounts the switcher, the drawer and All Inboxes list: every one not hidden, in `order`
 * (Customize Sidebar's `accountOrder`, account ids), any account not in it after, as listed.
 */
export function visibleAccounts(accounts, order = []) {
  return orderedAccounts(accounts, order).filter((a) => !a?.hidden);
}

/** Every account (hidden ones too) in `order` (account ids), any not in it after, as listed. */
export function orderedAccounts(accounts, order = []) {
  const list = (accounts || []).filter(Boolean);
  if (!Array.isArray(order) || !order.length) return list;
  const rank = new Map(order.map((id, i) => [id, i]));
  const at = (a) => (rank.has(a.id) ? rank.get(a.id) : order.length);
  return list.map((a, i) => [a, i]).sort(([x, i], [y, j]) => at(x) - at(y) || i - j).map(([a]) => a);
}

/**
 * When opening a message marks it read: `{ now: true }` (auto), `{ afterMs }` (delay) or
 * `{ never: true }` (manual, the toolbar's read button only).
 */
export function markReadPlan(prefs) {
  const p = prefs || PREF_DEFAULTS;
  if (p.markAsReadMode === 'manual') return { never: true };
  if (p.markAsReadMode === 'delay' && p.markAsReadDelay > 0) return { afterMs: p.markAsReadDelay * 1000 };
  return { now: true };
}

/**
 * The row the viewer shows after a delete, by `afterDeleteSelect`: `next` the one below, `previous`
 * the one above (each falling back to the other side, as the desktop does), `none` back to the list.
 * `rowAt(i)` reads the list; `same(row)` is true for the deleted row itself.
 */
export function afterDeleteRow(mode, index, rowAt, same) {
  return afterDeletePick(mode, index, rowAt, same)?.row;
}

/** How far a same-account pick looks past the deleted row, each way. */
const SAME_ACCOUNT_REACH = 200;

/**
 * `afterDeleteRow` with where the row is: `{ row, index }` (`index` in the list as it was, the
 * deleted row still in it), or undefined. With `accountId` (`afterDeleteSameAccount` in a list
 * that spans accounts) the nearest row of that account on the preferred side, else on the other,
 * as desktop prefers it; the list's other rows only when that account has no other row loaded.
 */
export function afterDeletePick(mode, index, rowAt, same, accountId = null) {
  if (mode === 'none' || index < 0) return undefined;
  const ok = (r) => (r && !same(r) ? r : undefined);
  const near = (step, match) => {
    for (let i = index + step, n = 0; i >= 0 && n < SAME_ACCOUNT_REACH; i += step, n++) {
      const r = rowAt(i);
      if (!r) return undefined; // the end of the list, or of what is loaded
      if (ok(r) && match(r)) return { row: r, index: i };
    }
    return undefined;
  };
  const order = mode === 'previous' ? [-1, 1] : [1, -1];
  if (accountId) {
    const mine = (r) => r.accountId === accountId;
    const hit = near(order[0], mine) || near(order[1], mine);
    if (hit) return hit;
  }
  const adjacent = (step) => {
    const i = index + step;
    const r = i >= 0 ? ok(rowAt(i)) : undefined;
    return r ? { row: r, index: i } : undefined;
  };
  return adjacent(order[0]) || adjacent(order[1]);
}

/** A swipe action as the row runs it: `{ kind }` for the store's act, `move`, or null for none. */
export function swipeKind(action, row) {
  switch (action) {
    case 'toggleRead': return row.seen ? 'unseen' : 'seen';
    case 'delete': return 'delete';
    case 'flag': return row.flagged ? 'unflag' : 'flag';
    case 'move': return 'move';
    default: return null;
  }
}

/** HTML to plain text, for a signature in the plain-text compose. */
export function htmlToText(html) {
  if (!html) return '';
  const withBreaks = String(html)
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, '\n');
  let text;
  if (typeof DOMParser === 'function') {
    text = new DOMParser().parseFromString(withBreaks, 'text/html').body.textContent || '';
  } else {
    text = withBreaks.replace(/<[^>]*>/g, '');
  }
  return text.replace(/ /g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * The signature compose appends for `account` (`mobile.accountSettings.get`), or '' when it has
 * none or its switch is off (its own `enabled`: the only switch, as on desktop, which has no
 * signatures-overall setting). Plain text: its `text`, else its html as text.
 */
export function signatureFor(accountSettings) {
  const sig = accountSettings?.signature;
  if (!sig || sig.enabled === false) return '';
  return (sig.text && sig.text.trim()) || htmlToText(sig.html);
}

/** `body` with `signature` under it, after the "-- " separator. Unchanged without one. */
export function withSignature(body, signature) {
  if (!signature) return body;
  const sep = signature.startsWith('--') ? '' : '-- \n';
  return `${body || ''}\n\n${sep}${signature}`;
}

const LIGHT_QUERY = '(prefers-color-scheme: light)';

/** Whether the system shows light now (dark when it cannot tell, the app's default). */
export function systemIsLight() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(LIGHT_QUERY).matches;
}

/** The theme drawn: the one picked, or for `system` the one the system shows now. */
export function resolvedTheme(theme) {
  if (theme === 'light' || theme === 'dark') return theme;
  return systemIsLight() ? 'light' : 'dark';
}

/**
 * Puts the theme and palette on the root element. The shared tokens (src/styles/tokens.css,
 * palettes.css) read an explicit `data-theme`, so `system` is resolved to the system's light or
 * dark here, and `watchSystemTheme` keeps it following.
 */
export function applyLook(prefs, root = typeof document !== 'undefined' ? document.documentElement : null) {
  if (!root) return;
  const p = prefs || PREF_DEFAULTS;
  root.setAttribute('data-theme', resolvedTheme(p.theme));
  // Custom's stylesheet is scoped to it, so it can stay written while another palette is picked.
  applyCustomPalette(p.customPalette, root.ownerDocument);
  root.setAttribute('data-palette', PALETTES.includes(p.palette) ? p.palette : PREF_DEFAULTS.palette);
  // Text size: the CSS sizes text in rem, so the root's font size scales it all (rows grow with
  // it, rowHeight). Font: the stack mobile.css's --mv-font reads.
  if (root.style) {
    root.style.setProperty('font-size', `${16 * textScale(p)}px`);
    root.style.setProperty('--app-font', fontStack(p.appFont));
  }
}

/**
 * Re-applies the look (`getPrefs()`, the current preferences) whenever the system switches between
 * light and dark, so `system` follows it live. Returns the unsubscribe.
 */
export function watchSystemTheme(getPrefs) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(LIGHT_QUERY);
  const onChange = () => applyLook(getPrefs());
  query.addEventListener?.('change', onChange);
  return () => query.removeEventListener?.('change', onChange);
}
