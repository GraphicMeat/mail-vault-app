// @vitest-environment jsdom
// Every choice the phone's Settings lets the user make is there after the app is opened again.
import { globSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { PREF_DEFAULTS } from '../../mobile/prefs';
import { daemonCall } from '../../mobile/transport';
import { useSettingsStore } from '../../stores/settingsStore';
import { useFocusStore } from '../../stores/focusStore';
import { useKeepStore } from '../../stores/keepStore';
import { usePrivacyStore } from '../../stores/privacyStore';
import { OTHER_STORES, SHARED_SETTINGS, flushSafeStorage, hydratePhone, phoneSettings, safeStorage, setSafeStorageWriteEnabled } from '../storage';

vi.mock('../../stores/safeStorage', () => import('../storage'));
vi.mock('../../services/daemonClient', () => import('../../mobile/transport'));

const store = () => useSettingsStore.getState();
async function relaunch() {
  await flushSafeStorage();
  setSafeStorageWriteEnabled(false);
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  safeStorage.removeItem('mailvault-settings');
  await hydratePhone();
  await useSettingsStore.persist.rehydrate();
}
beforeEach(async () => { installMockEngine(); await relaunch(); });
afterEach(() => { vi.restoreAllMocks(); delete window.__TAURI__; delete window.__MV_MOCK; });

it('keeps an account\'s name, signature, colour, picture and hidden state', async () => {
  const signature = { html: '<b>Me</b>', text: 'Me', enabled: true };
  const picture = 'data:image/png;base64,iVBORw0KGgo=';
  store().setDisplayName('a1', 'Me Myself');
  store().setSignature('a1', signature);
  store().setAccountColor('a1', '#112233');
  store().setAccountImage('a1', picture);
  store().setAccountHidden('a1', true);
  await flushSafeStorage();
  expect(await daemonCall('mobile.accountSettings.get', { accountId: 'a1' }))
    .toMatchObject({ displayName: 'Me Myself', signature, color: '#112233', image: picture, hidden: true });
  await relaunch();
  expect(store()).toMatchObject({ signatures: { a1: signature }, accountColors: { a1: '#112233' }, accountImages: { a1: picture }, hiddenAccounts: { a1: true } });
  expect(store().displayNames.a1).toBe('Me Myself');

  store().setAccountHidden('a1', false);
  store().clearAccountColor('a1');
  store().clearAccountImage('a1');
  await relaunch();
  expect(store().hiddenAccounts.a1).toBeUndefined();
  expect(store().accountColors.a1).toBeUndefined();
  expect(store().accountImages.a1).toBeUndefined();
});

it('keeps message templates, and shows the ones a desktop import brought', async () => {
  await daemonCall('mobile.prefs.set', { templates: [{ name: 'From the desktop', body: 'Hi' }] });
  await relaunch();
  expect(store().emailTemplates).toMatchObject([{ name: 'From the desktop', body: 'Hi' }]);
  store().addEmailTemplate('Mine', 'Hello');
  await relaunch();
  expect(store().emailTemplates.map(t => t.name)).toEqual(['From the desktop', 'Mine']);
  expect(new Set(store().emailTemplates.map(t => t.id)).size).toBe(2);
});

it('keeps the shared settings the engine has no row for', async () => {
  useSettingsStore.setState({ autoSaveInterval: 60, defaultSignatureEnabled: false, bubblesLift: 0.4, pinnedFolders: { a1: ['Work'] } });
  await relaunch();
  expect(store()).toMatchObject({ autoSaveInterval: 60, defaultSignatureEnabled: false, bubblesLift: 0.4, pinnedFolders: { a1: ['Work'] } });
  // Back at its default it is not stored, so a later default reaches it.
  useSettingsStore.setState({ autoSaveInterval: useSettingsStore.getInitialState().autoSaveInterval });
  await flushSafeStorage();
  expect((await daemonCall('mobile.prefs.get')).sharedSettings).not.toHaveProperty('autoSaveInterval');
});

// The engine counts and pauses by the account's own row (usage.rs); a copy among the shared settings
// limited nothing.
it('hands an account\'s daily limits to the engine, and shows the ones it holds', async () => {
  const MB = 1024 * 1024;
  const sent = [];
  let entry = { accountId: 'a1', limits: { capEnabled: false, warnEnabled: true }, typed: { dailyDownLimitBytes: null, dailyUpLimitBytes: null } };
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    if (args?.method === 'mobile.dataUsage.get') return { accounts: [entry] };
    if (args?.method === 'mobile.dataUsage.set') {
      sent.push(args.params);
      const { capEnabled, warnEnabled, dailyDownLimitBytes, dailyUpLimitBytes } = args.params;
      return entry = { accountId: 'a1', limits: { capEnabled, warnEnabled }, typed: { dailyDownLimitBytes, dailyUpLimitBytes } };
    }
    return invoke(command, args);
  };
  store().setTransferLimit('a1', { capEnabled: true });
  store().setTransferLimit('a1', { dailyDownLimitBytes: 100 * MB });
  await relaunch();
  const kept = { capEnabled: true, warnEnabled: true, dailyDownLimitBytes: 100 * MB, dailyUpLimitBytes: null };
  expect(sent.at(-1)).toEqual({ accountId: 'a1', ...kept });
  expect(store().transferLimits.a1).toEqual(kept);
  sent.length = 0;
  store().setTransferLimit('a1', { dailyUpLimitBytes: null });
  await flushSafeStorage();
  expect(sent).toEqual([]);
});

// Kept through their own engine calls or fields (storage.js).
const MAPPED = `signatures displayNames accountColors accountImages hiddenAccounts sendAsAddresses aliases dismissedAliases
  notificationSettings aiSettings language onboardingComplete emailTemplates transferLimits
  accountGroupList accountGroupColors accountGroupIcons collapsedAccountGroups`.split(/\s+/);
// Not the phone's to keep: desktop windows, helper, vault, backup, updater and migration, and what
// a launch works out again (counts, sessions, the engine's own Premium state).
const NOT_KEPT = `localStoragePath storageConfigured cacheLimitMB localCacheDurationMonths fetchModes fetchModePremium
  accountListWidth transportRefusals graphImapNoticeDismissed lastMailboxPerAccount graphFolderKeysAdopted
  graphFolderKeysAdoptedFromListing composeContextSplit composeSize settingsWindowSize closeToTray composeOpenMode
  lastRefreshTime updateTrack daemonAlwaysOn localeEpoch emailRenderer blitzGpu showMenuBar sidebarCollapsed
  sidebarAccountsRatio sidebarFolderHeight sidebarBackupStatusLocation onboardingCompletedAt onboardingSkippedAt
  onboardingResumeDismissed updateSnoozeUntil updateSkippedVersion updateResumeAfterRestart billingEmail
  billingLastPremiumEmail billingProfile billingLastChecked billingCodeSignInNeeded lifecycleCheckoutAt premiumPricing
  billingPlanChoice pendingBackupSchedule shareGrant shareUnlockLastShownAt pendingActionsRemindedAt upsellBackupShown
  unreadPerAccount searchIndexEnabled searchIndexReindexOffer cleanupRules cleanupRulesDisarmed cleanupLastRun daemonMode
  lastBugReportAt snapshotAutoEnabled snapshotCadence snapshotLastTimes backupGlobalEnabled backupMailboxConcurrency backupModes
  backupGlobalConfig backupCustomPath externalBackupLocation vaultStatus backupSchedules backupState
  backupHistory activeMigration migrationHistory incompleteMigration migrationLogEntries migrationFolderCounts
  activeRestore restoreDetected restoreDismissedIds changeServerAccountId backupNotifyOnSuccess
  backupNotifyOnFailure`.split(/\s+/);

it('places every persisted setting: kept on the phone, or named as not the phone\'s', () => {
  const initial = useSettingsStore.getInitialState();
  const keys = Object.keys(initial).filter(k => typeof initial[k] !== 'function' && !(k in PREF_DEFAULTS));
  const placed = [...MAPPED, ...NOT_KEPT, ...SHARED_SETTINGS];
  expect(keys.filter(k => !placed.includes(k))).toEqual([]);
  expect(placed.filter((k, i) => placed.indexOf(k) !== i)).toEqual([]);
});

// Bookmarks, privacy mode and the Focus session keep a document of their own beside the settings.
const others = [useKeepStore, usePrivacyStore, useFocusStore];
async function relaunchOthers() {
  await relaunch();
  for (const other of others) {
    setSafeStorageWriteEnabled(false);
    other.setState(other.getInitialState(), true);
    safeStorage.removeItem(other.persist.getOptions().name);
  }
  await hydratePhone();
  for (const other of others) await other.persist.rehydrate();
}
it('keeps bookmarks, privacy mode and the Focus session', async () => {
  const kept = { accountId: 'a1', mailbox: 'INBOX', uid: 7, subject: 'Later', sender: { name: 'Ann', address: 'ann@example.test' } };
  useKeepStore.getState().toggle(kept);
  useKeepStore.getState().moveDock({ side: 'left', top: 0.7 });
  usePrivacyStore.setState({ enabled: true });
  const endsAt = Date.now() + 20 * 60000;
  useFocusStore.setState({ durationMin: 45, endsAt });
  // A setting changed later is saved beside them, not over them.
  useSettingsStore.setState({ autoSaveInterval: 60 });
  await relaunchOthers();
  expect(useKeepStore.getState().items).toMatchObject([{ uid: 7, subject: 'Later' }]);
  expect(useKeepStore.getState().dock).toEqual({ side: 'left', top: 0.7 });
  expect(usePrivacyStore.getState().enabled).toBe(true);
  expect(useFocusStore.getState()).toMatchObject({ durationMin: 45, endsAt });
  expect(store().autoSaveInterval).toBe(60);
});

it('places every store the app keeps', () => {
  const names = globSync('src/stores/*.js').flatMap(f => [...readFileSync(f, 'utf8').matchAll(/^\s+name: '(mailvault-[a-z-]+)',$/gm)].map(m => m[1]));
  expect(names.sort()).toEqual([...OTHER_STORES, 'mailvault-settings', 'mailvault-theme'].sort());
});

it('takes from another device only what the phone keeps, and no value its engine refuses', async () => {
  const taken = await phoneSettings({
    layoutMode: 'two-column', undoSendDelay: 20, closeToTray: true, swipeLeftAction: 'refused-by-the-engine',
    aiSettings: { enabled: true, provider: 'endpoint', endpointUrl: 'http://localhost:11434' }, notificationSettings: { sound: 'none' },
  });
  expect(taken).toEqual({ layoutMode: 'two-column', undoSendDelay: 20, notificationSettings: { sound: 'none' } });
  const endpoint = { enabled: true, provider: 'endpoint', endpointUrl: 'https://ai.example.test' };
  expect((await phoneSettings({ aiSettings: endpoint })).aiSettings).toEqual(endpoint);
});
