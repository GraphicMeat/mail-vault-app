// @vitest-environment jsdom
// Every choice the phone's Settings lets the user make is there after the app is opened again.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { PREF_DEFAULTS } from '../../mobile/prefs';
import { daemonCall } from '../../mobile/transport';
import { useSettingsStore } from '../../stores/settingsStore';
import { SHARED_SETTINGS, flushSafeStorage, hydratePhone, safeStorage, setSafeStorageWriteEnabled } from '../storage';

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
  useSettingsStore.setState({ autoSaveInterval: 60, defaultSignatureEnabled: false, pinnedFolders: { a1: ['Work'] } });
  await relaunch();
  expect(store()).toMatchObject({ autoSaveInterval: 60, defaultSignatureEnabled: false, pinnedFolders: { a1: ['Work'] } });
  // Back at its default it is not stored, so a later default reaches it.
  useSettingsStore.setState({ autoSaveInterval: useSettingsStore.getInitialState().autoSaveInterval });
  await flushSafeStorage();
  expect((await daemonCall('mobile.prefs.get')).sharedSettings).not.toHaveProperty('autoSaveInterval');
});

// Kept through their own engine calls or fields (storage.js).
const MAPPED = `signatures displayNames accountColors accountImages hiddenAccounts sendAsAddresses aliases dismissedAliases
  notificationSettings aiSettings language onboardingComplete emailTemplates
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
  lastBugReportAt snapshotAutoEnabled snapshotCadence snapshotLastTimes backupGlobalEnabled backupMailboxConcurrency
  backupGlobalConfig backupScope backupCustomPath externalBackupLocation vaultStatus backupSchedules backupState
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
