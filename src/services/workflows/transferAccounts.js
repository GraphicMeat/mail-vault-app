// ── workflows/transferAccounts — encrypted account transfer (export / import) ──
//
// The daemon owns the file format and the crypto (`transfer.*` RPCs); this
// module gathers what goes in and applies what comes out. The app stays the
// only keychain writer. Errors reach the caller as the daemon's own message,
// which starts with its `E_*` code, or as `E_KEYCHAIN_UNAVAILABLE` from here.
// Never log a password, a bundle, the base64 payload or an account object.

import { daemonCall } from '../daemonClient';
import { getAccounts, saveAccounts, accountLogicalKey } from '../db';
import * as keychainSession from '../keychainSession';
import { collectSettings, applySettings } from '../transfer/settingsTransfer';
import { pictureFitter } from '../transfer/phonePictures';
import { useSettingsStore, getAccountColor } from '../../stores/settingsStore';
import { useThemeStore } from '../../stores/themeStore';
import { useKeepStore } from '../../stores/keepStore';
import { usePrivacyStore } from '../../stores/privacyStore';
import { useFocusStore } from '../../stores/focusStore';
import { DEFAULT_QUICK_ACTIONS, isQuickActionMark, normalizeQuickActions } from '../../utils/quickActions';
import { phoneLessonNumbers } from '../../data/tips';
import { allGroups, groupAccounts } from '../accountGroups';

async function appVersion() {
  try {
    const { getVersion } = await import('@tauri-apps/api/app');
    return await getVersion();
  } catch {
    return undefined; // informational only
  }
}

/** Encrypt the chosen accounts (with secrets) and settings. Returns base64. */
export async function exportTransfer({ accountIds, includeAppSettings, password }) {
  const accounts = await getAccounts();
  // A denied/locked keychain hands back accounts without secrets; the daemon
  // would name them E_TRANSFER_INCOMPLETE, but the real cause is the keychain.
  // 'empty' (a successful read that found no stored credentials, e.g. every
  // account was added by hand this session) is not a failure to read.
  if (!['granted', 'empty'].includes(keychainSession.getStatus())) throw new Error(keychainSession.E_KEYCHAIN_UNAVAILABLE);

  const settings = collectSettings(accountIds);
  const bundle = {
    formatVersion: 1,
    exportedAt: Date.now(),
    appVersion: await appVersion(),
    accounts: accounts.filter(a => accountIds.includes(a.id)),
    ...settings,
    appSettings: includeAppSettings ? settings.appSettings : null,
    theme: includeAppSettings ? settings.theme : null,
  };
  const { data } = await daemonCall('transfer.export', { password, bundle, includeAppConfig: !!includeAppSettings });
  console.log('[transfer] exported', bundle.accounts.length, 'account(s)');
  return data;
}

/**
 * Seal every account (with secrets) and the desktop's phone-relevant settings for the phone. The
 * daemon maps, fits the settings into the code, encrypts and renders the QR frames:
 * `{ frames: [svg], count, skipped: [{ email, reason }], leftOut: [kind] }` (`leftOut`: what the
 * code had no room for, core `LeftOut`). Big pictures go smaller (transfer/phonePictures.js).
 * Same keychain gate as exportTransfer: a locked keychain would otherwise
 * read as every account "no saved password". The accounts go in the order the
 * desktop lists them, each with the color it shows, the name it sends mail with and whether it is
 * hidden, so the phone matches.
 */
export async function phoneQr({ password }) {
  const accounts = await getAccounts();
  if (!['granted', 'empty'].includes(keychainSession.getStatus())) throw new Error(keychainSession.E_KEYCHAIN_UNAVAILABLE);
  const s = useSettingsStore.getState();
  const { getOrderedAccounts, accountColors = {}, displayNames = {}, hiddenAccounts = {} } = s;
  const images = accounts.map(a => s.accountImages?.[a.id]);
  const fit = await pictureFitter([...images, s.socialExport?.brandImage,
    ...accounts.flatMap(a => [s.signatures?.[a.id]?.html, ...(s.aliases?.[a.id] || []).map(alias => alias?.signature?.html)])]);
  const shown = getOrderedAccounts(accounts).map(a => ({
    ...a,
    color: getAccountColor(accountColors, a),
    // The name the desktop sends with (sendAsSuggestions: alias name, else this, else the form's).
    name: displayNames[a.id] || a.name,
    hidden: !!hiddenAccounts[a.id],
    phoneSettings: phoneAccountSettings(s, a, fit),
  }));
  const groups = phoneGroups(s, getOrderedAccounts(accounts));
  const billing = phoneBilling(s);
  return daemonCall('transfer.phone_qr', {
    password, accounts: shown, settings: phoneGlobalSettings(s, useThemeStore.getState(), accounts, fit), ...(groups ? { groups } : {}),
    ...(billing ? { billing } : {}),
    // The daemon has the lessons themselves (day, read, deleted).
    lessons: { startedAt: s.tipsStartedAt ?? null, done: !!s.tipsDone, numbers: phoneLessonNumbers() },
  });
}

const PREMIUM_STATUSES = ['trialing', 'active', 'past_due'];

/**
 * This computer's website Premium for the phone: `{customerId, email}` when its Premium is a
 * website subscription the server grants (the phone registers as a device of its own; this
 * computer's lost place does not matter), only `{email}` when signed in without a customer id or
 * without Premium (the phone's website sign-in starts with it), else null. Read from the billing
 * profile itself, never `hasPremiumAccess`: a share reward or the dev override is not a
 * subscription the phone can take.
 */
export function phoneBilling(s) {
  const p = s.billingProfile;
  const email = String(s.billingEmail || p?.customerEmail || '').trim();
  const grants = !!p?.hasSubscription && (typeof p.premiumAccess === 'boolean' ? p.premiumAccess : PREMIUM_STATUSES.includes(p.status));
  if (p?.customerId && grants) return { customerId: p.customerId, ...(email ? { email } : {}) };
  return email ? { email } : null;
}

/**
 * The account groups as the phone takes them, 1:1 with the sidebar: every group in its sidebar
 * order (those with accounts as the account order places them, then the empty ones), each with
 * its colour, emoji and fold, and each account's group by address (the phone's ids are its own).
 * A membership of an account the desktop no longer has is left out. Null when there is no group.
 */
export function phoneGroups(s, orderedAccounts) {
  const known = new Set(orderedAccounts.map(a => a.id));
  const groupOf = Object.fromEntries(Object.entries(s.accountGroups || {})
    .filter(([id, name]) => known.has(id) && typeof name === 'string' && name.trim()));
  const names = groupAccounts(orderedAccounts, groupOf).map(section => section.name).filter(Boolean);
  const seen = new Set(names.map(name => name.toLocaleLowerCase()));
  for (const { name } of allGroups(groupOf, s.accountGroupList)) {
    if (seen.has(name.toLocaleLowerCase())) continue;
    seen.add(name.toLocaleLowerCase());
    names.push(name);
  }
  if (!names.length) return null;
  const colors = s.accountGroupColors || {};
  const icons = s.accountGroupIcons || {};
  const collapsed = s.collapsedAccountGroups || {};
  return {
    list: names.map(name => {
      const key = name.toLocaleLowerCase();
      return { name, color: colors[key] || null, icon: icons[key] || null, collapsed: !!collapsed[name] };
    }),
    members: orderedAccounts.filter(a => groupOf[a.id]).map(a => ({ email: a.email, group: groupOf[a.id] })),
  };
}

// Desktop settings the phone has under the same name (its PREFS, src-mobile-engine settings.rs):
// sent as they are in `prefs`, and the phone takes each one it has and accepts. A key the phone
// does not have yet is left out there, so a phone that gains it takes it from the next code.
export const PHONE_SHARED_PREF_KEYS = [
  'refreshInterval', 'emailListStyle', 'layoutMode', 'sidebarDensity', 'sidebarAccounts', 'sidebarFolders', 'sidebarStyle', 'sidebarGroupStyle',
  'emailListView', 'viewCountMode', 'viewFolderMode', 'hideViewMail', 'hideViewMailViews', 'lifecycleMessages', 'sidebarHidden',
  'explorerGrouping', 'explorerDateDepth', 'sidebarShortcutsAt', 'sidebarProgressAt', 'sidebarFooter', 'accountRowMarks',
  'deleteAction', 'confirmDeleteEverywhere', 'deletedRetentionDays', 'emailListGrouping', 'previewTextRecognition', 'settingsAdvanced',
  'searchIndexImageText', 'searchMailboxConcurrency', 'searchHistoryLimit', 'filterHistoryPeriodDays', 'topFiltersLimit',
];
// Choices the phone keeps in its shared settings store (preview/storage.js SHARED_SETTINGS), sent
// as `shared`: null for one at its default. The engine takes these names only (its transfer.rs
// SHARED_FROM_DESKTOP). phoneCarriesAll.test.js fails for a phone setting neither sent nor named
// there as the phone's own.
export const PHONE_SHARED_KEYS = [
  'customCategories', 'defaultSignatureEnabled', 'undoSendEnabled', 'undoSendDelay', 'autoSaveDrafts', 'autoSaveInterval', 'spellcheckEnabled',
  'composeContextVisible', 'socialExport', 'listTimelineVisible', 'viewOverrides', 'viewNotifications', 'insightsPreferences', 'threadReaderLayout',
  'emailRowHighlight', 'viewsSectionCollapsed', 'keyboardShortcuts', 'keyboardShortcutsEnabled', 'tipMessages', 'transferHoverEnabled',
  'viewFoldersOpen', 'recentSearchesCollapsed', 'searchOperatorsHintSeen',
];
// The same, each a map by account id: sent by address, the phone's ids being its own.
export const PHONE_SHARED_ACCOUNT_MAPS = ['notesHiddenAccounts', 'foldedAccounts', 'pinnedFolders', 'hideViewMailByMailbox', 'hideViewMailByAccount', 'expandedFolders'];
// The most of the filter history a code carries: the newest say which filters are used most.
const PHONE_FILTER_HISTORY = 200;
// From here up a uid is this computer's own (core IMPORT_UID_BASE): mail that is in its vault only.
const VAULT_ONLY_UID = 0xC0000000;
// Sent even when null: desktop's null pick is "every view", which the phone keeps as null.
const PHONE_NULLABLE_PREF_KEYS = new Set(['hideViewMailViews']);

// The desktop settings the phone takes (the phone applies them on its first import that carries
// them). AI goes as `aiEndpoint` (below; the daemon adds its key and the saved contacts).
// Never: backup*, snapshot*, cleanupRules (the phone has neither), billing, PGP, daemon*, onboarding, pane sizes or other UI memory. The sound
// goes as its name (the phone plays the system's sound unless it is `none`).
export const PHONE_GLOBAL_KEYS = [
  'language', 'emailViewerTheme', 'dateFormat', 'customDateFormat', 'timeFormat', 'threadMode', 'threadSortOrder', 'viewStyle', 'appIcon',
  'markAsReadMode', 'markAsReadDelay', 'confirmBeforeDelete', 'afterDeleteSelect', 'swipeLeftAction', 'swipeRightAction',
  'sendDelay', 'autoSaveDrafts', 'attachmentReminder', 'defaultSignatureEnabled', 'holdExternalContent',
  'linkSafetyEnabled', 'linkSafetyClickConfirm', 'trackerBlockingEnabled', 'gravatarEnabled',
  'textScale', 'appFont', 'listDensity', 'listPreviewLines', 'folderIconStyle', 'signatureDisplay', 'actionButtonDisplay',
  'trackpadSwipeEnabled', 'refreshOnLaunch', 'autoDownloadAttachments', 'afterDeleteSameAccount',
  'badgeEnabled', 'badgeMode',
  'searchIndexBodies', 'searchIndexAttachments',
];

function phoneGlobalSettings(s, theme, accounts, fit) {
  const out = Object.fromEntries(PHONE_GLOBAL_KEYS.filter(k => s[k] !== undefined && s[k] !== null).map(k => [k, s[k]]));
  // The pick, which may be to follow the system, not the theme it draws now.
  if (theme?.themeMode || theme?.theme) out.theme = theme.themeMode || theme.theme;
  if (theme?.palette) out.palette = theme.palette;
  // Custom's own colours, the phone checks each.
  if (theme?.palette === 'custom' && theme.customPalette) out.customPalette = theme.customPalette;
  const prefs = Object.fromEntries(PHONE_SHARED_PREF_KEYS
    .filter(k => s[k] !== undefined && (s[k] !== null || PHONE_NULLABLE_PREF_KEYS.has(k))).map(k => [k, s[k]]));
  const n = s.notificationSettings || {};
  // The chime while the app is open; the phone has it as a preference of its own.
  if (typeof n.sound === 'string') prefs.mailChime = n.sound;
  if (Object.keys(prefs).length) out.prefs = prefs;
  out.shared = phoneSharedSettings(s, accounts, fit);
  if (typeof n.showPreview === 'boolean') out.notificationPreview = n.showPreview;
  if (typeof n.sound === 'string') out.notificationSound = n.sound;
  if (Array.isArray(n.importantSenders)) {
    out.importantSenders = n.importantSenders
      .filter(e => e && typeof e.match === 'string')
      .map(e => ({ match: e.match, throughQuietHours: !!e.throughQuietHours }));
  }
  // The reader toolbar of All views, as action ids only: the phone maps them onto its viewer bar
  // (no scopes, layouts or colors, which the phone has no use for and the code has no room for).
  // Only when the person changed it: the desktop's default would map to a set the phone already
  // has under another name, and the phone keeps its own default bar.
  const reader = normalizeQuickActions(s.quickActions).defaults.reader.entries.filter(e => !isQuickActionMark(e)).map(e => e.action);
  const stock = DEFAULT_QUICK_ACTIONS.defaults.reader.entries.map(e => e.action);
  if (reader.join() !== stock.join()) out.quickActionsReader = reader;
  // The list row's wheel and the selection bar, in desktop's own shape: only a surface the person
  // changed, and each scope (a folder, a view) that names an account by its address. Nothing changed
  // sends nothing, so the phone keeps its own wheel.
  const quickActions = phoneQuickActions(s.quickActions, accounts);
  if (quickActions) out.quickActions = quickActions;
  // The colours picked for single folders, with each account named by its address: the phone's
  // account ids are its own. Only accounts the desktop still has.
  const folderIconColors = phoneFolderColors(s.folderIconColors, accounts);
  if (folderIconColors) out.folderIconColors = folderIconColors;
  // AI with an endpoint, the phone's one provider: the switch, URL, model and review choice. The
  // daemon adds the key from the keychain. Never the desktop's consent (the phone reviews its first send itself). The phone leaves
  // out a loopback URL: that server runs on this computer, not on the phone.
  const ai = s.aiSettings;
  if (ai?.provider === 'endpoint' && typeof ai.endpointUrl === 'string' && ai.endpointUrl.trim()) {
    out.aiEndpoint = {
      enabled: !!ai.enabled,
      endpointUrl: ai.endpointUrl.trim(),
      endpointModel: typeof ai.endpointModel === 'string' ? ai.endpointModel.trim() : '',
      skipPreview: !!ai.skipPreview,
    };
  }
  if (Array.isArray(s.emailTemplates) && s.emailTemplates.length) {
    out.templates = s.emailTemplates
      .filter(tpl => tpl && typeof tpl.body === 'string')
      .map(tpl => ({ name: String(tpl.name || ''), body: tpl.body }));
  }
  return out;
}

const emailsById = accounts => new Map(accounts.filter(a => a?.email).map(a => [a.id, String(a.email).toLowerCase()]));

function phoneSharedSettings(s, accounts, fit) {
  const initial = useSettingsStore.getInitialState();
  const emails = emailsById(accounts);
  const picked = Object.fromEntries(PHONE_SHARED_KEYS.filter(k => s[k] !== undefined).map(k => [k, s[k]]));
  // The one account Insights was last open on is this computer's.
  if (picked.insightsPreferences) picked.insightsPreferences = { ...picked.insightsPreferences, accountIds: null };
  if (picked.socialExport?.brandImage) picked.socialExport = { ...picked.socialExport, brandImage: fit(picked.socialExport.brandImage) };
  for (const key of PHONE_SHARED_ACCOUNT_MAPS) {
    picked[key] = Object.fromEntries(Object.entries(s[key] || {})
      .filter(([id]) => emails.has(id) || id === '__unified').map(([id, value]) => [emails.get(id) ?? id, value]));
  }
  return {
    ...Object.fromEntries(Object.entries(picked)
      .map(([k, v]) => [k, JSON.stringify(v) === JSON.stringify(initial[k]) ? null : v])),
    ...phoneOwnData(s, emails),
  };
}

/**
 * What the phone adds to its own rather than replaces: the bookmarks and the search and filter
 * histories; and the From last used, the last Focus length and scene (never a running session) and
 * privacy mode, only when on: a computer with it off must not unmask the phone.
 */
function phoneOwnData(s, emails) {
  const { durationMin, scene } = useFocusStore.getState();
  const last = s.lastComposeIdentity;
  return {
    bookmarks: useKeepStore.getState().items.filter(i => emails.has(i.accountId) && i.uid < VAULT_ONLY_UID)
      .map(({ accountId, ...item }) => ({ ...item, email: emails.get(accountId) })),
    searchHistory: s.searchHistory || [],
    filterUsageHistory: (s.filterUsageHistory || []).slice(0, PHONE_FILTER_HISTORY),
    ...(emails.has(last?.accountId) ? { lastComposeIdentity: { email: emails.get(last.accountId), address: last.address } } : {}),
    focus: { durationMin, scene },
    ...(usePrivacyStore.getState().enabled ? { privacyMode: true } : {}),
  };
}

/** `{ "<address>|<path>": colour }` from desktop's `{ "<account id>|<path>": colour }`, or null with none. */
function phoneFolderColors(picks, accounts) {
  const byId = emailsById(accounts);
  const out = {};
  for (const [key, color] of Object.entries(picks && typeof picks === 'object' ? picks : {})) {
    const at = key.indexOf('|');
    const email = byId.get(key.slice(0, at));
    if (at > 0 && email && typeof color === 'string') out[`${email}${key.slice(at)}`] = color;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * The row and selection surfaces of `value` the person changed, with the scopes of the accounts
 * here (each under its address) and of no account: or null.
 */
function phoneQuickActions(value, accounts) {
  const emails = emailsById(accounts);
  const phoneScope = key => {
    let scope;
    try { scope = JSON.parse(key); } catch { return null; }
    if (!Array.isArray(scope)) return null;
    if (scope[1] === null) return key;
    return emails.has(scope[1]) ? JSON.stringify(scope.map((part, i) => (i === 1 ? emails.get(part) : part))) : null;
  };
  const normalized = normalizeQuickActions(value);
  const stock = normalizeQuickActions({});
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const surfaces = ['row', 'selection'];
  const defaults = {};
  for (const surface of surfaces) {
    if (!same(normalized.defaults[surface], stock.defaults[surface])) defaults[surface] = normalized.defaults[surface];
  }
  const overrides = {};
  for (const [key, config] of Object.entries(normalized.overrides)) {
    const scope = phoneScope(key);
    if (!scope) continue;
    const own = Object.fromEntries(surfaces.filter(surface => config[surface]).map(surface => [surface, config[surface]]));
    if (Object.keys(own).length) overrides[scope] = own;
  }
  const links = Object.fromEntries(Object.entries(normalized.styleLinks.overrides)
    .map(([key, linkedHere]) => [phoneScope(key), linkedHere]).filter(([scope]) => scope));
  const linked = normalized.styleLinks.global === true;
  const anyLink = linked || Object.keys(links).length > 0;
  if (!Object.keys(defaults).length && !Object.keys(overrides).length && !anyLink) return null;
  return {
    ...(Object.keys(defaults).length ? { defaults } : {}),
    ...(Object.keys(overrides).length ? { overrides } : {}),
    ...(anyLink ? { styleLinks: { global: linked, overrides: links } } : {}),
  };
}

function phoneAccountSettings(s, account, fit) {
  const id = account.id;
  const out = {};
  const sig = s.signatures?.[id];
  if (sig && (sig.html || sig.text)) out.signature = { html: fit(sig.html || ''), text: sig.text || '', enabled: sig.enabled !== false };
  const sendAs = s.sendAsAddresses?.[id];
  if (typeof sendAs === 'string' && sendAs) out.sendAs = sendAs;
  const aliases = s.aliases?.[id];
  if (Array.isArray(aliases) && aliases.length) {
    out.aliases = aliases.filter(a => a?.address).map(a => ({
      address: a.address, name: a.name || '', ...(a.source ? { source: a.source } : {}),
      ...(a.signature ? { signature: { html: fit(a.signature.html || ''), text: a.signature.text || '' } } : {}),
    }));
  }
  const dismissed = s.dismissedAliases?.[id];
  if (Array.isArray(dismissed) && dismissed.length) out.dismissedAliases = dismissed;
  if (s.accountImages?.[id]) out.image = fit(s.accountImages[id]);
  if (account.sentFolderOverride) out.sentFolderOverride = account.sentFolderOverride;
  const notify = s.notificationSettings?.accounts?.[id];
  if (notify && typeof notify === 'object') {
    out.notifications = {
      ...(typeof notify.enabled === 'boolean' ? { enabled: notify.enabled } : {}),
      ...(Array.isArray(notify.folders) ? { folders: notify.folders } : {}),
      ...(notify.quietHours ? { quietHours: notify.quietHours } : {}),
    };
  }
  if (s.transferLimits?.[id]) out.dataLimits = s.transferLimits[id];
  const mode = s.fetchModes?.[id] || s.fetchMode;
  if (mode) out.fetchMode = mode;
  if (typeof s.localCacheDurationMonths === 'number') out.cacheMonths = s.localCacheDurationMonths;
  return out;
}

/** Decrypt a transfer file's base64 contents into its bundle. */
export async function decryptTransfer({ password, data }) {
  return daemonCall('transfer.decrypt', { password, data });
}

/**
 * What an import would do, for the picker: one row per file account.
 * `targetId` is the existing account's id for one already here, else null
 * (applyImport assigns it, minting a fresh id only on an id collision).
 */
export function planImport(bundle, existingAccounts) {
  const byKey = new Map(existingAccounts.map(a => [accountLogicalKey(a), a]));
  return {
    rows: (bundle.accounts || []).map(a => {
      const match = byKey.get(accountLogicalKey(a));
      return {
        fileId: a.id,
        email: a.email,
        provider: a.oauth2Provider || a.imapHost || null,
        alreadyAdded: !!match,
        targetId: match ? match.id : null,
      };
    }),
  };
}

/**
 * Import the selected accounts, their settings and (optionally) app settings
 * plus app.db config. Accounts already here (same logical key) are never
 * re-saved and their file settings are dropped; they still map to the local
 * id so imported views/fields that name them keep working.
 * `aiKeyError`, `contactsError` and `settingsError` are soft warnings (the AI
 * key did not reach the keychain / the contacts did not import / the settings
 * file write failed); the accounts are saved.
 */
export async function applyImport(bundle, { selectedIds, applyAppSettings }) {
  const existing = await getAccounts();
  const existingByKey = new Map(existing.map(a => [accountLogicalKey(a), a]));
  const existingIds = new Set(existing.map(a => a.id));

  const idMap = {};
  const importedIds = new Set();
  let toSave = [];
  for (const file of bundle.accounts || []) {
    const key = accountLogicalKey(file);
    const match = existingByKey.get(key);
    if (match) { idMap[file.id] = match.id; continue; }
    if (!selectedIds.includes(file.id)) continue;
    const targetId = existingIds.has(file.id) ? crypto.randomUUID() : file.id;
    idMap[file.id] = targetId;
    importedIds.add(file.id);
    toSave.push({ ...file, id: targetId, createdAt: Date.now() });
    // A file that lists the same account twice must not save it twice.
    existingByKey.set(key, { id: targetId });
    existingIds.add(targetId);
  }

  // Throws E_KEYCHAIN_UNAVAILABLE before any write, E_KEYCHAIN_WRITE if a write fails.
  let accepted = await saveAccounts(toSave);
  if (accepted.outcome === 'retiredIdsRefused') {
    const remapped = new Map(accepted.retiredIds.map(id => [id, crypto.randomUUID()]));
    for (const [fileId, targetId] of Object.entries(idMap)) {
      if (remapped.has(targetId)) idMap[fileId] = remapped.get(targetId);
    }
    toSave = toSave.map(row => remapped.has(row.id) ? { ...row, id: remapped.get(row.id) } : row);
    for (const [oldId, newId] of remapped) {
      existingIds.delete(oldId);
      existingIds.add(newId);
    }
    accepted = await saveAccounts(toSave);
    if (accepted.outcome === 'retiredIdsRefused') {
      throw new Error(`${keychainSession.E_KEYCHAIN_WRITE}: errors.keychainBusy`);
    }
  }
  const acceptedIds = new Set(accepted.accepted);
  for (const [fileId, targetId] of Object.entries(idMap)) {
    if (Object.hasOwn(accepted.skipped, targetId)) idMap[fileId] = accepted.skipped[targetId];
    if (importedIds.has(fileId) && !acceptedIds.has(targetId)) importedIds.delete(fileId);
  }

  const importedMap = Object.fromEntries(Object.entries(idMap).filter(([id]) => importedIds.has(id)));
  // Accounts brought in start the daily tips as an added account does. Before
  // applySettings: its flush is what reaches disk ahead of the reload.
  if (importedIds.size) useSettingsStore.getState().noteAccountAdded();
  const { settingsError } = await applySettings(bundle, importedMap, { applyGlobal: applyAppSettings, existingIds: existing.map(a => a.id) });

  let aiKeyError = false;
  let contactsError = false;
  if (applyAppSettings && bundle.appConfig) {
    const report = await daemonCall('transfer.apply_config', {
      appConfig: bundle.appConfig,
      accountMap: idMap,
      aiEndpointKey: bundle.aiEndpointKey ?? undefined,
    });
    aiKeyError = !!report?.aiKeyError;
    contactsError = !!report?.contactsError;
  }
  console.log('[transfer] imported', accepted.accepted.length, 'account(s)');
  return { imported: accepted.accepted.length, aiKeyError, contactsError, settingsError };
}
