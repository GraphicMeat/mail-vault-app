import { DEFAULT_SHORTCUTS } from '../utils/defaultShortcuts.js';
import { APP_ICON_NAMES, normalizeAppIcon } from '../utils/appIconOptions';
import { create } from 'zustand';
import { legacySidebarLayout, normalizeSidebarParts } from '../utils/sidebarLayouts';
import { SIDEBAR_SHORTCUTS, SIDEBAR_ITEMS, NEW_INSTALL_SIDEBAR_HIDDEN, normalizeSidebarHidden, normalizeShortcutsAt, normalizeProgressAt } from '../utils/sidebarCustomize';

// The own-section folders' height: a whole number of px from a usable floor up, or null (CSS default).
const MIN_FOLDER_HEIGHT = 96;
// How far up the minimized windows sit, as a share of the window; a hair off the bottom is the bottom.
const normalizeBubblesLift = share => (Number.isFinite(share) && share >= 0.03 ? Math.min(1, share) : 0);
const normalizeFolderHeight = px => (Number.isFinite(px) ? Math.min(4000, Math.max(MIN_FOLDER_HEIGHT, Math.round(px))) : null);
import { persist, createJSONStorage } from 'zustand/middleware';
import { safeStorage, flushSafeStorage, safeStorageWritable } from './safeStorage';
import { daemonCall } from '../services/daemonClient';
import { normalizeNotificationSound } from '../utils/notificationSounds';
import { markNotifyEdit } from './notifyEdits';
import { normalizeInsightsPreferences } from '../utils/insights/preferences';
import { DEFAULT_APP_FONT, normalizeAppFont, normalizeTextScale } from '../utils/appFont';
import {
  DEFAULT_QUICK_ACTIONS, mapQuickActionSurfaces, normalizeQuickActions, quickActionOverridesAsDiffs,
  resetQuickActionScope, setQuickActionStyle, setQuickActionStyleLink, setQuickActionSurface,
} from '../utils/quickActions';
import { applyQuickActionPreset } from '../utils/quickActionPresets';
import { clampComposeSize } from '../utils/composeSize';
import { ownAddresses } from '../utils/ownAddresses';
import { resolveGroupName, normalizeGroupName, normalizeGroupColors, normalizeGroupStyle, normalizeGroupIcon, normalizeGroupIcons, normalizeGroupList, allGroups, isGroupColor } from '../services/accountGroups';
import { normalizeFoldedAccounts, normalizePinnedFolders, isFoldedAccount, withFolded, foldModeOf as foldMode } from '../utils/folderModes';
import { groupColorKey, normalizeAccountImages, isAccountImage } from '../utils/accountAvatar';
import { DEFAULT_ACCOUNT_ROW_MARKS, LEGACY_ACCOUNT_ROW_MARKS, normalizeAccountRowMarks } from '../utils/accountRowMarks';
import { folderColorKey, normalizeFolderIconStyle, normalizeFolderIconColors } from '../utils/folderIconColor';
import { MACOS_WINDOW_RADIUS, EMAIL_WIDTH, normalizeEmailWidth } from '../services/export/social/socialLayout';

// Palette of visually distinct avatar colors
// An account's identity colour, and deliberately none of the reserved words.
//
// This list used to open with indigo, emerald, amber, blue and red — the
// accent plus the entire custody-and-status vocabulary. That was survivable
// while the colour was a 7px avatar dot, but the identity colour is now
// structural: it spines and washes the active account row. An account hashed
// to emerald would have claimed "in your vault" down the whole rail, and one
// hashed to red would have read as destructive. Every hue below is chosen to
// sit outside `--mail-accent`, `--mail-local`, `--mail-server`,
// `--mail-only-copy`, `--mail-warning` and `--mail-danger`.
//
// Changing this list re-hashes accounts that never set an explicit colour;
// an explicit `accountColors[account.id]` override still wins.
export { AVATAR_COLORS, hashColor, getAccountInitial, getAccountColor, isAccountImage } from '../utils/accountAvatar';

// Default keyboard shortcuts — extracted so resetKeyboardShortcuts can reference it
export { DEFAULT_SHORTCUTS } from '../utils/defaultShortcuts.js';

// Persisted preferences override defaults; sidebar layouts reject invalid values.
// Merge the shortcut map: a persisted object otherwise replaces the default
// whole, so every binding added after a user's first launch would be missing
// for them for ever (rendered "—", firing nothing). A binding the user
// cleared is stored as an empty string, not dropped, so it survives this
// merge as cleared.
//
// Exported (test-only name) so a spec can exercise the shortcut-merge
// behaviour directly, without standing up zustand/persist's storage plumbing.
const normalizeSidebarDensity = density => density === 'compact' ? 'compact' : 'comfortable';
// A saved view's sidebar badge: its unread, its total, or both as unread/total.
const normalizeViewCountMode = mode => ['total', 'both'].includes(mode) ? mode : 'unread';
// The folders under an open view: Inbox with a chevron for the rest, Inbox only, or all of them.
const normalizeViewFolderMode = mode => ['inbox', 'all'].includes(mode) ? mode : 'fold';
// The views whose folders were unfolded with the chevron: `{ viewId: true }`.
const normalizeViewFoldersOpen = value => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).filter(([id, open]) => id && open === true))
  : {};
// The message list's rows, the same two choices apart from the sidebar's.
const normalizeListDensity = density => density === 'compact' ? 'compact' : 'comfortable';
const normalizeSidebarBackupStatusLocation = location => ['row', 'hidden'].includes(location) ? location : 'avatar';
const normalizeEmailListView = value => value === 'explorer' ? 'explorer' : 'list';
export const ACCOUNT_LIST_MIN_WIDTH = 260;
const normalizeExplorerGrouping = value => ['sender', 'conversation'].includes(value) ? value : 'date';
const normalizeExplorerDateDepth = value => value === 'day' ? 'day' : 'month';
// What a two-finger trackpad swipe on a message row does, per side.
export const SWIPE_ACTIONS = ['archive', 'delete', 'toggleRead', 'star', 'snooze', 'move', 'none'];

// The download modes a `fetchMode` / `fetchModes` value may hold (the names
// `src-core/src/fetch_mode.rs` reads; what each one keeps is the daemon's,
// `policy.accounts`).
export const FETCH_MODES = ['onDemand', 'keepRecent', 'indexOnly', 'hoarder'];
const normalizeSwipeAction = (value, fallback) => SWIPE_ACTIONS.includes(value) ? value : fallback;
// 'web' is the iframe reader; 'blitz' is the optional native renderer module.
export const normalizeEmailRenderer = v => (v === 'blitz' ? 'blitz' : 'web');
// Lines of message preview under each list row: 0 (off, the list as it always
// was), 1, 2 or 3. Anything else reads as off.
export const normalizeListPreviewLines = value => [0, 1, 2, 3].includes(value) ? value : 0;
// The social export's last-used style. Never the redact choice (on every time
// the panel opens) and never an own image (in memory only): a stored image
// background falls back to the default preset.
export const DEFAULT_SOCIAL_EXPORT = Object.freeze({
  content: 'card', size: 'auto', background: { type: 'gradient', id: 'sunset' },
  padding: 64, radius: MACOS_WINDOW_RADIUS, shadow: true, chrome: true,
  senderDetails: false, links: false, // the card's sender-details box and links list
  appTheme: null, // Appearance: 'light' | 'dark', null follows the app. The app window, and the card's frame and header
  mailTheme: null, // the mail body (card, or the app window's reader): 'light' | 'dark', null follows the Appearance
  width: EMAIL_WIDTH.default, // the card's email column, CSS px
  hideTo: false, // leaves the To row off the card's header
  foldQuotes: false, // the card without the quoted earlier emails, as the reader folds them
  brand: 'default', // the maker's lockup under the card: 'default' | 'none' | 'image' (brandImage in its place)
  brandImage: null, // an own picture as an image data URL; kept while another brand is picked
});
const SOCIAL_BACKGROUNDS = ['gradient', 'solid', 'custom', 'transparent'];
export const normalizeSocialExport = (value) => {
  const v = value && typeof value === 'object' ? value : {};
  const out = Object.fromEntries(Object.keys(DEFAULT_SOCIAL_EXPORT).map(k => [k, v[k] ?? DEFAULT_SOCIAL_EXPORT[k]]));
  if (!SOCIAL_BACKGROUNDS.includes(out.background?.type)) out.background = DEFAULT_SOCIAL_EXPORT.background;
  if (out.appTheme !== 'light' && out.appTheme !== 'dark') out.appTheme = null;
  if (out.mailTheme !== 'light' && out.mailTheme !== 'dark') out.mailTheme = null;
  out.senderDetails = out.senderDetails === true;
  out.links = out.links === true;
  out.width = normalizeEmailWidth(out.width);
  out.hideTo = out.hideTo === true;
  out.foldQuotes = out.foldQuotes === true;
  if (!/^data:image\/(png|jpeg|webp|gif);base64,/i.test(out.brandImage ?? '')) out.brandImage = null;
  if (out.brand !== 'none' && !(out.brand === 'image' && out.brandImage)) out.brand = 'default';
  return out;
};
export const normalizeSearchMailboxConcurrency = value => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(5, Math.max(1, Math.trunc(parsed))) : 3;
};
export const normalizeBackupMailboxConcurrency = value => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(5, Math.max(1, Math.trunc(parsed))) : 3;
};
const normalizeExplorerPaths = value => Object.fromEntries(
  Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
    .filter(([key, path]) => key.length <= 2048 && Array.isArray(path) && path.length <= 6
      && path.every(id => typeof id === 'string' && id.length <= 4096))
    .slice(-100).map(([key, path]) => [key, [...path]])
);
// A saved view's layout as the person last left it (see effectiveViewConfig
// in viewStore). Only the keys they changed are kept, and the map is capped
// like explorerPaths so a deleted view's entry ages out on its own.
const normalizeViewOverrides = value => Object.fromEntries(
  Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
    .filter(([id, entry]) => id.length <= 256 && entry && typeof entry === 'object' && typeof entry.stamp === 'string')
    .slice(-100).map(([id, entry]) => [id, {
      stamp: entry.stamp,
      ...(['list', 'explorer'].includes(entry.listView) ? { listView: entry.listView } : {}),
      ...(typeof entry.grouping === 'string' && entry.grouping.length <= 256 ? { grouping: entry.grouping } : {}),
      ...(['sender', 'chronological'].includes(entry.listGrouping) ? { listGrouping: entry.listGrouping } : {}),
      ...(typeof entry.timeline === 'boolean' ? { timeline: entry.timeline } : {}),
    }])
);

// AI features are OFF by default (Phase 3c) — nothing about this provider
// layer runs or reaches a network until the user turns
// it on. `endpointConsented` gates automatic (un-previewed) use of a
// non-local provider, e.g. Quick Replies' Tier 2 — see quickReplies.js.
// A Mac starts on Apple Intelligence: on-device, nothing to download.
const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent || '');

export const DEFAULT_AI_SETTINGS = {
  enabled: false,
  provider: IS_MAC ? 'appleFm' : 'endpoint', // 'endpoint' | 'appleFm' | 'localGguf' (no longer offered: nothing downloads a model)
  endpointUrl: '',
  endpointModel: '',
  endpointConsented: false,
  // Run AI actions without the "Review before sending" dialog. An endpoint
  // still gets the dialog until it has been consented to once.
  skipPreview: false,
};

export { normalizeViewOverrides as _normalizeViewOverrides };

// Where the mail of a saved view notifies, per view id (none saved: everywhere). One value for all
// the user's devices, so it can travel with the settings: the computer reads it in the daemon, the
// phone in its background run (core notify_policy.rs `views_silent_on`).
export const VIEW_NOTIFY_PLACES = ['both', 'desktop', 'mobile', 'none'];
const normalizeViewNotifications = value => Object.fromEntries(
  Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
    .filter(([id, place]) => id.length <= 256 && VIEW_NOTIFY_PLACES.includes(place)).slice(-500));

// A default added after the user saved their map is backfilled, unless one of
// their own bindings already uses its key: then it starts unbound rather than
// silently taking the key from the action they put there.
const mergeShortcuts = (persisted) => {
  const saved = persisted || {};
  return Object.fromEntries(Object.entries({ ...DEFAULT_SHORTCUTS, ...saved }).map(([action, key]) => [
    action,
    !(action in saved) && key && Object.entries(saved).some(([other, k]) => other !== action && k === key) ? '' : key,
  ]));
};

export const _mergePersistedSettings = (persisted, current) => withoutLegacySidebarLayout({
  ...current,
  ...(persisted || {}),
  collapsedAccountGroups: normalizeCollapsedGroups(persisted?.collapsedAccountGroups),
  accountGroupColors: normalizeGroupColors(persisted?.accountGroupColors),
  accountGroupIcons: normalizeGroupIcons(persisted?.accountGroupIcons),
  accountGroupList: normalizeGroupList(persisted?.accountGroupList),
  foldedAccounts: normalizeFoldedAccounts(persisted?.foldedAccounts),
  pinnedFolders: normalizePinnedFolders(persisted?.pinnedFolders),
  sidebarGroupStyle: normalizeGroupStyle(persisted?.sidebarGroupStyle ?? current.sidebarGroupStyle),
  accountImages: normalizeAccountImages(persisted?.accountImages),
  appIcon: normalizeAppIcon(persisted?.appIcon),
  notificationSettings: {
    ...current.notificationSettings,
    ...persisted?.notificationSettings,
    // A persisted blob without `sound` predates the setting: it stays silent.
    // Only a fresh install picks up the default.
    sound: normalizeNotificationSound(persisted?.notificationSettings
      ? persisted.notificationSettings.sound
      : current.notificationSettings?.sound),
  },
  ...(() => {
    const legacy = persisted?.sidebarLayout ? legacySidebarLayout(persisted.sidebarLayout) : {};
    return normalizeSidebarParts(persisted?.sidebarAccounts ?? legacy.sidebarAccounts ?? current.sidebarAccounts,
      persisted?.sidebarFolders ?? legacy.sidebarFolders ?? current.sidebarFolders);
  })(),
  sidebarDensity: normalizeSidebarDensity(persisted?.sidebarDensity ?? current.sidebarDensity),
  viewCountMode: normalizeViewCountMode(persisted?.viewCountMode ?? current.viewCountMode),
  viewFolderMode: normalizeViewFolderMode(persisted?.viewFolderMode ?? current.viewFolderMode),
  viewFoldersOpen: normalizeViewFoldersOpen(persisted?.viewFoldersOpen ?? current.viewFoldersOpen),
  sidebarHidden: normalizeSidebarHidden(persisted?.sidebarHidden ?? current.sidebarHidden),
  sidebarShortcutsAt: normalizeShortcutsAt(persisted?.sidebarShortcutsAt ?? current.sidebarShortcutsAt),
  sidebarFooter: (persisted?.sidebarFooter ?? current.sidebarFooter) !== false,
  sidebarProgressAt: normalizeProgressAt(persisted?.sidebarProgressAt ?? current.sidebarProgressAt),
  sidebarFolderHeight: normalizeFolderHeight(persisted?.sidebarFolderHeight ?? current.sidebarFolderHeight),
  bubblesLift: normalizeBubblesLift(persisted?.bubblesLift ?? current.bubblesLift),
  listDensity: normalizeListDensity(persisted?.listDensity ?? current.listDensity),
  accountRowMarks: normalizeAccountRowMarks(persisted?.accountRowMarks, normalizeAccountRowMarks(current.accountRowMarks)),
  sidebarBackupStatusLocation: normalizeSidebarBackupStatusLocation(persisted?.sidebarBackupStatusLocation ?? current.sidebarBackupStatusLocation),
  emailListView: normalizeEmailListView(persisted?.emailListView ?? current.emailListView),
  explorerGrouping: normalizeExplorerGrouping(persisted?.explorerGrouping ?? current.explorerGrouping),
  explorerDateDepth: normalizeExplorerDateDepth(persisted?.explorerDateDepth ?? current.explorerDateDepth),
  explorerPaths: normalizeExplorerPaths(persisted?.explorerPaths ?? current.explorerPaths),
  viewOverrides: normalizeViewOverrides(persisted?.viewOverrides ?? current.viewOverrides),
  viewNotifications: normalizeViewNotifications(persisted?.viewNotifications ?? current.viewNotifications),
  folderIconStyle: normalizeFolderIconStyle(persisted?.folderIconStyle ?? current.folderIconStyle),
  folderIconColors: normalizeFolderIconColors(persisted?.folderIconColors ?? current.folderIconColors),
  insightsPreferences: normalizeInsightsPreferences(persisted?.insightsPreferences ?? current.insightsPreferences),
  quickActions: normalizeQuickActions(persisted?.quickActions ?? current.quickActions),
  searchMailboxConcurrency: normalizeSearchMailboxConcurrency(persisted?.searchMailboxConcurrency ?? current.searchMailboxConcurrency),
  backupMailboxConcurrency: normalizeBackupMailboxConcurrency(persisted?.backupMailboxConcurrency ?? current.backupMailboxConcurrency),
  keyboardShortcuts: mergeShortcuts(persisted?.keyboardShortcuts),
  swipeLeftAction: normalizeSwipeAction(persisted?.swipeLeftAction, current.swipeLeftAction),
  swipeRightAction: normalizeSwipeAction(persisted?.swipeRightAction, current.swipeRightAction),
  listPreviewLines: normalizeListPreviewLines(persisted?.listPreviewLines ?? current.listPreviewLines),
  emailRenderer: normalizeEmailRenderer(persisted?.emailRenderer ?? current.emailRenderer),
  blitzGpu: (persisted?.blitzGpu ?? current.blitzGpu) === true,
  socialExport: normalizeSocialExport(persisted?.socialExport ?? current.socialExport),
});

// The old single `sidebarLayout` is read once into accounts and folders above, then dropped.
// eslint-disable-next-line no-unused-vars
function withoutLegacySidebarLayout({ sidebarLayout, ...settings }) { return settings; }

function normalizeCollapsedGroups(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([name, collapsed]) => name.length > 0 && name.length <= 40 && collapsed === true)
    .slice(-100));
}

/**
 * One canonical cleanup-rule shape: the one the add/edit form writes.
 * Also accepts the engine's old never-written spec, so a rule that was
 * hand-written or seeded against the stale docs upgrades instead of being
 * silently ignored forever.
 */
function normalizeCleanupRule(rule) {
  const { accountEmail, olderThan, ...rest } = rule || {};
  return {
    ...rest,
    account: rest.account ?? (accountEmail === '*' ? 'all' : accountEmail) ?? 'all',
    age: rest.age ?? olderThan?.value,
    unit: rest.unit ?? olderThan?.unit ?? 'days',
    action: rest.action === 'archive-delete' ? 'archive-then-delete' : rest.action,
    // Every stored rule predates the engine fix, so every stored rule has been
    // doing nothing. Arming them by renaming fields would archive or delete
    // real mail on the next launch, unattended, for rules people created months
    // ago and forgot. Switching them off is one toggle to undo, and the undo is
    // the user's to make.
    enabled: false,
  };
}

/**
 * v3 → v4: linkAlerts moved from bare-UID keys to `accountId-mailbox-uid`.
 * The old keys can't be upgraded — a UID alone doesn't say which mailbox or
 * account it belonged to — so drop the map. Alerts come back as each message
 * is opened.
 *
 * v4 → v5: the cleanup engine read `accountEmail` / `olderThan` /
 * `'archive-delete'` while the form has only ever written `account` / `age` +
 * `unit` / `'archive-then-delete'`. Rewrite stored rules into the one shape
 * and disarm them (see normalizeCleanupRule).
 *
 * v5 → v6: the notification policy engine added `mutedViewIds` and
 * `importantSenders` to `notificationSettings`. Nothing existing changes
 * shape or meaning — this only backfills the two new arrays when an older
 * persisted blob doesn't have them yet, so nothing the user already
 * configured (accounts, folders, sound) is touched.
 *
 * v6 → v7: the AI provider layer (Phase 3b/3c) added `aiSettings` and
 * `dismissedQuickReplyThreads`. Backfilled with AI OFF by default — no
 * existing install silently starts sending anything anywhere.
 *
 * v7 → v8: a Mac with AI still off moves from the backfilled local model to
 * Apple Intelligence. AI stays off; only the provider it would start on changes.
 *
 * v8 → v9 / v9 → v10: Snooze, then Unsubscribe, are appended once to saved
 * quick action lists.
 *
 * v14 → v15: per-view quick action overrides become what each view sets
 * differently from All views.
 *
 * Exported for tests: the disarm is the safety mechanism of the fix, so it
 * needs a test that can call it directly.
 */
export function migrateSettings(persisted, version) {
  if (!persisted) return persisted;
  let next = persisted;
  if (version < 4) next = { ...next, linkAlerts: {} };
  if (version < 5 && Array.isArray(next.cleanupRules) && next.cleanupRules.length > 0) {
    next = {
      ...next,
      cleanupRules: next.cleanupRules.map(normalizeCleanupRule),
      cleanupRulesDisarmed: true,
    };
  }
  if (version < 6 && next.notificationSettings) {
    next = {
      ...next,
      notificationSettings: {
        mutedViewIds: [],
        importantSenders: [],
        ...next.notificationSettings,
      },
    };
  }
  if (version < 7) {
    next = {
      ...next,
      aiSettings: { ...DEFAULT_AI_SETTINGS, ...next.aiSettings },
      dismissedQuickReplyThreads: next.dismissedQuickReplyThreads || {},
    };
  }
  // v7 → v8: a Mac defaults to Apple Intelligence. v7 backfilled the local
  // model into every install with AI off, so that value was never a choice.
  if (version < 8 && IS_MAC && next.aiSettings && !next.aiSettings.enabled && next.aiSettings.provider === 'localGguf') {
    next = { ...next, aiSettings: { ...next.aiSettings, provider: 'appleFm' } };
  }
  // v8 → v9: Snooze is a new row and selection quick action. A saved list
  // predates it, so it is appended once; removing it afterwards sticks. Every
  // saved list, All views' and each view's own (mapQuickActionSurfaces).
  const appendOnce = (surfaces, action) => (surface, config) =>
    !surfaces.includes(surface) || !Array.isArray(config.entries) || config.entries.some(e => e?.action === action)
      ? config
      : { ...config, entries: [...config.entries, { id: action, action }] };
  if (version < 9 && next.quickActions) {
    next = { ...next, quickActions: mapQuickActionSurfaces(next.quickActions, appendOnce(['row', 'selection'], 'snooze')) };
  }
  // v9 -> v10: Unsubscribe joins the saved row lists the same way, once. It
  // only renders on a row carrying List-Unsubscribe.
  if (version < 10 && next.quickActions) {
    next = { ...next, quickActions: mapQuickActionSurfaces(next.quickActions, appendOnce(['row'], 'unsubscribe')) };
  }
  // v10 -> v11: the search index now stores each message's sender-auth and
  // list headers. Rows an older build indexed lack them until a rebuild, so an
  // update (never a new install: that has no saved settings to migrate) is
  // asked once whether to rebuild (SearchIndexReindexPrompt). A seed that
  // says false (e2e, the demo) is not an update.
  if (version < 11 && next.searchIndexReindexOffer !== false) next = { ...next, searchIndexReindexOffer: true };
  // v11 -> v12: download modes. "All emails" (window 0) kept everything, which
  // is Hoarder now; its window becomes 12 for a later switch to Keep Recent.
  // Any other window stays, as Keep Recent. A saved mode is never rewritten.
  if (version < 12 && next.fetchMode === undefined) {
    next = next.localCacheDurationMonths === 0
      ? { ...next, fetchMode: 'hoarder', localCacheDurationMonths: 12 }
      : { ...next, fetchMode: 'keepRecent' };
  }
  // v12 -> v13: the v11 rebuild refreshed the search index but not the list's
  // archived rows (the vault registry's stored parses), so those still lack
  // the sender-auth and list headers. A rebuild now does both; ask again,
  // including whoever already answered at v11 or v12. Older settings got the
  // offer from v11 above, and a seed (version 4, false) stays unasked.
  if (version >= 11 && version < 13) next = { ...next, searchIndexReindexOffer: true };
  // v13 -> v14: accounts hold a list of aliases, and `sendAsAddresses` is only
  // the default From. A default From saved before is the one alias the user
  // had, so it joins that account's list (see legacyAliasesPatch).
  if (version < 14) next = { ...next, ...legacyAliasesPatch(next) };
  // v14 -> v15: a view's quick action override was a whole copy of each
  // surface it customized, so new defaults, the migrations above (then) and
  // every later All-views edit stopped at that view. It now keeps only what
  // it sets differently from All views (see quickActionOverridesAsDiffs); a
  // list of its own stays its own.
  if (version < 15 && next.quickActions) next = { ...next, quickActions: quickActionOverridesAsDiffs(next.quickActions) };
  // v15 -> v16: the social image's macOS corner radius was 26, the default and
  // the slider's mark; every saved style holds it whether picked or not. It is
  // 12 now, and a 26 saved before then was that default.
  if (version < 16 && next.socialExport?.radius === 26) next = { ...next, socialExport: { ...next.socialExport, radius: MACOS_WINDOW_RADIUS } };
  // v16 -> v17: Go to mailbox joins the saved row lists, once. It only shows
  // on a message seen out of place (a search hit, an All inboxes row).
  if (version < 17 && next.quickActions) {
    next = { ...next, quickActions: mapQuickActionSurfaces(next.quickActions, appendOnce(['row'], 'goToMailbox')) };
  }
  // v17 -> v18: Keep in bubble joins the saved reader lists, once and last,
  // so a list saved as the default still equals it (the grouped reader bar).
  if (version < 18 && next.quickActions) {
    next = { ...next, quickActions: mapQuickActionSurfaces(next.quickActions, appendOnce(['reader'], 'keep')) };
  }
  // v18 -> v19: Settings opens in Regular now. Settings saved before then keep the full settings
  // they had (Advanced); a seed that asks for Regular (e2e, the demo) keeps it.
  if (version < 19 && next.settingsAdvanced !== false) next = { ...next, settingsAdvanced: true };
  // v19 -> v20: a new install starts with a quieter sidebar (tabs, compact, no bottom bar, the
  // extra shortcuts hidden). Settings saved before keep the sidebar they had: each of the four keys
  // they lack gets the old default, and a saved one is never touched. A legacy `sidebarLayout`
  // already names its folders (_mergePersistedSettings), so that blob gets no folders here.
  if (version < 20) {
    const fill = {};
    if (next.sidebarFolders === undefined && next.sidebarLayout === undefined) fill.sidebarFolders = 'shared';
    if (next.sidebarDensity === undefined) fill.sidebarDensity = 'comfortable';
    if (next.sidebarFooter === undefined) fill.sidebarFooter = true;
    if (next.sidebarHidden === undefined) fill.sidebarHidden = normalizeSidebarHidden(null);
    next = { ...next, ...fill };
  }
  // v20 -> v21: daily tips are for new installs only. Settings saved before them keep the app as
  // it was: the tips are off, so adding another account starts none.
  if (version < 21) next = { ...next, tipMessages: false };
  // v21 -> v22: Put back on server joins the saved row lists, once. It only
  // shows on a vault copy whose server copy is gone.
  if (version < 22 && next.quickActions) {
    next = { ...next, quickActions: mapQuickActionSurfaces(next.quickActions, appendOnce(['row'], 'putBack')) };
  }
  // v22 -> v23: a new install tints a spanning list's rows in their account's colour. Settings
  // saved before keep what they had, the sidebar light alone; a saved choice is never touched.
  if (version < 23 && next.accountRowMarks === undefined) next = { ...next, accountRowMarks: LEGACY_ACCOUNT_ROW_MARKS };
  // v23 -> v24: Export .eml joins every saved list, once and last. It only shows on an archived message.
  if (version < 24 && next.quickActions) {
    next = { ...next, quickActions: mapQuickActionSurfaces(next.quickActions, appendOnce(['row', 'selection', 'reader'], 'exportEml')) };
  }
  // v24 -> v25: the local model is no longer offered, as no screen could download one. Where AI is off
  // and no address is saved (Auto Tags may use the provider even then), the default takes its place.
  if (version < 25 && next.aiSettings?.provider === 'localGguf' && !next.aiSettings.enabled && !next.aiSettings.endpointUrl?.trim()) {
    next = { ...next, aiSettings: { ...next.aiSettings, provider: DEFAULT_AI_SETTINGS.provider } };
  }
  return next;
}

/**
 * The `aliases` a pre-v14 blob gains: every non-empty default From that the
 * account's list does not hold yet, as a manual alias. The login is unknown
 * here, so a default From that was the login becomes an alias too; the next
 * discovery for the account (the daemon's merge_discovery) drops it. Empty when there is
 * nothing to add, so settings with no default From come through unchanged.
 */
function legacyAliasesPatch(persisted) {
  const pointers = persisted?.sendAsAddresses;
  if (!pointers || typeof pointers !== 'object') return {};
  let aliases = persisted.aliases && typeof persisted.aliases === 'object' ? persisted.aliases : {};
  let changed = false;
  for (const [accountId, pointer] of Object.entries(pointers)) {
    const address = typeof pointer === 'string' ? pointer.trim() : '';
    if (!address) continue;
    const list = Array.isArray(aliases[accountId]) ? aliases[accountId] : [];
    if (list.some(a => (a?.address || '').trim().toLowerCase() === address.toLowerCase())) continue;
    aliases = { ...aliases, [accountId]: [...list, { address, name: '', source: 'manual' }] };
    changed = true;
  }
  return changed ? { aliases } : {};
}

/**
 * Every address that is the user on one account: its login, its default From
 * and its aliases (utils/ownAddresses.js). The one list every "is this mine"
 * check should take.
 */
export function selectOwnAddresses(state, account) {
  const id = account?.id;
  return ownAddresses({
    account,
    sendAsAddress: id ? state?.sendAsAddresses?.[id] : '',
    aliases: id ? state?.aliases?.[id] : [],
  });
}

/** `{ [accountId]: ownAddresses }` for every account given. */
export function selectOwnAddressesByAccount(state, accounts = []) {
  return Object.fromEntries((accounts || []).filter(a => a?.id).map(a => [a.id, selectOwnAddresses(state, a)]));
}

export const useSettingsStore = create(
  persist(
    (set, get) => ({
      // Storage settings
      
      // Cache settings
      cacheLimitMB: 128, // Maximum cache size in MB (0 = unlimited), default 128MB

      // Local email caching duration (in months): the Keep Recent / Index
      // Only window. 0 = no cutoff (legacy; the UI offers 1/3/6/12).
      localCacheDurationMonths: 3, // Default 3 months

      // Download mode (the daemon reads these keys from frontend-settings.json
      // and answers what they mean through `policy.accounts`): the default, per-account overrides
      // { [accountId]: mode }, and whether Premium runs Hoarder's background
      // download (kept equal to hasPremiumAccess, see the subscriber below).
      fetchMode: 'keepRecent',
      fetchModes: {},
      fetchModePremium: false,

      // User-added classification categories
      customCategories: [],

      // Signature settings (per account)
      signatures: {}, // { [accountId]: { html: string, text: string, enabled: boolean } }
      
      // Account order (array of account IDs for drag-to-reorder)
      accountOrder: [],
      // Settings > Accounts list column width in px; 260 is its minimum.
      accountListWidth: ACCOUNT_LIST_MIN_WIDTH,

      // Hidden accounts { [accountId]: true } — hidden accounts don't sync and are invisible in sidebar
      hiddenAccounts: {},
      // Microsoft account id -> the catalog key of the last Graph/IMAP switch
      // the daemon refused, until a switch goes through (Settings shows its help).
      transportRefusals: {},
      // Outlook accounts on Graph whose "IMAP works now" banner the user
      // dismissed for good { [accountId]: true }.
      graphImapNoticeDismissed: {},
      // When the phone last asked about an account that gets no mail { [accountId]: ms } (ConnectionAlert).
      connectionAlertsShownAt: {},
      // Accounts switched off on the Notes to Self board { [accountId]: true }.
      // The off set, so an account added later starts on.
      notesHiddenAccounts: {},

      // Last selected mailbox per account { [accountId]: string }
      lastMailboxPerAccount: {},

      // Graph accounts whose localized folder dirs were adopted { [accountId]: true }
      graphFolderKeysAdopted: {},

      // Graph accounts whose server-named folder dirs were adopted from a
      // listing { [accountId]: true }
      graphFolderKeysAdoptedFromListing: {},

      // Display settings
      displayNames: {}, // { [accountId]: string }
      sendAsAddresses: {}, // { [accountId]: string }, the default From: '' = the login, else the login or one of the account's aliases
      // { [accountId]: { address, name, source }[] }, source 'provider' | 'detected' | 'manual'.
      // The daemon adds, removes and discovers them (services/aliases.js,
      // src-core aliases/list.rs); the store keeps what it answers. Never holds the login.
      aliases: {},
      // { [accountId]: string[] }: lowercased aliases the user removed; discovery never adds them back.
      dismissedAliases: {},
      lastComposeIdentity: null, // { accountId, address } — identity of the last sent message; a new compose keeps the address when it is reading that same account
      accountGroups: {},
      collapsedAccountGroups: {},
      accountGroupColors: {}, // { [lowercased group name]: '#rrggbb' } — sidebar group colour
      accountGroupIcons: {}, // { [lowercased group name]: one emoji } — shown in the group's sidebar badge
      accountGroupList: [], // registered group names, so a group with no member yet (or any more) stays
      foldedAccounts: {}, // { [accountId | '__unified']: boolean } — true folds the folder block, false unfolds it (the account tree folds untouched accounts)
      pinnedFolders: {}, // { [accountId]: string[] } — server paths kept visible when folded or filtered
      sidebarGroupStyle: 'tinted', // 'tinted' | 'bubble' | 'trailing' — sidebar group row look
      accountColors: {}, // { [accountId]: string (hex color) } — user overrides for avatar color
      accountImages: {}, // { [accountId]: image data URL } — the user's own picture, drawn instead of the initial
      gravatarEnabled: true, // look up account pictures on Gravatar (daemon `gravatar`); off: no lookup
      
      // Default settings
      defaultSignatureEnabled: true,
      
      // Send delay (undo send) — 0 = immediate, or seconds: 15, 30, 60, 120, 180, 240, 300
      undoSendEnabled: false,  // kept for backward compat; true when sendDelay > 0
      undoSendDelay: 5,        // kept for backward compat
      sendDelay: 0,            // seconds — 0 = immediate (no delay)

      // Auto-save drafts
      autoSaveDrafts: true,
      autoSaveInterval: 30, // seconds

      // Spellcheck while composing — the toolbar toggle writes here so the
      // choice outlives the compose window that made it.
      spellcheckEnabled: true,
      // Remember whether replies show their reading context. Restored drafts
      // carry their own value so their state is never changed by a later toggle.
      composeContextVisible: true,
      // Width of that reading context as a ratio of the compose layout, set by
      // the last drag, arrow key or split button. null = the 400px default.
      composeContextSplit: null,
      // The compose surface's own size (px), set by the last drag of its
      // resize handle — embedded modal or detached window alike. null = each
      // surface's own default. Restored sizes are clamped to floor and
      // viewport/screen at the point they are applied, not here.
      composeSize: null,
      // The Settings window's size (logical px) when it was last resized.
      // null = the window's own default. Rust holds it to the screen it
      // opens on (app_windows.rs aux_frame).
      settingsWindowSize: null,
      // Windows/Linux: the main window's close button hides to the tray instead
      // of quitting. Rust reads it from the settings file at close time.
      closeToTray: false,
      // Where a new compose opens: 'app' (over the main window) or 'window'.
      composeOpenMode: 'app',

      // Email sync settings
      refreshInterval: 5, // minutes (0 = disabled)
      refreshOnLaunch: true,
      lastRefreshTime: null,

      // Notification settings
      notificationSettings: {
        enabled: true,
        showPreview: true,
        sound: 'Glass',
        accounts: {},
        // New accounts get default: { enabled: true, folders: ['INBOX'] }
        // Per-account quiet hours live on that same account entry:
        // { enabled, folders, quietHours: { enabled, start: 'HH:MM', end: 'HH:MM' } }
        mutedViewIds: [], // viewStore ids whose matches never notify
        importantSenders: [], // [{ match: address|domain, throughQuietHours }]
      },

      // Badge settings
      badgeEnabled: true,
      badgeMode: 'unread', // 'unread' | 'total'

      // Mark as read settings
      markAsReadMode: 'delay', // 'delay' | 'auto' | 'manual'
      markAsReadDelay: 3, // seconds to wait before marking as read (when mode is 'delay')

      // Settings shows its Advanced tier (today's full settings) instead of Regular. Off for a
      // new install; settings saved before it existed migrate to on (v19), so an update keeps the
      // settings it had.
      settingsAdvanced: false,

      // Whether a delete asks first. Confirming is the default; turning it off
      // deletes on the click.
      confirmBeforeDelete: true,
      // What the plain Delete (button, swipe, key) does: 'trash' moves the mail to
      // Trash, 'everywhere' removes it from the server, the vault and the backup.
      deleteAction: 'trash',
      // Whether deleting everywhere asks first. Its own choice: nothing is left to take back.
      confirmDeleteEverywhere: true,

      // What the reading pane shows after the open message is deleted.
      // 'none' closes it — the safe default, because the next message opens
      // itself the moment it is selected and that marks it read.
      afterDeleteSelect: 'none', // unifiedHelpers AFTER_DELETE_MODES
      afterDeleteSameAccount: false, // a list spanning accounts: stay in the deleted message's account
      // Days the daemon's deleted-mail bin keeps a deleted message: 1, 3, 7, 14 or 30.
      deletedRetentionDays: 1,

      // Two-finger trackpad swipes on message rows (SWIPE_ACTIONS per side).
      trackpadSwipeEnabled: true,
      swipeLeftAction: 'archive',
      swipeRightAction: 'toggleRead',

      // Which Sparkle feed this install follows. Rust reads it out of the
      // persisted file at startup, before any window exists.
      updateTrack: null, // null = follow the build (nightly build -> nightly feed), 'stable' | 'nightly'

      // Keep the background daemon running after the app quits, and bring it
      // back at login. Rust reads this out of the persisted file at exit,
      // when the webview is already gone, so it has to live at the top level.
      daemonAlwaysOn: false,

      // After a mailbox's bodies are cached, write its attachments to the
      // attachment cache newest-first so they open without a round trip.
      autoDownloadAttachments: false,

      // Premium: Send asks first when a message mentions an attachment and
      // carries none (utils/missingAttachment.js).
      attachmentReminder: true,

      // The attachment preview lays recognized text over images and scanned
      // PDF pages (the daemon's OCR: Apple Vision, Windows OCR). Off by default.
      previewTextRecognition: false,

      // Layout settings
      layoutMode: 'three-column', // 'three-column' | 'two-column'
      viewStyle: 'list', // 'list' | 'chat'
      emailListStyle: 'compact', // 'default' | 'compact'
      listPreviewLines: 2, // 0 (off) | 1 | 2 | 3 lines of body text under each row
      socialExport: normalizeSocialExport(null),
      listDensity: 'comfortable', // 'comfortable' | 'compact': message rows, in one line or two alike
      emailListGrouping: 'chronological', // 'chronological' | 'sender'
      emailListView: 'list', // 'list' | 'explorer'
      listTimelineVisible: false,
      // Leave mail any saved view holds out of the mailbox lists.
      hideViewMail: false,
      // The views whose mail that hides; null until the person first picks.
      hideViewMailViews: null,
      // A folder's own pick, account -> mailbox -> view ids, in place of the
      // one above there. Absent follows it; [] hides nothing in that folder.
      hideViewMailByMailbox: {},
      // An account's own pick, account -> view ids, in place of the
      // all-accounts pick in that account's folders without one of their own.
      hideViewMailByAccount: {},
      explorerGrouping: 'date', // 'date' | 'sender' | 'conversation'
      explorerDateDepth: 'month',
      explorerPaths: {},
      viewOverrides: {},
      viewNotifications: {},
      insightsPreferences: normalizeInsightsPreferences(),
      // AI provider layer (Phase 3b/3c) — see DEFAULT_AI_SETTINGS above.
      aiSettings: { ...DEFAULT_AI_SETTINGS },
      // Quick Replies (Phase 5): threads whose chips the user dismissed,
      // keyed by quickReplyThreadKey() (never a uid — see that function's
      // comment). Capped the same way explorerPaths is above.
      dismissedQuickReplyThreads: {},
      threadReaderLayout: 'timeline',
      threadSortOrder: 'oldest-first', // 'oldest-first' | 'newest-first'
      threadMode: 'expandable', // 'grouped' (one row per thread) | 'expandable' (thread row unfolds its replies) | 'flat' (no threading)
      emailRowHighlight: 'hover', // 'hover' (rows light under the pointer) | 'selection' (the open row and its thread stay lit)
      // A spanning list's rows name their account: tint, left bar, sidebar light (utils/accountRowMarks.js).
      // Tinted for a new install; settings saved before it keep the sidebar light alone (v23).
      accountRowMarks: DEFAULT_ACCOUNT_ROW_MARKS,
      dateFormat: 'auto', // 'auto' | 'MM/dd/yyyy' | 'dd/MM/yyyy' | 'yyyy-MM-dd' | 'dd MMM yyyy' | 'custom'
      customDateFormat: '', // Only used when dateFormat === 'custom'
      timeFormat: 'auto', // 'auto' (system locale) | '12h' | '24h'
      language: 'en', // UI language — one of i18n LOCALES codes. Never sniffed from the OS.
      // Bumped by every setLocale once the catalog is in place; `useT`
      // subscribes to it rather than to `language`, so re-applying the locale
      // the store already holds still repaints. Not meaningful across restarts.
      localeEpoch: 0,
      signatureDisplay: 'smart', // 'smart' | 'always-show' | 'always-hide' | 'collapsed'
      actionButtonDisplay: 'icon-label', // 'icon-only' | 'icon-label' | 'text-only'
      appIcon: 'blue', // See APP_ICON_NAMES
      emailRenderer: 'web', // 'web' | 'blitz', which engine draws the email body
      blitzGpu: false, // Blitz paints on the graphics card (daemon workers spawn with --gpu)
      emailViewerTheme: 'system', // 'light' | 'dark' | 'system' — default theme for email content rendering
      appFont: DEFAULT_APP_FONT, // an APP_FONTS id (utils/appFont.js) — the app's own UI font
      showMenuBar: true, // Linux only: the File/Logs menu bar under the title bar (utils/menuBar.js)
      textScale: 1, // one of TEXT_SCALES — native webview zoom of the whole UI
      sidebarCollapsed: false, // Whether sidebar is in compact/collapsed mode
      viewsSectionCollapsed: false, // Whether the sidebar's Views section is folded away
      viewCountMode: 'unread', // 'unread' | 'total' | 'both' — a saved view's sidebar badge
      viewFolderMode: 'fold', // 'fold' | 'inbox' | 'all' — the folders under an open view
      viewFoldersOpen: {}, // { viewId: true } — views whose folders the chevron unfolded
      recentSearchesCollapsed: false, // Whether the search box's recent searches are folded away
      sidebarAccountsRatio: 0.4, // Maximum account share of the navigation area (0.1 - 0.85)
      sidebarStyle: 'list', // 'list' | 'tagcloud' — folder rows or wrapped bubble tags
      sidebarAccounts: 'list', // 'list' | 'switcher' — every account, or one picked from a menu
      // A new install's sidebar (v20): folders as tabs, compact, no bottom bar, the extra
      // shortcuts hidden. Settings saved before keep their own (migrateSettings, v19 -> v20).
      sidebarFolders: 'tabs', // 'shared' | 'separate' | 'nested' | 'pinned' | 'smart' | 'tabs' | 'tree' — below the accounts, own scroll, under the account
      sidebarDensity: 'compact', // 'comfortable' | 'compact' — independent of layout and folder style
      // Customize Sidebar (utils/sidebarCustomize.js): shortcuts hidden, above or below the
      // accounts, and the bottom bar.
      sidebarHidden: { ...NEW_INSTALL_SIDEBAR_HIDDEN },
      sidebarShortcutsAt: 'top', // 'top' | 'bottom'
      sidebarFooter: false,
      sidebarProgressAt: 'bottom', // 'bottom' | 'top' — the download progress in the bottom bar or under the header
      bubblesLift: 0, // how far up the minimized windows were dragged, a share of the window (hooks/useBubbleDrag.js)
      sidebarFolderHeight: null, // px of the own-section folders at the sidebar's bottom; null = the CSS default
      folderIconStyle: 'colorful', // 'colorful' | 'theme' — a colour per folder role, or the one theme accent
      folderIconColors: {}, // `${accountId}|${path}` -> '#rrggbb', a colour picked for one folder
      sidebarBackupStatusLocation: 'avatar', // 'avatar' | 'row' | 'hidden' — display only; backups keep running
      // Which folders are open in the sidebar tree, per account. Session state
      // lost the whole expansion on every account switch, which on a five-level
      // server means re-opening four folders to get back where you were.
      expandedFolders: {}, // { [accountId]: string[] } — server paths
      listPaneSize: 420, // Width of the email list in three-column
      // Height of the email list when the panes are stacked. Separate from the
      // width above: one number read on two axes let a legal list width become
      // a list height that pushed the reading pane off the bottom of the window.
      listPaneHeight: 320,
      viewerPaneSize: 50, // Percentage of remaining space for viewer in 3-column

      // Onboarding
      onboardingComplete: false,
      // When onboarding last finished (ms). null on installs that finished it
      // before this was recorded; the Product Hunt launch page waits after it.
      onboardingCompletedAt: null,
      // The step "Skip tour" left from, so the resume prompt can offer to
      // carry on there. Null once the tour is finished.
      onboardingSkippedAt: null,
      onboardingResumeDismissed: false,
      // The one-time tip under the search box that points at its operator
      // help. Seen once dismissed or once the help has been opened.
      searchOperatorsHintSeen: false,

      // Search settings
      searchHistoryLimit: 20, // Max number of searches to keep (20-500)
      searchMailboxConcurrency: 3,
      searchHistory: [], // Array of recent search queries
      filterHistoryPeriodDays: 30, // Period for tracking popular filters (1-365 days)
      topFiltersLimit: 20, // Number of top filters to show (1-50)
      filterUsageHistory: [], // Array of { filter, timestamp } for tracking usage

      // Update notification settings
      updateSnoozeUntil: null,
      updateSkippedVersion: null,
      // Set by UpdateInstallFailedPrompt before the restart it offers; spent
      // by the first update check after it (useUpdateAvailable).
      updateResumeAfterRestart: false,

      // Email templates
      emailTemplates: [], // Each: { id: string, name: string, body: string, createdAt: string (ISO) }
      quickActions: normalizeQuickActions(DEFAULT_QUICK_ACTIONS),
      // Retired: tags live in app.db behind the daemon. Kept only until
      // `migrateLocalMailLabels` has handed these two over.
      localMailLabels: [],
      localMailLabelAssignments: {}, // JSON [accountId, mailbox, uid] -> label ids

      // Keyboard shortcuts
      keyboardShortcuts: { ...DEFAULT_SHORTCUTS },
      keyboardShortcutsEnabled: true,

      // Billing
      billingEmail: '',
      // The last address signed in with a subscription. Survives sign-out, so
      // Billing offers that address again instead of the first account.
      billingLastPremiumEmail: '',
      billingProfile: null,   // cached { customerId, hasSubscription, status, priceId, interval, currentPeriodEnd, cancelAtPeriodEnd, premiumAccess, clientLimit, activeClientCount, activeClients, currentClientId, clientAccessGranted }
      billingLastChecked: null,
      setBillingEmail: (email) => set(s => ({ billingEmail: email, ...rememberPremiumEmail(email, s.billingProfile) })),
      // True after the server said this device holds no seat for a 2.25.0 address sign-in
      // (services/workflows/billingSeat.js): Billing asks for the emailed code until a profile with a
      // customer id arrives.
      billingCodeSignInNeeded: false,
      setBillingProfile: (profile) => set(s => ({
        billingProfile: profile, billingLastChecked: Date.now(),
        ...rememberPremiumEmail(s.billingEmail, profile),
        ...(profile?.customerId ? { billingCodeSignInNeeded: false } : {}),
      })),
      clearBillingProfile: () => set({ billingProfile: null, billingLastChecked: null, billingEmail: '', billingCodeSignInNeeded: false }),

      // Lifecycle messages: the notes MailVault writes into the inbox about
      // Premium (trial ending, a checkout left, a plan ended). Switched on
      // unless the user turns them off in Billing; `lifecycleCheckoutAt` is
      // when a checkout page was last opened, which the daemon follows up.
      lifecycleMessages: true,
      lifecycleCheckoutAt: null,
      setLifecycleMessages: (on) => set({ lifecycleMessages: !!on }),
      noteCheckoutOpened: (at = Date.now()) => set({ lifecycleCheckoutAt: at }),

      // Daily tips (src/data/tips.js): one in-app tip a day on the lifecycle
      // channel, from the day after a new install adds its first account
      // (`tipsStartedAt`, stamped once). Off for installs from before them
      // (migrateSettings, v21) and kept out of Reset settings, so a reset never
      // starts them for an existing user. `tipsDone`: the quiz was finished.
      tipMessages: true,
      tipsStartedAt: null,
      tipsDone: false,
      setTipMessages: (on) => set({ tipMessages: !!on }),
      setTipsDone: (done) => set({ tipsDone: !!done }),
      // A lesson with tabs left before any tab was tried asks whether to leave once, ever
      // (lifecycleStore `leaveLesson`): after that, every way out of a lesson just goes.
      lessonLeaveAsked: false,
      setLessonLeaveAsked: (asked) => set({ lessonLeaveAsked: !!asked }),
      noteAccountAdded: (at = Date.now()) => set(s => (s.tipMessages !== false && s.tipsStartedAt == null ? { tipsStartedAt: at } : {})),

      // Server-resolved premium pricing, shared by every paywall so the Billing
      // tab and the feature overlays can never quote different currencies.
      // { currency, monthly, yearly, pricingMode, fetchedAt } — minor units.
      premiumPricing: null,
      setPremiumPricing: (p) => set({ premiumPricing: p ? { ...p, fetchedAt: Date.now() } : null }),

      // A plan picked outside Billing (the free note's plan buttons), handed to
      // the Billing tab's picker, which preselects it and clears it.
      billingPlanChoice: null,
      chooseBillingPlan: (planId) => set({ billingPlanChoice: planId || null }),
      // A backup schedule a free user picked in tip 12 ('hourly' | 'daily' | 'weekly'), kept until
      // billing reports Premium; then it is switched on once and cleared (the subscriber below).
      pendingBackupSchedule: null,
      setPendingBackupSchedule: (value) => set({ pendingBackupSchedule: value || null }),

      // Share-to-unlock reward (non-MAS): premium granted for starring/sharing.
      // expiresAt is the running unlock deadline; each action grants days once.
      shareGrant: { expiresAt: null, github: false, x: false, linkedin: false, githubUser: null },
      shareUnlockLastShownAt: null,
      // Grant premium days for a completed action. Idempotent per action; days stack.
      recordShareAction: (action, days, meta = {}) => set((s) => {
        const g = s.shareGrant || { expiresAt: null };
        if (g[action]) return {}; // already counted this action
        const base = Math.max(Date.now(), g.expiresAt || 0);
        return {
          shareGrant: {
            ...g,
            ...meta,
            [action]: true,
            expiresAt: base + days * 86_400_000,
          },
        };
      }),
      markShareUnlockShown: () => set({ shareUnlockLastShownAt: Date.now() }),

      // When the "unfinished server actions" reminder last showed: at most once
      // a day, set when it shows so a quit does not bring it back on launch.
      pendingActionsRemindedAt: null,
      markPendingActionsReminded: (at = Date.now()) => set({ pendingActionsRemindedAt: at }),

      // Post-backup automation upsell — shown once ever after the first manual backup.
      upsellBackupShown: false,
      markUpsellBackupShown: () => set({ upsellBackupShown: true }),

      // Link safety settings
      linkSafetyEnabled: true,
      linkSafetyClickConfirm: true,
      // Persisted link alert results, keyed `accountId-mailbox-uid`. A bare UID
      // is unique per mailbox only, so keying by it lit account A's red flag on
      // account B's message with the same UID. Old (v3) maps are dropped in the
      // migration below — every entry is recomputed on next open.
      linkAlerts: {}, // { [`${accountId}-${mailbox}-${uid}`]: 'red'|'yellow' }
      unreadPerAccount: {}, // { [accountId]: number } — persisted unread counts
      // Tracker blocking (premium). DETECTION runs for everyone — a free
      // user still gets told that the message they opened phoned home and who
      // it phoned; only the strip is gated. Effective state is
      // `isTrackerBlockingActive()`, never this flag on its own.
      trackerBlockingEnabled: true,
      // Persisted tracker verdicts, keyed `accountId-mailbox-uid` — same
      // scoping rule as linkAlerts: a bare UID is unique inside ONE mailbox.
      trackerAlerts: {}, // { [key]: { count, vendors: string[] } }
      setTrackerBlockingEnabled: (v) => {
        // Gate the writer too. A lapsed subscriber flipping the switch back on
        // must not leave a stored `true` that reads as "blocking is running".
        if (!hasPremiumAccess(get().billingProfile)) return;
        set({ trackerBlockingEnabled: v });
      },
      // Ask before a message loads anything from elsewhere (services/bodyScan).
      // For everyone, unlike tracker blocking: that one keeps the images and
      // removes the beacons; this one keeps everything out until asked.
      holdExternalContent: false,
      setHoldExternalContent: (v) => set({ holdExternalContent: v }),
      setTrackerAlert: (key, info) => set(s => (
        key && info ? { trackerAlerts: { ...s.trackerAlerts, [key]: info } } : s
      )),
      // Offline search index (daemon). Attachments and image text are
      // premium and only take effect through `effectiveSearchIndexConfig`.
      searchIndexEnabled: true,
      searchIndexReindexOffer: false,
      searchIndexBodies: true,
      searchIndexAttachments: true,
      searchIndexImageText: true,
      setSearchIndexEnabled: (v) => set({ searchIndexEnabled: !!v }),
      setSearchIndexBodies: (v) => set({ searchIndexBodies: !!v }),
      setSearchIndexAttachments: (v) => set({ searchIndexAttachments: !!v }),
      setSearchIndexImageText: (v) => set({ searchIndexImageText: !!v }),
      setLinkSafetyEnabled: (v) => set({ linkSafetyEnabled: v }),
      setLinkSafetyClickConfirm: (v) => set({ linkSafetyClickConfirm: v }),
      // `key` comes from emailScopeKey(email, mailState). Unresolvable message
      // → no key → no write: a warning stored under the wrong message is worse
      // than one that has to be rescanned.
      setLinkAlert: (key, level) => set(s => (key ? { linkAlerts: { ...s.linkAlerts, [key]: level } } : s)),
      setUnreadPerAccount: (counts) => set({ unreadPerAccount: counts }),
      setUnreadForAccount: (accountId, count) => set(s => ({ unreadPerAccount: { ...s.unreadPerAccount, [accountId]: count } })),

      // Auto-cleanup rules — one shape, the one StorageSettings.jsx writes.
      // Each: { id, account: 'all' | 'email@...', folder, age: number, unit: 'days'|'months', action: 'delete'|'archive-then-delete', enabled: boolean }
      cleanupRules: [],
      // Set by the v4 → v5 migration when it switches previously-inert rules
      // off. Purely a notice for StorageSettings; cleared once acknowledged.
      cleanupRulesDisarmed: false,
      // What the last cleanup run did, as the app's own engine recorded it:
      // { at, archived, deleted, skipped }. No longer written: the daemon runs
      // the rules and keeps its own record (cleanup.status). It reads this
      // once, until it has run itself, so an upgrade does not run straight away.
      cleanupLastRun: null,

      // Helper mode: 'on-demand' (default) or 'always-on' (recommended)
      // on-demand: helper starts with app, stops when app quits
      // always-on: helper registered for background availability, persists after app close
      daemonMode: 'on-demand',

      // Log detail: 'standard' (default, addresses/subjects redacted) or
      // 'verbose' (raw values, for support sessions). Read by the shell at
      // start and on every settings-changed from the daemon; LogsSettings
      // also pushes it to the running daemon via the logs.set_verbosity RPC.
      logVerbosity: 'standard',

      // When a bug report was last filed (GitHub issue opened, or the bug
      // email actually sent — not when compose merely opens). Persisted so
      // the 300s cooldown in BugReportDialog survives a relaunch.
      lastBugReportAt: null,

      // Time Capsule snapshot configuration
      snapshotAutoEnabled: true,     // Whether automatic snapshots are created after backups
      snapshotCadence: 'after_every_backup', // 'after_every_backup' | 'daily' | 'weekly'
      snapshotLastTimes: {},         // { [accountId]: timestamp } — last auto-snapshot per account

      // Global backup configuration
      backupGlobalEnabled: false,    // Master switch: true = all accounts use global schedule
      backupMailboxConcurrency: 3,
      // interval: 'hourly' | 'daily' | 'weekly' | 'hours' (top of each hour in `hours`)
      backupGlobalConfig: { interval: 'daily', hourlyInterval: 1, timeOfDay: '03:00', dayOfWeek: 1, hours: [] },
      backupCustomPath: null,        // LEGACY — kept for migration only. Use externalBackupLocation instead.
      // Native-backed external backup location (resolved via Rust bookmark/path commands)
      // Shape: { displayPath, status, platform, lastValidatedAt, lastError } | null
      externalBackupLocation: null,
      // Where the working copy of the mail is stored. null until the app reports it.
      vaultStatus: null,

      // Per-account backup configuration (used when backupGlobalEnabled=false, or as overrides)
      backupSchedules: {},
      // Shape: { [accountId]: { enabled: bool, interval: 'hourly'|'daily'|'weekly', hourlyInterval: 2, timeOfDay: '03:00', dayOfWeek: 1, folders: string[]|null } }
      // folders: null = all folders, string[] = specific folder paths

      // What an account's backup keeps, and where (src-core backup::BackupPlan). Missing entry = a full copy.
      // Shape: { [accountId]: { onlyAllMail, junk, archive, freeUp } }
      backupModes: {},

      // Per-account daily transfer limits — read by the daemon from disk
      // (src-core/src/transfer_limits.rs). capEnabled = "Pause background
      // downloads at daily limit": backup, Hoarder and download-ahead stop for
      // the UTC day; regular sync, IDLE arrivals and opening a message never
      // do. warnEnabled drives the near-limit banner. Missing entry = cap off, warn on.
      transferLimits: {},
      // Shape: { [accountId]: { capEnabled: bool, warnEnabled: bool, dailyDownLimitBytes: number|null, dailyUpLimitBytes: number|null } }

      // Show the transfer-stats bubble when hovering an account in the sidebar.
      transferHoverEnabled: true,

      // Backup runtime state (persisted for display across restarts)
      backupState: {},
      // Shape: { [accountId]: { lastBackupTime: number|null, lastStatus: 'success'|'failed'|'degraded'|'limit'|null ('limit' = stopped at the daily download limit, runs again after midnight UTC), lastError: string|null, emailsBackedUp: number, nextRunTime: number|null } }

      // Backup history (max 5 entries per account)
      backupHistory: {},
      // Shape: { [accountId]: [{ timestamp: number, emailsBackedUp: number, durationSecs: number, success: bool, error: string|null }] }

      // Active backup progress moved to ephemeral backupStore.js (not persisted)

      // Migration state
      activeMigration: null,        // MigrationProgress object from Tauri events, or null
      migrationHistory: [],         // Array of last 5 completed/failed/cancelled migrations
      incompleteMigration: null,    // MigrationState loaded from disk on startup (for resume banner)

      // Migration actions
      setActiveMigration: (migration) => set({ activeMigration: migration }),
      clearActiveMigration: () => set({ activeMigration: null }),
      addMigrationHistory: (entry) => set(state => ({
          migrationHistory: [entry, ...state.migrationHistory].slice(0, 5)
      })),
      setIncompleteMigration: (val) => set({ incompleteMigration: val }),
      clearIncompleteMigration: () => set({ incompleteMigration: null }),

      // Migration live log (10 entries max, displayed in MigrationSettings)
      migrationLogEntries: [],

      // Folder email counts from background counting (keyed by folder_path)
      migrationFolderCounts: {},

      // Migration log actions
      addMigrationLogEntry: (entry) => set(state => {
          // Deduplicate: skip if last entry has same timestamp+sender+subject
          const last = state.migrationLogEntries[state.migrationLogEntries.length - 1];
          if (last && last.timestamp === entry.timestamp && last.sender === entry.sender && last.subject === entry.subject) {
              return state;
          }
          return { migrationLogEntries: [...state.migrationLogEntries, entry].slice(-10) };
      }),
      clearMigrationLogEntries: () => set({ migrationLogEntries: [] }),

      // Folder count actions
      setMigrationFolderCount: (folderPath, count, counting) => set(state => ({
          migrationFolderCounts: {
              ...state.migrationFolderCounts,
              [folderPath]: { count, counting }
          }
      })),
      clearMigrationFolderCounts: () => set({ migrationFolderCounts: {} }),

      // Restore-to-server state
      activeRestore: null,          // RestoreProgress object from Tauri events, or null
      restoreDetected: null,        // { accountId, account, folders: [{ mailbox, localCount }] } or null
      restoreDismissedIds: [],      // account ids the user dismissed this session (no re-prompt)

      setActiveRestore: (restore) => set({ activeRestore: restore }),
      clearActiveRestore: () => set({ activeRestore: null }),
      setRestoreDetected: (detected) => set({ restoreDetected: detected }),
      clearRestoreDetected: () => set({ restoreDetected: null }),
      dismissRestore: (accountId) => set((s) => ({
        restoreDetected: null,
        restoreDismissedIds: s.restoreDismissedIds.includes(accountId)
          ? s.restoreDismissedIds
          : [...s.restoreDismissedIds, accountId],
      })),

      // Change Server modal — global, opened via account id (sidebar/settings wire it up)
      changeServerAccountId: null,
      openChangeServer: (accountId) => set({ changeServerAccountId: accountId }),
      closeChangeServer: () => set({ changeServerAccountId: null }),

      // Backup notification preferences
      backupNotifyOnSuccess: true,
      backupNotifyOnFailure: true,

      // Time Capsule actions
      setSnapshotAutoEnabled: (val) => set({ snapshotAutoEnabled: val }),
      setSnapshotCadence: (cadence) => set({ snapshotCadence: cadence }),

      // Daemon actions
      setDaemonMode: (mode) => set({ daemonMode: mode }),
      setLogVerbosity: (verbosity) => set({ logVerbosity: verbosity === 'verbose' ? 'verbose' : 'standard' }),
      setLastBugReportAt: (at) => set({ lastBugReportAt: at }),

      // Global backup actions
      setBackupGlobalEnabled: (val) => set({ backupGlobalEnabled: val }),
      setBackupMailboxConcurrency: value => {
        if (!hasPremiumAccess(get().billingProfile)) return;
        set({ backupMailboxConcurrency: normalizeBackupMailboxConcurrency(value) });
      },
      setBackupGlobalConfig: (config) => set(state => ({
        backupGlobalConfig: { ...state.backupGlobalConfig, ...config }
      })),
      setBackupCustomPath: (path) => set({ backupCustomPath: path }),
      setExternalBackupLocation: (loc) => set({ externalBackupLocation: loc }),
      setVaultStatus: (status) => set({ vaultStatus: status }),

      // Per-account backup actions
      setBackupSchedule: (accountId, config) => set(state => ({
        backupSchedules: { ...state.backupSchedules, [accountId]: config }
      })),

      setBackupMode: (accountId, patch) => set(state => ({
        backupModes: { ...state.backupModes, [accountId]: { ...state.backupModes?.[accountId], ...patch } }
      })),

      setTransferHoverEnabled: (enabled) => set({ transferHoverEnabled: !!enabled }),

      // Per-account transfer limit actions
      setTransferLimit: (accountId, patch) => set(state => ({
        transferLimits: {
          ...state.transferLimits,
          [accountId]: { ...(state.transferLimits[accountId] || {}), ...patch },
        }
      })),

      removeBackupSchedule: (accountId) => set(state => {
        const { [accountId]: _, ...rest } = state.backupSchedules;
        const { [accountId]: _mode, ...backupModes } = state.backupModes || {};
        return { backupSchedules: rest, backupModes };
      }),

      setBackupNotifyOnSuccess: (val) => set({ backupNotifyOnSuccess: val }),
      setBackupNotifyOnFailure: (val) => set({ backupNotifyOnFailure: val }),

      // Per-account mailbox memory
      getLastMailbox: (accountId) => get().lastMailboxPerAccount[accountId] || 'INBOX',
      setLastMailbox: (accountId, mailbox) => set({
        lastMailboxPerAccount: { ...get().lastMailboxPerAccount, [accountId]: mailbox }
      }),

      markGraphFolderKeysAdopted: (accountId) => set({
        graphFolderKeysAdopted: { ...get().graphFolderKeysAdopted, [accountId]: true }
      }),

      markGraphFolderKeysAdoptedFromListing: (accountId) => set({
        graphFolderKeysAdoptedFromListing: { ...get().graphFolderKeysAdoptedFromListing, [accountId]: true }
      }),

      // Account order management
      setAccountOrder: (order) => set({ accountOrder: order }),
      setAccountListWidth: (width) => set({ accountListWidth: Math.max(ACCOUNT_LIST_MIN_WIDTH, Math.round(Number(width) || 0)) }),
      getOrderedAccounts: (accounts) => {
        const order = get().accountOrder;
        if (!order.length) return accounts;
        const orderMap = new Map(order.map((id, i) => [id, i]));
        return [...accounts].sort((a, b) => {
          const ai = orderMap.has(a.id) ? orderMap.get(a.id) : Infinity;
          const bi = orderMap.has(b.id) ? orderMap.get(b.id) : Infinity;
          return ai - bi;
        });
      },

      // Set cache limit
      setCacheLimitMB: (limit) => {
        set({ cacheLimitMB: limit });
      },

      // Custom categories
      addCustomCategory: (name) => {
        const current = get().customCategories;
        const trimmed = name.trim();
        if (trimmed && !current.includes(trimmed)) {
          set({ customCategories: [...current, trimmed] });
        }
      },
      removeCustomCategory: (name) => {
        set({ customCategories: get().customCategories.filter(c => c !== name) });
      },

      // Set local cache duration (validates: 0 (all), 1, 3, 6, or 12 months)
      setLocalCacheDurationMonths: (months) => {
        const validValues = [0, 1, 3, 6, 12]; // 0 = cache all emails
        if (validValues.includes(months)) {
          set({ localCacheDurationMonths: months });
        }
      },
      
      // Hoarder is Premium: refused without it. An existing 'hoarder' is never
      // rewritten here, so a lapse or a grandfathered free Hoarder keeps it.
      setFetchMode: (mode) => {
        if (!FETCH_MODES.includes(mode) || mode === get().fetchMode) return;
        if (mode === 'hoarder' && !hasPremiumAccess(get().billingProfile)) return;
        set({ fetchMode: mode });
      },
      // null = use the default.
      setAccountFetchMode: (accountId, mode) => {
        if (!accountId || (mode !== null && !FETCH_MODES.includes(mode))) return;
        if (mode === 'hoarder' && !hasPremiumAccess(get().billingProfile)) return;
        set(state => {
          const { [accountId]: _, ...rest } = state.fetchModes || {};
          return { fetchModes: mode ? { ...rest, [accountId]: mode } : rest };
        });
      },

      // Signature management
      setSignature: (accountId, signature) => {
        set(state => ({
          signatures: {
            ...state.signatures,
            [accountId]: signature
          }
        }));
      },
      
      getSignature: (accountId) => {
        return get().signatures[accountId] || { html: '', text: '', enabled: false };
      },
      
      // Display name management
      setDisplayName: (accountId, name) => {
        set(state => ({
          displayNames: {
            ...state.displayNames,
            [accountId]: name
          }
        }));
      },
      
      getDisplayName: (accountId) => {
        return get().displayNames[accountId] || '';
      },

      // Send-as address management — the outgoing identity only. IMAP/SMTP
      // still authenticate as account.email, which stays the account key.
      setSendAsAddress: (accountId, address) => {
        set(state => ({
          sendAsAddresses: {
            ...state.sendAsAddresses,
            [accountId]: (address || '').trim()
          }
        }));
      },

      getSendAsAddress: (accountId) => {
        return get().sendAsAddresses?.[accountId] || '';
      },

      // Aliases: the addresses an account may send as besides its login.
      // `loginEmail` leaves the login out, for a list saved before the login
      // was known (legacyAliasesPatch).
      getAliases: (accountId, loginEmail = '') => {
        const login = (loginEmail || '').trim().toLowerCase();
        const list = get().aliases?.[accountId] || [];
        return login ? list.filter(a => (a?.address || '').trim().toLowerCase() !== login) : list;
      },

      // Only the name and the signature can change: an alias with another address is another alias.
      updateAlias: (accountId, address, patch = {}) => {
        const k = (address || '').trim().toLowerCase();
        const list = get().aliases?.[accountId] || [];
        const index = list.findIndex(a => (a?.address || '').trim().toLowerCase() === k);
        if (!k || index < 0) return false;
        const next = [...list];
        if (typeof patch.name === 'string') next[index] = { ...next[index], name: patch.name.trim() };
        // `signature` is the alias's own ({ html, text }); null hands it back
        // to the account's. An own signature always signs, so it carries no
        // Enable switch of its own: an empty one signs nothing.
        if (patch.signature === null) {
          const { signature: _dropped, ...rest } = next[index];
          next[index] = rest;
        } else if (patch.signature && typeof patch.signature === 'object') {
          next[index] = { ...next[index], signature: { html: patch.signature.html || '', text: patch.signature.text || '' } };
        }
        set(state => ({ aliases: { ...state.aliases, [accountId]: next } }));
        return true;
      },

      setLastComposeIdentity: (accountId, address) => {
        set({ lastComposeIdentity: { accountId, address: (address || '').trim() } });
      },
      setComposeContextVisible: (visible) => set({ composeContextVisible: Boolean(visible) }),
      setComposeContextSplit: (ratio) => set({ composeContextSplit: Number.isFinite(ratio) ? Math.min(0.9, Math.max(0.1, ratio)) : null }),
      setComposeSize: (size) => set({ composeSize: clampComposeSize(size) }),
      // The window's floor (720x420) is the one its native min size enforces.
      setSettingsWindowSize: (size) => set({ settingsWindowSize:
        Number.isFinite(size?.width) && Number.isFinite(size?.height)
          ? { width: Math.round(Math.max(size.width, 720)), height: Math.round(Math.max(size.height, 420)) }
          : null }),
      setCloseToTray: (enabled) => set({ closeToTray: Boolean(enabled) }),
      setComposeOpenMode: (mode) => set({ composeOpenMode: mode === 'window' ? 'window' : 'app' }),

      setAccountGroup: (accountId, rawName, liveAccountIds) => set(state => {
        const accountGroups = Object.fromEntries(Object.entries(state.accountGroups)
          .filter(([id]) => !liveAccountIds || liveAccountIds.includes(id)));
        const name = resolveGroupName(rawName, [...Object.values(accountGroups).filter(Boolean), ...(state.accountGroupList || [])]);
        if (name) accountGroups[accountId] = name;
        else delete accountGroups[accountId];
        if (!name || (state.accountGroupList || []).some(known => known.toLocaleLowerCase() === name.toLocaleLowerCase())) return { accountGroups };
        return { accountGroups, accountGroupList: normalizeGroupList([...(state.accountGroupList || []), name]) };
      }),
      // 'ok', 'exists' (the name is taken, whatever its case), 'limit' (100 groups) or 'invalid'.
      createAccountGroup: (rawName) => {
        const name = normalizeGroupName(rawName);
        const state = get();
        if (!name) return 'invalid';
        if (allGroups(state.accountGroups, state.accountGroupList).some(group => group.name.toLocaleLowerCase() === name.toLocaleLowerCase())) return 'exists';
        if ((state.accountGroupList || []).length >= 100) return 'limit';
        set({ accountGroupList: [...(state.accountGroupList || []), name] });
        return 'ok';
      },
      deleteAccountGroup: (rawName) => set(state => {
        const key = groupColorKey(normalizeGroupName(rawName));
        if (!key) return {};
        const isIt = value => typeof value === 'string' && value.toLocaleLowerCase() === key;
        const withoutKey = map => Object.fromEntries(Object.entries(map || {}).filter(([name]) => name.toLocaleLowerCase() !== key));
        return {
          accountGroups: Object.fromEntries(Object.entries(state.accountGroups).filter(([, value]) => !isIt(value))),
          accountGroupList: (state.accountGroupList || []).filter(name => !isIt(name)),
          accountGroupColors: withoutKey(state.accountGroupColors),
          accountGroupIcons: withoutKey(state.accountGroupIcons),
          collapsedAccountGroups: withoutKey(state.collapsedAccountGroups),
        };
      }),
      // One `set`, so a reader never sees a half-renamed group.
      renameAccountGroup: (rawOld, rawNew) => {
        const state = get();
        const oldName = normalizeGroupName(rawOld);
        const newName = normalizeGroupName(rawNew);
        if (!oldName || !newName) return 'invalid';
        const oldKey = oldName.toLocaleLowerCase();
        const newKey = newName.toLocaleLowerCase();
        const groups = allGroups(state.accountGroups, state.accountGroupList);
        if (!groups.some(group => group.name.toLocaleLowerCase() === oldKey)) return 'invalid';
        if (newKey !== oldKey && groups.some(group => group.name.toLocaleLowerCase() === newKey)) return 'exists';
        const moveKey = (map, to) => {
          const out = {};
          for (const [name, value] of Object.entries(map || {})) out[name.toLocaleLowerCase() === oldKey ? to : name] = value;
          return out;
        };
        const list = (state.accountGroupList || []).map(name => name.toLocaleLowerCase() === oldKey ? newName : name);
        set({
          accountGroups: Object.fromEntries(Object.entries(state.accountGroups)
            .map(([id, value]) => [id, typeof value === 'string' && value.toLocaleLowerCase() === oldKey ? newName : value])),
          accountGroupList: list.some(name => name === newName) ? list : normalizeGroupList([...list, newName]),
          accountGroupColors: moveKey(state.accountGroupColors, newKey),
          accountGroupIcons: moveKey(state.accountGroupIcons, newKey),
          collapsedAccountGroups: moveKey(state.collapsedAccountGroups, newName),
        });
        return 'ok';
      },
      setAccountGroupIcon: (name, icon) => set(state => {
        const key = groupColorKey(normalizeGroupName(name));
        if (!key) return {};
        if (icon === null || icon === undefined || icon === '') {
          if (!Object.hasOwn(state.accountGroupIcons || {}, key)) return {};
          const { [key]: _, ...rest } = state.accountGroupIcons;
          return { accountGroupIcons: rest };
        }
        const clean = normalizeGroupIcon(icon);
        return clean ? { accountGroupIcons: { ...state.accountGroupIcons, [key]: clean } } : {};
      }),
      toggleAccountFolded: (id) => set(state => {
        if (typeof id !== 'string' || !id) return {};
        const mode = foldMode(state);
        return { foldedAccounts: withFolded(state.foldedAccounts, id, !isFoldedAccount(state.foldedAccounts, id, mode), mode) };
      }),
      setAllFolded: (ids, folded) => set(state => {
        let next = state.foldedAccounts || {};
        for (const id of Array.isArray(ids) ? ids : []) next = withFolded(next, id, !!folded, foldMode(state));
        return { foldedAccounts: next };
      }),
      togglePinnedFolder: (accountId, path) => set(state => {
        if (typeof accountId !== 'string' || !accountId || typeof path !== 'string' || !path) return {};
        const current = state.pinnedFolders?.[accountId] || [];
        const next = current.includes(path) ? current.filter(item => item !== path) : [...current, path];
        const { [accountId]: _, ...rest } = state.pinnedFolders || {};
        return { pinnedFolders: normalizePinnedFolders(next.length ? { ...rest, [accountId]: next } : rest) };
      }),
      // A renamed or deleted folder leaves its pin behind; the mailbox list load drops it.
      prunePinnedFolders: (accountId, existingPaths) => set(state => {
        const current = state.pinnedFolders?.[accountId];
        if (!current?.length || !Array.isArray(existingPaths)) return {};
        const live = new Set(existingPaths);
        const next = current.filter(path => live.has(path));
        if (next.length === current.length) return {};
        const { [accountId]: _, ...rest } = state.pinnedFolders;
        return { pinnedFolders: next.length ? { ...rest, [accountId]: next } : rest };
      }),
      setAccountGroupsCollapsed: (names, collapsed) => set(state => {
        const next = { ...state.collapsedAccountGroups };
        for (const name of names) if (collapsed) next[name] = true; else delete next[name];
        return { collapsedAccountGroups: normalizeCollapsedGroups(next) };
      }),
      toggleAccountGroupCollapsed: (name) => set(state => {
        if (typeof name !== 'string' || !name || name.length > 40) return {};
        const collapsedAccountGroups = { ...state.collapsedAccountGroups, [name]: true };
        if (Object.hasOwn(state.collapsedAccountGroups, name)) delete collapsedAccountGroups[name];
        return { collapsedAccountGroups: normalizeCollapsedGroups(collapsedAccountGroups) };
      }),

      setAccountGroupColor: (name, color) => set(state => {
        const key = groupColorKey(name);
        if (!key || key.length > 40 || !isGroupColor(color)) return {};
        return { accountGroupColors: { ...state.accountGroupColors, [key]: color.toLowerCase() } };
      }),
      clearAccountGroupColor: (name) => set(state => {
        const key = groupColorKey(name);
        if (!Object.hasOwn(state.accountGroupColors || {}, key)) return {};
        const { [key]: _, ...rest } = state.accountGroupColors;
        return { accountGroupColors: rest };
      }),
      setSidebarGroupStyle: (style) => set({ sidebarGroupStyle: normalizeGroupStyle(style) }),

      // Account color management
      setAccountColor: (accountId, color) => {
        set(state => ({
          accountColors: { ...state.accountColors, [accountId]: color }
        }));
      },
      // Only a picture (a small image data URL) is kept, never a path: anything else changes nothing.
      setAccountImage: (accountId, image) => {
        if (!accountId || !isAccountImage(image)) return;
        set(state => ({ accountImages: { ...state.accountImages, [accountId]: image } }));
      },
      clearAccountImage: (accountId) => {
        set(state => {
          const { [accountId]: _, ...rest } = state.accountImages || {};
          return { accountImages: rest };
        });
      },
      setGravatarEnabled: (on) => set({ gravatarEnabled: !!on }),
      clearAccountColor: (accountId) => {
        set(state => {
          const { [accountId]: _, ...rest } = state.accountColors;
          return { accountColors: rest };
        });
      },

      // Hidden account management
      setAccountHidden: (accountId, hidden) => {
        set(state => {
          if (hidden) {
            return { hiddenAccounts: { ...state.hiddenAccounts, [accountId]: true } };
          }
          const { [accountId]: _, ...rest } = state.hiddenAccounts;
          return { hiddenAccounts: rest };
        });
      },
      isAccountHidden: (accountId) => !!get().hiddenAccounts[accountId],
      dismissGraphImapNotice: (accountId) => set(state => ({
        graphImapNoticeDismissed: { ...state.graphImapNoticeDismissed, [accountId]: true },
      })),
      markConnectionAlertsShown: (ids, at = Date.now()) => set(state => ({
        connectionAlertsShownAt: { ...state.connectionAlertsShownAt, ...Object.fromEntries(ids.map(id => [id, at])) },
      })),
      setTransportRefusal: (accountId, key) => set(state => {
        const { [accountId]: _, ...rest } = state.transportRefusals || {};
        return { transportRefusals: key ? { ...rest, [accountId]: key } : rest };
      }),
      toggleNotesAccount: (accountId) => set(state => {
        const { [accountId]: off, ...rest } = state.notesHiddenAccounts || {};
        return { notesHiddenAccounts: off ? rest : { ...rest, [accountId]: true } };
      }),
      setNotesHiddenAccounts: (notesHiddenAccounts) => set({ notesHiddenAccounts }),

      // Undo send settings
      setUndoSendEnabled: (enabled) => set({ undoSendEnabled: enabled }),
      setUndoSendDelay: (delay) => set({ undoSendDelay: delay }),
      setSendDelay: (seconds) => set({ sendDelay: seconds, undoSendEnabled: seconds > 0, undoSendDelay: seconds }),

      // Compose spellcheck
      setSpellcheckEnabled: (enabled) => set({ spellcheckEnabled: !!enabled }),

      // Email sync settings
      setRefreshInterval: (minutes) => set({ refreshInterval: minutes }),
      setRefreshOnLaunch: (enabled) => set({ refreshOnLaunch: enabled }),
      setLastRefreshTime: (time) => set({ lastRefreshTime: time }),

      // Notification settings
      setNotificationEnabled: (enabled) => set((state) => ({
        notificationSettings: { ...state.notificationSettings, enabled },
      })),

      setNotificationShowPreview: (show) => set((state) => ({
        notificationSettings: { ...state.notificationSettings, showPreview: show },
      })),

      setNotificationSound: (sound) => set((state) => ({
        notificationSettings: { ...state.notificationSettings, sound: normalizeNotificationSound(sound) },
      })),

      setAccountNotificationEnabled: (accountId, enabled) => (markNotifyEdit(accountId, 'enabled'), set((state) => ({
        notificationSettings: {
          ...state.notificationSettings,
          accounts: {
            ...state.notificationSettings.accounts,
            [accountId]: {
              ...(state.notificationSettings.accounts[accountId] || { enabled: true, folders: ['INBOX'] }),
              enabled,
            },
          },
        },
      }))),

      setAccountNotificationFolders: (accountId, folders) => (markNotifyEdit(accountId, 'folders'), set((state) => ({
        notificationSettings: {
          ...state.notificationSettings,
          accounts: {
            ...state.notificationSettings.accounts,
            [accountId]: {
              ...(state.notificationSettings.accounts[accountId] || { enabled: true, folders: ['INBOX'] }),
              folders,
            },
          },
        },
      }))),

      setAccountQuietHours: (accountId, quietHours) => (markNotifyEdit(accountId, 'quietHours'), set((state) => ({
        notificationSettings: {
          ...state.notificationSettings,
          accounts: {
            ...state.notificationSettings.accounts,
            [accountId]: {
              ...(state.notificationSettings.accounts[accountId] || { enabled: true, folders: ['INBOX'] }),
              quietHours,
            },
          },
        },
      }))),

      // 'both' is kept too: copied to another device, it takes back what that one had.
      setViewNotifications: (viewId, place) => set((state) => ({
        viewNotifications: normalizeViewNotifications({ ...state.viewNotifications, [viewId]: place }),
      })),

      addImportantSender: (match, throughQuietHours = true) => set((state) => {
        const m = String(match || '').trim();
        if (!m) return state;
        const list = state.notificationSettings.importantSenders || [];
        if (list.some(e => e.match.toLowerCase() === m.toLowerCase())) return state;
        return {
          notificationSettings: {
            ...state.notificationSettings,
            importantSenders: [...list, { match: m, throughQuietHours }],
          },
        };
      }),

      removeImportantSender: (match) => set((state) => ({
        notificationSettings: {
          ...state.notificationSettings,
          importantSenders: (state.notificationSettings.importantSenders || []).filter(e => e.match !== match),
        },
      })),

      setImportantSenderThroughQuietHours: (match, throughQuietHours) => set((state) => ({
        notificationSettings: {
          ...state.notificationSettings,
          importantSenders: (state.notificationSettings.importantSenders || [])
            .map(e => e.match === match ? { ...e, throughQuietHours } : e),
        },
      })),

      // Badge settings
      setBadgeEnabled: (enabled) => set({ badgeEnabled: enabled }),
      setBadgeMode: (mode) => set({ badgeMode: mode }),

      // Mark as read settings
      setSettingsAdvanced: (on) => set({ settingsAdvanced: !!on }),
      setConfirmBeforeDelete: (confirm) => set({ confirmBeforeDelete: !!confirm }),
      setDeleteAction: (action) => set({ deleteAction: action === 'everywhere' ? 'everywhere' : 'trash' }),
      setConfirmDeleteEverywhere: (confirm) => set({ confirmDeleteEverywhere: !!confirm }),
      setMarkAsReadMode: (mode) => set({ markAsReadMode: mode }),
      setMarkAsReadDelay: (delay) => set({ markAsReadDelay: delay }),
      setAfterDeleteSelect: (mode) => set({ afterDeleteSelect: mode }),
      setAfterDeleteSameAccount: (on) => set({ afterDeleteSameAccount: !!on }),
      setDeletedRetentionDays: (days) => set({ deletedRetentionDays: days }),
      setTrackpadSwipeEnabled: (enabled) => set({ trackpadSwipeEnabled: !!enabled }),
      setSwipeAction: (side, action) => {
        if (!SWIPE_ACTIONS.includes(action)) return;
        if (side === 'left') set({ swipeLeftAction: action });
        else if (side === 'right') set({ swipeRightAction: action });
      },
      setUpdateTrack: (track) => set({ updateTrack: track }),

      setDaemonAlwaysOn: (on) => set({ daemonAlwaysOn: !!on }),
      setAutoDownloadAttachments: (on) => set({ autoDownloadAttachments: on }),
      setAttachmentReminder: (on) => set({ attachmentReminder: !!on }),
      setPreviewTextRecognition: (on) => set({ previewTextRecognition: !!on }),

      // Layout settings
      setLayoutMode: (mode) => set({ layoutMode: mode }),
      setViewStyle: (style) => set({ viewStyle: style }),
      setEmailListStyle: (style) => set({ emailListStyle: style }),
      setListPreviewLines: (lines) => set({ listPreviewLines: normalizeListPreviewLines(lines) }),
      // Unknown keys (redact) are dropped; an own image keeps the previous background.
      setSocialExport: (patch) => set(state => {
        const next = { ...state.socialExport, ...patch };
        if (patch?.background?.type === 'image') next.background = state.socialExport.background;
        return { socialExport: normalizeSocialExport(next) };
      }),
      setListDensity: (density) => set({ listDensity: normalizeListDensity(density) }),
      setEmailListGrouping: (grouping) => set({ emailListGrouping: grouping }),
      setInsightsPreferences: value => set({ insightsPreferences: normalizeInsightsPreferences(value) }),
      // Changing the endpoint URL points `endpointConsented` at a NEW
      // destination, so it resets unless the caller explicitly sets it in
      // the same patch (AiContextPreview's confirm does exactly that).
      setAiSettings: (patch) => set(state => {
        const next = { ...state.aiSettings, ...patch };
        if (patch.endpointUrl !== undefined && patch.endpointUrl !== state.aiSettings.endpointUrl
          && patch.endpointConsented === undefined) {
          next.endpointConsented = false;
        }
        return { aiSettings: next };
      }),
      dismissQuickReplyThread: (key) => set(state => {
        if (!key) return {};
        // ponytail: last-200 cap, same idea as normalizeExplorerPaths above —
        // a session with more open threads than that re-shows chips on the
        // oldest ones instead of growing the map forever.
        const entries = Object.entries({ ...state.dismissedQuickReplyThreads, [key]: true }).slice(-200);
        return { dismissedQuickReplyThreads: Object.fromEntries(entries) };
      }),
      setEmailListView: value => set({ emailListView: normalizeEmailListView(value) }),
      setListTimelineVisible: value => set({ listTimelineVisible: Boolean(value) }),
      setHideViewMail: value => set({ hideViewMail: Boolean(value) }),
      setHideViewMailViews: ids => set({
        hideViewMailViews: [...new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id) : [])],
      }),
      // null drops the account's own pick, so it follows the all-accounts one.
      setHideViewMailForAccount: (accountId, ids) => set(state => {
        if (typeof accountId !== 'string' || !accountId) return state;
        const next = { ...(state.hideViewMailByAccount || {}) };
        if (ids === null) {
          if (!(accountId in next)) return state;
          delete next[accountId];
        } else {
          next[accountId] = [...new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id) : [])];
        }
        return { hideViewMailByAccount: next };
      }),
      // null drops the folder's own pick, so it follows the all-folders one.
      setHideViewMailForMailbox: (accountId, mailbox, ids) => set(state => {
        if (typeof accountId !== 'string' || !accountId || typeof mailbox !== 'string' || !mailbox) return state;
        const all = state.hideViewMailByMailbox || {};
        const perAccount = { ...(all[accountId] || {}) };
        if (ids === null) {
          if (!(mailbox in perAccount)) return state;
          delete perAccount[mailbox];
        } else {
          perAccount[mailbox] = [...new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id) : [])];
        }
        const next = { ...all };
        if (Object.keys(perAccount).length) next[accountId] = perAccount; else delete next[accountId];
        return { hideViewMailByMailbox: next };
      }),
      setExplorerGrouping: value => set({ explorerGrouping: normalizeExplorerGrouping(value) }),
      setExplorerDateDepth: value => set({ explorerDateDepth: normalizeExplorerDateDepth(value) }),
      setExplorerPath: (scope, path) => set(state => {
        // Reinsert the touched scope so the bounded history evicts the oldest.
        const paths = { ...state.explorerPaths };
        delete paths[scope];
        return { explorerPaths: normalizeExplorerPaths({ ...paths, [scope]: path }) };
      }),
      /// `stamp` is the view's saved presentation the change was made against:
      /// a change against an older one starts over instead of merging into it.
      // `defaults` is the view's saved layout (viewStore's `viewDefaults`): a
      // choice set back to it is dropped rather than stored, and an entry
      // left with no choice goes too, so the map never holds a no-op.
      setViewOverride: (id, stamp, patch, defaults = {}) => set(state => {
        const overrides = { ...state.viewOverrides };
        const next = { ...(overrides[id]?.stamp === stamp ? overrides[id] : { stamp }), ...patch };
        for (const key of Object.keys(patch)) {
          if (key in defaults && next[key] === defaults[key]) delete next[key];
        }
        delete overrides[id];
        if (Object.keys(next).some(key => key !== 'stamp')) overrides[id] = next;
        return { viewOverrides: normalizeViewOverrides(overrides) };
      }),
      clearViewOverride: id => set(state => {
        const overrides = { ...state.viewOverrides };
        delete overrides[id];
        return { viewOverrides: overrides };
      }),
      setThreadReaderLayout: (layout) => set({ threadReaderLayout: layout }),
      setThreadSortOrder: (order) => set({ threadSortOrder: order }),
      setThreadMode: (mode) => set({ threadMode: mode }),
      setEmailRowHighlight: (mode) => set({ emailRowHighlight: mode }),
      setAccountRowMarks: (marks) => set({ accountRowMarks: normalizeAccountRowMarks(marks) }),
      setDateFormat: (value) => set({ dateFormat: value }),
      setCustomDateFormat: (value) => set({ customDateFormat: value }),
      setTimeFormat: (value) => set({ timeFormat: value }),
      toggleViewsSection: () => set(state => ({ viewsSectionCollapsed: !state.viewsSectionCollapsed })),
      setViewCountMode: (mode) => set({ viewCountMode: normalizeViewCountMode(mode) }),
      setViewFolderMode: (mode) => set({ viewFolderMode: normalizeViewFolderMode(mode) }),
      toggleViewFoldersOpen: (id) => set(state => {
        if (typeof id !== 'string' || !id) return {};
        const { [id]: open, ...rest } = state.viewFoldersOpen || {};
        return { viewFoldersOpen: open ? rest : { ...rest, [id]: true } };
      }),
      toggleRecentSearches: () => set(state => ({ recentSearchesCollapsed: !state.recentSearchesCollapsed })),
      setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
      toggleSidebarCollapsed: () => set(state => ({ sidebarCollapsed: !state.sidebarCollapsed })),
      setSidebarAccountsRatio: (ratio) => set({ sidebarAccountsRatio: Math.max(0.1, Math.min(0.85, ratio)) }),
      setSidebarStyle: (style) => set({ sidebarStyle: style === 'tagcloud' ? 'tagcloud' : 'list' }),
      setSidebarAccounts: (accounts) => {
        if (accounts !== 'list' && accounts !== 'switcher') return;
        // The folder choice stays as picked: a switcher only draws the tree and nested as separate
        // (normalizeSidebarParts), and going back to the list gives them back.
        set({ sidebarAccounts: accounts });
      },
      // Folders under the account need the account list: refused while the switcher is chosen.
      setSidebarFolders: (folders) => set(state => {
        const next = normalizeSidebarParts(state.sidebarAccounts, folders);
        return next.sidebarFolders === folders ? next : {};
      }),
      // One shortcut (`key`, `hidden`), or the whole map (Settings > Appearance > Layout).
      setSidebarHidden: (key, hidden) => {
        if (key && typeof key === 'object') { set({ sidebarHidden: normalizeSidebarHidden(key) }); return; }
        if (!SIDEBAR_SHORTCUTS.includes(key) && !SIDEBAR_ITEMS.includes(key)) return;
        set({ sidebarHidden: { ...normalizeSidebarHidden(get().sidebarHidden), [key]: hidden === true } });
      },
      setSidebarShortcutsAt: (at) => set({ sidebarShortcutsAt: normalizeShortcutsAt(at) }),
      setSidebarFooter: (shown) => set({ sidebarFooter: shown !== false }),
      setSidebarProgressAt: (at) => set({ sidebarProgressAt: normalizeProgressAt(at) }),
      setBubblesLift: (share) => set({ bubblesLift: normalizeBubblesLift(share) }),
      setSidebarFolderHeight: (px) => set({ sidebarFolderHeight: normalizeFolderHeight(px) ?? MIN_FOLDER_HEIGHT }),
      setSidebarDensity: (density) => set({ sidebarDensity: normalizeSidebarDensity(density) }),
      setFolderIconStyle: (style) => set({ folderIconStyle: normalizeFolderIconStyle(style) }),
      // null clears the pick; an invalid colour is ignored, not stored.
      setFolderIconColor: (accountId, path, color) => set(state => {
        const key = folderColorKey(accountId, path);
        const { [key]: _old, ...rest } = state.folderIconColors;
        if (!color) return { folderIconColors: rest };
        const picked = normalizeFolderIconColors({ [key]: color });
        return picked[key] ? { folderIconColors: { ...rest, ...picked } } : {};
      }),
      setSidebarBackupStatusLocation: (location) => set({ sidebarBackupStatusLocation: normalizeSidebarBackupStatusLocation(location) }),
      setExpandedFolders: (accountId, paths) => set(state => ({
        expandedFolders: { ...state.expandedFolders, [accountId]: [...paths] },
      })),
      setSignatureDisplay: (mode) => set({ signatureDisplay: mode }),
      setActionButtonDisplay: (mode) => set({ actionButtonDisplay: mode }),
      setAppIcon: (appIcon) => { if (APP_ICON_NAMES.includes(appIcon)) set({ appIcon }); },
      setEmailViewerTheme: (mode) => set({ emailViewerTheme: mode }),
      setEmailRenderer: (v) => set({ emailRenderer: normalizeEmailRenderer(v) }),
      setBlitzGpu: (v) => set({ blitzGpu: v === true }),
      setShowMenuBar: (visible) => set({ showMenuBar: visible !== false }),
      setAppFont: (id) => set({ appFont: normalizeAppFont(id) }),
      setTextScale: (value) => set({ textScale: normalizeTextScale(value) }),
      setQuickActionSurface: (surface, scope, config) => set(state => ({
        quickActions: setQuickActionSurface(state.quickActions, surface, scope, config),
      })),
      setQuickActionStyle: (surface, scope, updates) => set(state => ({
        quickActions: setQuickActionStyle(state.quickActions, surface, scope, updates),
      })),
      setQuickActionStyleLink: (scope, linked, sourceSurface) => set(state => ({
        quickActions: setQuickActionStyleLink(state.quickActions, scope, linked, sourceSurface),
      })),
      resetQuickActionScope: (scope, surface) => set(state => ({
        quickActions: resetQuickActionScope(state.quickActions, scope, surface),
      })),
      resetQuickActions: () => set({ quickActions: normalizeQuickActions(DEFAULT_QUICK_ACTIONS) }),
      applyQuickActionPreset: (presetId, scope = null) => set(state => ({
        quickActions: applyQuickActionPreset(state.quickActions, scope, presetId),
      })),
      setListPaneSize: (size) => set({ listPaneSize: size }),
      setListPaneHeight: (size) => set({ listPaneHeight: size }),
      setViewerPaneSize: (size) => set({ viewerPaneSize: size }),

      // Onboarding
      // Finishing clears the skipped step; so does a reset (Help > Reset
      // onboarding), which starts over on the first screen. Only
      // `resumeOnboarding` carries on from where the tour was skipped.
      setOnboardingComplete: (complete) => set({
        onboardingComplete: complete,
        onboardingSkippedAt: null,
        ...(complete ? { onboardingCompletedAt: Date.now() } : {}),
      }),
      skipOnboarding: (step) => set({
        onboardingComplete: true,
        onboardingCompletedAt: Date.now(),
        onboardingSkippedAt: step || 'splash',
      }),
      resumeOnboarding: () => set({ onboardingComplete: false }),
      dismissOnboardingResume: () => set({ onboardingResumeDismissed: true }),
      markSearchOperatorsHintSeen: () => set({ searchOperatorsHintSeen: true }),

      // Search settings
      setSearchHistoryLimit: (limit) => set({ searchHistoryLimit: Math.min(500, Math.max(20, limit)) }),
      setSearchMailboxConcurrency: value => {
        if (!hasPremiumAccess(get().billingProfile)) return;
        set({ searchMailboxConcurrency: normalizeSearchMailboxConcurrency(value) });
      },
      addSearchToHistory: (query) => {
        if (!query || !query.trim()) return;
        const trimmed = query.trim();
        set(state => {
          // Remove duplicate if exists, then add to front. `FROM:x` and
          // `from:x` are one search, so the latest spelling wins.
          const same = trimmed.toLowerCase();
          const filtered = state.searchHistory.filter(q => q.trim().toLowerCase() !== same);
          const newHistory = [trimmed, ...filtered].slice(0, state.searchHistoryLimit);
          return { searchHistory: newHistory };
        });
      },
      removeSearchFromHistory: (query) => {
        set(state => ({
          searchHistory: state.searchHistory.filter(q => q !== query)
        }));
      },
      clearSearchHistory: () => set({ searchHistory: [] }),

      // Filter history settings
      setFilterHistoryPeriodDays: (days) => set({ filterHistoryPeriodDays: Math.min(365, Math.max(30, days)) }),
      setTopFiltersLimit: (limit) => set({ topFiltersLimit: Math.min(50, Math.max(1, limit)) }),

      // Track filter usage
      addFilterUsage: (filterType, filterValue) => {
        if (!filterValue) return;
        set(state => {
          const entry = {
            type: filterType, // 'sender', 'folder', 'dateRange', 'hasAttachments'
            value: filterValue,
            timestamp: Date.now()
          };
          // Keep only last 1000 entries to prevent unbounded growth
          const newHistory = [entry, ...state.filterUsageHistory].slice(0, 1000);
          return { filterUsageHistory: newHistory };
        });
      },

      // Get popular filters within the configured period
      getPopularFilters: () => {
        const state = get();
        const cutoffTime = Date.now() - (state.filterHistoryPeriodDays * 24 * 60 * 60 * 1000);

        // Filter to entries within the period
        const recentUsage = state.filterUsageHistory.filter(entry => entry.timestamp >= cutoffTime);

        // Count occurrences by type and value
        const counts = {};
        recentUsage.forEach(entry => {
          const key = `${entry.type}:${entry.value}`;
          counts[key] = (counts[key] || 0) + 1;
        });

        // Convert to array and sort by count
        const sorted = Object.entries(counts)
          .map(([key, count]) => {
            const [type, ...valueParts] = key.split(':');
            return { type, value: valueParts.join(':'), count };
          })
          .sort((a, b) => b.count - a.count)
          .slice(0, state.topFiltersLimit);

        return sorted;
      },

      clearFilterHistory: () => set({ filterUsageHistory: [] }),

      // Email template methods
      addEmailTemplate: (name, body) => set((state) => ({
        emailTemplates: [...state.emailTemplates, {
          id: crypto.randomUUID(),
          name,
          body,
          createdAt: new Date().toISOString(),
        }],
      })),

      updateEmailTemplate: (id, updates) => set((state) => ({
        emailTemplates: state.emailTemplates.map(t =>
          t.id === id ? { ...t, ...updates } : t
        ),
      })),

      removeEmailTemplate: (id) => set((state) => ({
        emailTemplates: state.emailTemplates.filter(t => t.id !== id),
      })),

      reorderEmailTemplates: (templates) => set({ emailTemplates: templates }),

      // Keyboard shortcut methods
      setKeyboardShortcut: (action, keybinding) => set((state) => ({
        keyboardShortcuts: { ...state.keyboardShortcuts, [action]: keybinding },
      })),
      setKeyboardShortcutsEnabled: (enabled) => set({ keyboardShortcutsEnabled: enabled }),
      resetKeyboardShortcuts: () => set({ keyboardShortcuts: { ...DEFAULT_SHORTCUTS } }),

      // Auto-cleanup rule methods
      addCleanupRule: (rule) => {
        if (!hasPremiumAccess(get().billingProfile)) return;
        set((state) => ({
          cleanupRules: [...state.cleanupRules, { ...rule, id: crypto.randomUUID() }],
        }));
      },

      updateCleanupRule: (id, updates) => {
        if (!hasPremiumAccess(get().billingProfile)) return;
        set((state) => ({
          cleanupRules: state.cleanupRules.map(r => r.id === id ? { ...r, ...updates } : r),
        }));
      },

      removeCleanupRule: (id) => set((state) => ({
        cleanupRules: state.cleanupRules.filter(r => r.id !== id),
      })),

      dismissCleanupRulesDisarmed: () => set({ cleanupRulesDisarmed: false }),

      toggleCleanupRule: (id) => {
        if (!hasPremiumAccess(get().billingProfile)) return;
        set((state) => ({
          cleanupRules: state.cleanupRules.map(r =>
            r.id === id ? { ...r, enabled: !r.enabled } : r
          ),
        }));
      },

      // Update notification methods
      setUpdateSnooze: () => set({ updateSnoozeUntil: Date.now() + 24 * 60 * 60 * 1000 }),
      clearUpdateSnooze: () => set({ updateSnoozeUntil: null }),
      setSkippedVersion: (version) => set({ updateSkippedVersion: version }),
      clearSkippedVersion: () => set({ updateSkippedVersion: null }),

      // Reset settings
      resetSettings: () => {
        set({
          cacheLimitMB: 128,
          localCacheDurationMonths: 3,
          fetchMode: 'keepRecent',
          fetchModes: {},
          customCategories: [],
          accountOrder: [],
          accountListWidth: ACCOUNT_LIST_MIN_WIDTH,
          hiddenAccounts: {},
          transportRefusals: {},
          graphImapNoticeDismissed: {},
          connectionAlertsShownAt: {},
          notesHiddenAccounts: {},
          lastMailboxPerAccount: {},
          signatures: {},
          displayNames: {},
          sendAsAddresses: {},
          aliases: {},
          dismissedAliases: {},
          lastComposeIdentity: null,
          accountGroups: {},
          collapsedAccountGroups: {},
          accountGroupColors: {},
          accountGroupIcons: {},
          accountGroupList: [],
          foldedAccounts: {},
          pinnedFolders: {},
          sidebarGroupStyle: 'tinted',
          accountColors: {},
          accountImages: {},
          gravatarEnabled: true,
          defaultSignatureEnabled: true,
          undoSendEnabled: false,
          undoSendDelay: 5,
          autoSaveDrafts: true,
          autoSaveInterval: 30,
          spellcheckEnabled: true,
          refreshInterval: 5,
          refreshOnLaunch: true,
          lastRefreshTime: null,
          notificationSettings: {
            enabled: true,
            showPreview: true,
            sound: 'Glass',
            accounts: {},
            mutedViewIds: [],
            importantSenders: [],
          },
          badgeEnabled: true,
          badgeMode: 'unread',
          markAsReadMode: 'delay',
          markAsReadDelay: 3,
          settingsAdvanced: false,
          confirmBeforeDelete: true,
          deleteAction: 'trash',
          confirmDeleteEverywhere: true,
          afterDeleteSelect: 'none',
          afterDeleteSameAccount: false,
          deletedRetentionDays: 1,
          trackpadSwipeEnabled: true,
          swipeLeftAction: 'archive',
          swipeRightAction: 'toggleRead',
          updateTrack: null,
          daemonAlwaysOn: false,
          layoutMode: 'three-column',
          viewStyle: 'list',
          emailListStyle: 'compact',
          listPreviewLines: 2,
          socialExport: normalizeSocialExport(null),
          listDensity: 'comfortable',
          emailListGrouping: 'chronological',
          emailListView: 'list',
          listTimelineVisible: false,
          hideViewMail: false,
          hideViewMailViews: null,
          hideViewMailByMailbox: {},
          hideViewMailByAccount: {},
          explorerGrouping: 'date',
          explorerDateDepth: 'month',
          explorerPaths: {},
          viewOverrides: {},
          viewNotifications: {},
      insightsPreferences: normalizeInsightsPreferences(),
          threadReaderLayout: 'timeline',
          threadSortOrder: 'oldest-first',
          threadMode: 'expandable',
          emailRowHighlight: 'hover',
          accountRowMarks: DEFAULT_ACCOUNT_ROW_MARKS,
          dateFormat: 'auto',
          customDateFormat: '',
          timeFormat: 'auto',
          signatureDisplay: 'smart',
          actionButtonDisplay: 'icon-label',
          appIcon: 'blue', // See APP_ICON_NAMES
          emailViewerTheme: 'system',
          emailRenderer: 'web',
          blitzGpu: false,
          appFont: DEFAULT_APP_FONT,
          showMenuBar: true,
          textScale: 1,
          sidebarCollapsed: false,
          viewsSectionCollapsed: false,
          viewCountMode: 'unread',
          viewFolderMode: 'fold',
          viewFoldersOpen: {},
          recentSearchesCollapsed: false,
          sidebarStyle: 'list',
          sidebarAccounts: 'list',
          sidebarFolders: 'tabs',
          sidebarDensity: 'compact',
          sidebarHidden: { ...NEW_INSTALL_SIDEBAR_HIDDEN },
          sidebarShortcutsAt: 'top',
          sidebarFooter: false,
          sidebarProgressAt: 'bottom',
          sidebarFolderHeight: null,
          bubblesLift: 0,
          folderIconStyle: 'colorful',
          folderIconColors: {},
          sidebarBackupStatusLocation: 'avatar',
          expandedFolders: {},
          listPaneSize: 420,
          listPaneHeight: 320,
          viewerPaneSize: 50,
          onboardingComplete: false,
          onboardingCompletedAt: null,
          onboardingSkippedAt: null,
          searchHistoryLimit: 20,
          searchMailboxConcurrency: 3,
          backupMailboxConcurrency: 3,
          searchHistory: [],
          filterHistoryPeriodDays: 30,
          topFiltersLimit: 20,
          filterUsageHistory: [],
          updateSnoozeUntil: null,
          updateSkippedVersion: null,
          updateResumeAfterRestart: false,
          emailTemplates: [],
          quickActions: normalizeQuickActions(DEFAULT_QUICK_ACTIONS),
          keyboardShortcuts: { ...DEFAULT_SHORTCUTS },
          keyboardShortcutsEnabled: true,
          billingEmail: '',
          billingProfile: null,
          billingLastChecked: null,
          linkSafetyEnabled: true,
          linkSafetyClickConfirm: true,
          trackerBlockingEnabled: true,
          holdExternalContent: false,
          trackerAlerts: {},
          searchIndexEnabled: true,
          searchIndexReindexOffer: false,
          searchIndexBodies: true,
          searchIndexAttachments: true,
          searchIndexImageText: true,
          previewTextRecognition: false,
          cleanupRules: [],
          cleanupRulesDisarmed: false,
          cleanupLastRun: null,
          activeMigration: null,
          migrationHistory: [],
          incompleteMigration: null,
          activeRestore: null,
          restoreDetected: null,
          restoreDismissedIds: [],
        });
      }
    }),
    {
      name: 'mailvault-settings',
      version: 25,
      storage: createJSONStorage(() => safeStorage),
      migrate: migrateSettings,
      // See _mergePersistedSettings above for why the shortcut map gets its
      // own merge instead of the shallow spread everything else gets.
      merge: _mergePersistedSettings,
      // Migrate existing users from old defaults (5GB or 512MB) down to 128MB
      onRehydrateStorage: () => (state) => {
        if (state && state.cacheLimitMB >= 512) {
          setTimeout(() => useSettingsStore.setState({ cacheLimitMB: 128 }), 0);
        }
        // Migrate old notificationsEnabled → notificationSettings
        if (state && 'notificationsEnabled' in state && !state.notificationSettings) {
          const enabled = state.notificationsEnabled;
          setTimeout(() => useSettingsStore.setState({
            notificationSettings: { enabled, showPreview: true, sound: 'none', accounts: {}, mutedViewIds: [], importantSenders: [] },
            notificationsEnabled: undefined,
          }), 0);
        }
      }
    }
  )
);

// The daemon reads the download mode fresh from the settings file, so a change
// is written first and the daemon woken after (its eviction and Hoarder
// workers). Never throws: a missing daemon picks the change up on its next pass.
export async function notifyFetchModeChanged() {
  // The phone's engine keeps mail by its own offline window: no download mode to tell.
  if (import.meta.env.ARIA_PHONE) return;
  try {
    // A detached window cannot write the file; the main window it relays the
    // change to writes it and wakes the daemon itself.
    if (!safeStorageWritable()) return;
    await flushSafeStorage().catch(e => console.warn('[settings] flush before fetch mode change failed:', e));
    await daemonCall('storage.fetch_mode_changed');
  } catch (e) {
    // No Tauri (browser dev, tests): there is no daemon to tell.
    if (e?.code !== 'NO_TAURI') console.warn('[settings] could not tell the daemon about the download mode:', e?.message || e);
  }
}

const FETCH_MODE_KEYS = ['fetchMode', 'fetchModes', 'localCacheDurationMonths', 'fetchModePremium'];

// One place for every way these keys change: the setters, a detached Settings
// window's relay (a plain setState), a transfer import. `fetchModePremium`
// follows hasPremiumAccess on every billing change. Not during hydration: a
// launch must not wake the workers ahead of their own schedule.
// A Premium flip found while hydrating (the first launch after this update,
// or a subscription that changed while the app was closed) is persisted then,
// and told to the daemon once hydration ends, so Hoarder starts without
// waiting for its next wake. An ordinary launch wakes nothing.
let premiumFlippedWhileHydrating = false;
useSettingsStore.subscribe((state, previous) => {
  const premium = hasPremiumAccess(state.billingProfile);
  if (premium !== state.fetchModePremium) {
    if (!useSettingsStore.persist?.hasHydrated?.()) premiumFlippedWhileHydrating = true;
    useSettingsStore.setState({ fetchModePremium: premium }); // re-enters and notifies
    return;
  }
  if (!useSettingsStore.persist?.hasHydrated?.()) return;
  if (FETCH_MODE_KEYS.some(key => state[key] !== previous[key])) void notifyFetchModeChanged();
});
// A schedule picked in tip 12 before Premium (`pendingBackupSchedule`) turns backups on by itself
// once billing reports Premium, whichever path brings the profile (Billing's refresh, a detached
// window's relay, the address sign-in's plain setState), and only once: it is cleared as it applies.
export function applyPendingBackupSchedule(state = useSettingsStore.getState()) {
  const interval = state.pendingBackupSchedule;
  if (!interval || !hasPremiumAccess(state.billingProfile)) return false;
  useSettingsStore.setState({
    pendingBackupSchedule: null,
    backupGlobalConfig: { ...state.backupGlobalConfig, interval },
    backupGlobalEnabled: true,
  });
  return true;
}
useSettingsStore.subscribe((state, previous) => {
  if (state.pendingBackupSchedule && (state.billingProfile !== previous.billingProfile || state.pendingBackupSchedule !== previous.pendingBackupSchedule)) {
    applyPendingBackupSchedule(state);
  }
});
useSettingsStore.persist?.onFinishHydration?.(() => { applyPendingBackupSchedule(); });
useSettingsStore.persist?.onFinishHydration?.(() => {
  if (!premiumFlippedWhileHydrating) return;
  premiumFlippedWhileHydrating = false;
  // The live state: the listener's argument predates the flip.
  if (useSettingsStore.getState().fetchModePremium) void notifyFetchModeChanged();
});

/**
 * Check whether the premium dev override should be honored.
 * Returns true only when running inside the Tauri desktop app
 * connected to the Vite dev server (npm run tauri:dev).
 */
export function isTauriDevPremiumOverrideEnabled() {
  if (typeof window === 'undefined') return false;
  if (!window.__TAURI__) return false;
  if (!import.meta.env.DEV) return false;
  if (window.location.origin !== 'http://localhost:5173') return false;
  return typeof window.__MAILVAULT_FORCE_PREMIUM__ === 'boolean';
}

/**
 * Derive premium access from a billing profile.
 * - trialing, active, past_due → access
 * - canceled → access only until currentPeriodEnd
 * - incomplete, unpaid → no access
 */
/** True while an unexpired share-to-unlock grant is active (non-MAS reward). */
export function isShareGrantActive() {
  try {
    const g = useSettingsStore.getState().shareGrant;
    return !!(g && g.expiresAt && g.expiresAt > Date.now());
  } catch {
    return false;
  }
}

/**
 * Is tracker blocking actually stripping beacons right now?
 *
 * Two conditions, one answer: the user asked for it AND the subscription is
 * live. Every render site asks this instead of reading `trackerBlockingEnabled`
 * — a stale `true` from a lapsed subscription must not read as protection.
 */
export function isTrackerBlockingActive(state) {
  const s = state || useSettingsStore.getState();
  return !!s?.trackerBlockingEnabled && hasPremiumAccess(s?.billingProfile);
}

function rememberPremiumEmail(email, profile) {
  return email && profile?.hasSubscription ? { billingLastPremiumEmail: email } : {};
}

export function hasPremiumAccess(billingProfile) {
  // Override honored only in Tauri dev mode (npm run tauri:dev)
  if (isTauriDevPremiumOverrideEnabled()) {
    return window.__MAILVAULT_FORCE_PREMIUM__;
  }

  // Share-to-unlock reward grants full premium for its window.
  if (isShareGrantActive()) return true;

  if (!billingProfile?.hasSubscription) return false;
  const { status, currentPeriodEnd, premiumAccess, clientAccessGranted } = billingProfile;

  // When client registration is active, server returns clientAccessGranted
  // which means: subscription is premium AND this device is registered
  if (typeof clientAccessGranted === 'boolean') return clientAccessGranted;

  // Server already computes premiumAccess — trust it if present
  if (typeof premiumAccess === 'boolean') return premiumAccess;
  // Client-side fallback
  if (['trialing', 'active', 'past_due'].includes(status)) return true;
  if (status === 'canceled' && currentPeriodEnd) return new Date(currentPeriodEnd).getTime() > Date.now();
  return false;
}

export function effectiveSearchMailboxConcurrency(state = useSettingsStore.getState()) {
  return hasPremiumAccess(state?.billingProfile)
    ? normalizeSearchMailboxConcurrency(state?.searchMailboxConcurrency)
    : 1;
}

export function effectiveBackupMailboxConcurrency(state = useSettingsStore.getState()) {
  return hasPremiumAccess(state?.billingProfile)
    ? normalizeBackupMailboxConcurrency(state?.backupMailboxConcurrency)
    : 1;
}
