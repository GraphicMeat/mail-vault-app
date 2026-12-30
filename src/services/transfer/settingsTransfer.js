// ── transfer/settingsTransfer — which frontend settings travel in an account transfer file ──

import { useSettingsStore, hasPremiumAccess, FETCH_MODES } from '../../stores/settingsStore';
import { useThemeStore } from '../../stores/themeStore';
import { flushSafeStorage } from '../../stores/safeStorage';
import { quickActionOverridesAsDiffs } from '../../utils/quickActions';
import { normalizeGroupColors, normalizeGroupIcons, normalizeGroupList, resolveGroupName } from '../accountGroups';
import { groupColorKey, normalizeAccountImages } from '../../utils/accountAvatar';
import { legacySidebarLayout, normalizeSidebarParts } from '../../utils/sidebarLayouts';

// Deliberately NOT transferred:
// - cleanupRules: destructive automation must never silently arm on a new machine.
// - backup*, snapshot*, transferLimits, externalBackupLocation, vaultStatus: machine-bound.
// - migration*, restore*: in-flight state of this machine.
// - billing*, premiumPricing, shareGrant: licence state belongs to the account server.
// - search/filter history, graphFolderKeysAdopted*, lastMailboxPerAccount,
//   expandedFolders, pane sizes, bubblesLift: local UI memory keyed to this machine's state.
// - daemonMode, daemonAlwaysOn, onboarding flags, localMailLabels*: per install.
export const GLOBAL_SETTINGS_ALLOWLIST = [
  'aiSettings', 'defaultSignatureEnabled', 'undoSendEnabled', 'undoSendDelay', 'sendDelay',
  'autoSaveDrafts', 'autoSaveInterval', 'spellcheckEnabled', 'composeContextVisible', 'composeContextSplit', 'closeToTray', 'composeOpenMode',
  'refreshInterval', 'refreshOnLaunch', 'badgeEnabled', 'badgeMode', 'markAsReadMode',
  'markAsReadDelay', 'confirmBeforeDelete', 'deleteAction', 'confirmDeleteEverywhere', 'afterDeleteSelect', 'afterDeleteSameAccount', 'trackpadSwipeEnabled', 'updateTrack',
  'autoDownloadAttachments', 'attachmentReminder', 'previewTextRecognition', 'layoutMode', 'viewStyle', 'emailListStyle', 'listPreviewLines', 'listDensity', 'accountRowMarks', 'folderIconStyle', 'emailListGrouping',
  'emailListView', 'listTimelineVisible', 'hideViewMail', 'hideViewMailViews', 'explorerGrouping', 'explorerDateDepth',
  'insightsPreferences', 'threadReaderLayout', 'threadSortOrder', 'threadMode',
  'emailRowHighlight', 'dateFormat', 'customDateFormat', 'timeFormat', 'language',
  'signatureDisplay', 'actionButtonDisplay', 'emailViewerTheme', 'appFont', 'textScale', 'showMenuBar', 'sidebarStyle',
  'sidebarAccounts', 'sidebarFolders', 'accountGroupList', 'sidebarDensity', 'viewCountMode', 'viewFolderMode', 'sidebarBackupStatusLocation', 'sidebarGroupStyle', 'sidebarHidden', 'sidebarShortcutsAt', 'sidebarFooter', 'sidebarProgressAt', 'sidebarFolderHeight', 'searchHistoryLimit',
  'emailTemplates', 'quickActions', 'keyboardShortcuts', 'keyboardShortcutsEnabled',
  'linkSafetyEnabled', 'linkSafetyClickConfirm', 'trackerBlockingEnabled', 'gravatarEnabled',
  'searchIndexEnabled', 'searchIndexBodies', 'searchIndexAttachments', 'searchIndexImageText',
  'cacheLimitMB', 'localCacheDurationMonths', 'fetchMode', 'customCategories',
  'backupNotifyOnSuccess', 'backupNotifyOnFailure',
  'holdExternalContent', 'swipeLeftAction', 'swipeRightAction', 'appIcon', 'deletedRetentionDays', 'settingsAdvanced', 'searchMailboxConcurrency',
  'filterHistoryPeriodDays', 'topFiltersLimit', 'lifecycleMessages', 'tipMessages', 'socialExport', 'viewOverrides', 'viewNotifications', 'viewsSectionCollapsed',
  'transferHoverEnabled',
];
// notificationSettings is handled specially: globals copied, .accounts filtered per account.
export const PER_ACCOUNT_MAPS = ['signatures', 'displayNames', 'sendAsAddresses', 'aliases', 'dismissedAliases', 'accountColors', 'accountImages', 'accountGroups', 'hiddenAccounts', 'fetchModes', 'hideViewMailByMailbox', 'hideViewMailByAccount',
  'notesHiddenAccounts', 'foldedAccounts', 'pinnedFolders'];

const pickIds = (map, ids) =>
  Object.fromEntries(ids.filter(id => map && Object.hasOwn(map, id)).map(id => [id, map[id]]));

// A folder's colour is keyed `<account id>|<path>`: those of the accounts `idFor` knows, under the id it answers.
const folderColorsFor = (picks, idFor) => Object.fromEntries(Object.entries(picks || {}).flatMap(([key, color]) => {
  const at = key.indexOf('|');
  const id = at > 0 && idFor(key.slice(0, at));
  return id ? [[`${id}${key.slice(at)}`, color]] : [];
}));

// A view's quick actions are keyed by its scope, whose second part is an account id or null
// (utils/quickActions.js `quickActionScopeKey`).
function quickActionsFor(quickActions, idFor) {
  const scopes = map => Object.fromEntries(Object.entries(map || {}).flatMap(([key, value]) => {
    let scope;
    try { scope = JSON.parse(key); } catch { scope = null; }
    if (!scope?.[1]) return [[key, value]];
    const id = idFor(scope[1]);
    return id ? [[JSON.stringify(scope.map((part, i) => (i === 1 ? id : part))), value]] : [];
  }));
  const links = quickActions.styleLinks;
  return {
    ...quickActions,
    ...(quickActions.overrides ? { overrides: scopes(quickActions.overrides) } : {}),
    ...(links?.overrides ? { styleLinks: { ...links, overrides: scopes(links.overrides) } } : {}),
  };
}

/**
 * Snapshot of the settings an export carries. Per-account entries only for
 * `accountIds`; `appSettings`/`theme` are always filled here and nulled by the
 * caller when the user leaves app settings out.
 */
export function collectSettings(accountIds) {
  const s = useSettingsStore.getState();
  const accountSettings = Object.fromEntries(PER_ACCOUNT_MAPS.map(key => [key, pickIds(s[key], accountIds)]));
  accountSettings.notificationSettings = { accounts: pickIds(s.notificationSettings?.accounts, accountIds) };
  // Group colours and icons are keyed by name: only those of the exported groups go along.
  const exportedGroups = new Set(accountIds.map(id => s.accountGroups?.[id]).filter(name => typeof name === 'string')
    .map(groupColorKey));
  // The registered groups are the exported accounts' own and the empty ones; another account's
  // group name stays home with it.
  const otherGroups = new Set(Object.entries(s.accountGroups || {})
    .filter(([id, name]) => !accountIds.includes(id) && typeof name === 'string').map(([, name]) => groupColorKey(name)));
  const groupList = normalizeGroupList(s.accountGroupList)
    .filter(name => exportedGroups.has(groupColorKey(name)) || !otherGroups.has(groupColorKey(name)));
  // Colours and icons go with every exported group, an empty one included.
  const carried = new Set([...exportedGroups, ...groupList.map(groupColorKey)]);
  accountSettings.accountGroupColors = Object.fromEntries(Object.entries(normalizeGroupColors(s.accountGroupColors))
    .filter(([key]) => carried.has(key)));
  accountSettings.accountGroupIcons = Object.fromEntries(Object.entries(normalizeGroupIcons(s.accountGroupIcons))
    .filter(([key]) => carried.has(key)));

  accountSettings.folderIconColors = folderColorsFor(s.folderIconColors, id => accountIds.includes(id) && id);

  const appSettings = Object.fromEntries(
    GLOBAL_SETTINGS_ALLOWLIST.filter(key => s[key] !== undefined).map(key => [key, s[key]]));
  appSettings.accountGroupList = groupList;
  // Off because this install is older than the lessons, not because anyone stopped them.
  if (!s.tipMessages && s.tipsStartedAt == null) delete appSettings.tipMessages;
  const { accounts: _perAccount, ...notificationGlobals } = s.notificationSettings || {};
  appSettings.notificationSettings = notificationGlobals;

  if (appSettings.quickActions) appSettings.quickActions = quickActionsFor(appSettings.quickActions, id => accountIds.includes(id) && id);

  const { theme, themeMode, palette, customPalette } = useThemeStore.getState();
  Object.assign(appSettings, { palette, customPalette });
  return {
    accountSettings,
    accountOrder: (s.accountOrder || []).filter(id => accountIds.includes(id)),
    appSettings,
    // The pick, which may be to follow the system.
    theme: themeMode ?? theme,
  };
}

/**
 * Apply a snapshot (a decrypted bundle) to this machine's settings.
 * `idMap` maps file account ids to target ids; per-account entries whose id is
 * not in it are dropped. Globals and theme only with `applyGlobal`.
 * `existingIds` seeds an empty account order so imported accounts land after
 * the ones already here instead of jumping to the top.
 * Resolves only after the settings file write has settled: the caller reloads
 * next. Never throws for a failed write (accounts are already saved by then);
 * returns `{ settingsError: true }` so the UI can warn instead.
 */
export async function applySettings(snapshot, idMap, { applyGlobal, existingIds } = {}) {
  const s = useSettingsStore.getState();
  const remap = map => Object.fromEntries(
    Object.entries(map || {}).filter(([id]) => Object.hasOwn(idMap, id)).map(([id, value]) => [idMap[id], value]));
  const acct = snapshot.accountSettings || {};

  const patch = {};
  for (const key of PER_ACCOUNT_MAPS) {
    if (key !== 'accountGroups') patch[key] = { ...s[key], ...remap(acct[key]) };
  }
  patch.folderIconColors = { ...s.folderIconColors, ...folderColorsFor(acct.folderIconColors, id => Object.hasOwn(idMap, id) && idMap[id]) };
  // A transfer file is outside input: only a picture (a small image data URL) is kept, never a path.
  patch.accountImages = normalizeAccountImages(patch.accountImages);
  // Same rule as the store's setAccountGroup: when the caller names the accounts that exist, a group
  // entry left by a removed account is dropped and never lends its casing to an imported name.
  const live = existingIds && new Set([...existingIds, ...Object.values(idMap)]);
  patch.accountGroups = Object.fromEntries(Object.entries(s.accountGroups || {})
    .filter(([id, name]) => typeof name === 'string' && (!live || live.has(id))));
  const groupNames = [...Object.values(patch.accountGroups).filter(Boolean), ...normalizeGroupList(s.accountGroupList)];
  const joined = [];
  for (const [id, rawName] of Object.entries(remap(acct.accountGroups))) {
    if (typeof rawName !== 'string') continue;
    const name = resolveGroupName(rawName, groupNames);
    if (name) {
      patch.accountGroups[id] = name;
      joined.push(name);
      groupNames.push(name);
    } else delete patch.accountGroups[id];
  }
  patch.accountGroupColors = { ...normalizeGroupColors(s.accountGroupColors), ...normalizeGroupColors(acct.accountGroupColors) };
  patch.accountGroupIcons = { ...normalizeGroupIcons(s.accountGroupIcons), ...normalizeGroupIcons(acct.accountGroupIcons) };
  let notificationSettings = {
    ...s.notificationSettings,
    accounts: { ...s.notificationSettings?.accounts, ...remap(acct.notificationSettings?.accounts) },
  };

  if (applyGlobal && snapshot.appSettings) {
    for (const key of GLOBAL_SETTINGS_ALLOWLIST) {
      if (snapshot.appSettings[key] !== undefined) patch[key] = snapshot.appSettings[key];
    }
    // A file from before accounts and folders were split carries one `sidebarLayout`.
    const file = snapshot.appSettings;
    if (file.sidebarLayout && !file.sidebarAccounts && !file.sidebarFolders) Object.assign(patch, legacySidebarLayout(file.sidebarLayout));
    if ('sidebarAccounts' in patch || 'sidebarFolders' in patch) {
      Object.assign(patch, normalizeSidebarParts(patch.sidebarAccounts ?? s.sidebarAccounts, patch.sidebarFolders ?? s.sidebarFolders));
    }
    // Mirrors settingsStore's setAiSettings: a different endpoint is never
    // pre-consented. An import must not grant consent either, even for the
    // CURRENT endpoint — only the target's own prior consent carries over,
    // never a `true` read from the file.
    if (patch.aiSettings) {
      const current = s.aiSettings || {};
      patch.aiSettings = {
        ...patch.aiSettings,
        endpointConsented: patch.aiSettings.endpointUrl === current.endpointUrl ? current.endpointConsented : false,
      };
    }
    // The file carries no settings version, and one written before v15 holds
    // each view's quick actions as whole copies of All views (see
    // quickActionOverridesAsDiffs): rewritten as diffs, as the v15 migration
    // does, or no later All-views edit would reach those views.
    if (patch.quickActions) {
      patch.quickActions = quickActionsFor(quickActionOverridesAsDiffs(patch.quickActions), id => Object.hasOwn(idMap, id) && idMap[id]);
    }
    const { accounts: _perAccount, ...globals } = snapshot.appSettings.notificationSettings || {};
    notificationSettings = { ...notificationSettings, ...globals };
  }
  patch.notificationSettings = notificationSettings;
  // Every group an imported account joined is registered, as the store's setAccountGroup does, and
  // the file's empty groups come along with the app settings (after the loop above copied the
  // file's list over this one).
  patch.accountGroupList = normalizeGroupList([...normalizeGroupList(s.accountGroupList), ...joined,
    ...normalizeGroupList(applyGlobal ? snapshot.appSettings?.accountGroupList : [])]);

  // A download mode from the file obeys the same gate as the setters: only a
  // known mode, and Hoarder only with Premium or where it is already chosen.
  const premium = hasPremiumAccess(s.billingProfile);
  const allowed = (mode, current) => FETCH_MODES.includes(mode) && (mode !== 'hoarder' || premium || current === 'hoarder');
  if ('fetchMode' in patch && !allowed(patch.fetchMode, s.fetchMode)) delete patch.fetchMode;
  patch.fetchModes = Object.fromEntries(Object.entries(patch.fetchModes || {})
    .filter(([id, mode]) => allowed(mode, s.fetchModes?.[id])));

  const fileOrder = snapshot.accountOrder || [];
  const rank = id => (fileOrder.includes(id) ? fileOrder.indexOf(id) : fileOrder.length);
  const added = Object.keys(idMap).sort((a, b) => rank(a) - rank(b)).map(id => idMap[id]);
  if (added.length) {
    const base = s.accountOrder?.length ? s.accountOrder : (existingIds || []);
    patch.accountOrder = [...base, ...added.filter(id => !base.includes(id))];
  }

  useSettingsStore.setState(patch);
  if (applyGlobal) {
    const look = useThemeStore.getState();
    if (snapshot.theme) look.setTheme(snapshot.theme);
    if (snapshot.appSettings?.customPalette) look.replaceCustomPalette(snapshot.appSettings.customPalette);
    if (snapshot.appSettings?.palette) look.setPalette(snapshot.appSettings.palette);
  }
  try {
    await flushSafeStorage();
    return { settingsError: false };
  } catch (e) {
    console.warn('[transfer] settings file write failed:', String(e?.message ?? e));
    return { settingsError: true };
  }
}
