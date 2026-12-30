// @vitest-environment jsdom

/**
 * The account card is the only surface that says whether a backup is happening.
 *
 * 2026-09-12: thirteen accounts sat queued for three hours while every card read
 * "Back up now" and did nothing, because the card only knew about runs it had
 * started itself. It now reads `activeBackup` and `queue` out of the backup
 * store, so whoever started the run - the schedule, "Back up all", or this card
 * - is what these specs drive.
 *
 * The branch under test is `scheduleContent`: a premium user with the global
 * schedule off, which is what the Backup Schedule sub-tab renders by default.
 * The `globalEnabled` branch renders the same three testids over a smaller
 * layout, and the free branch renders `scheduleContent` behind a paywall.
 *
 * lucide-react and framer-motion are deliberately NOT mocked - the card renders
 * icons and an AnimatePresence block, and both work in jsdom here.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';

// Captured listeners let stale native frames exercise any remaining card bypass.
const eventHandlers = {};
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name, cb) => { eventHandlers[name] = cb; return () => {}; }),
}));

const refresh = vi.fn(async () => {});
const triggerManualBackup = vi.fn().mockResolvedValue({ status: 'success' });
vi.mock('../../../services/backupScheduler', () => ({
  backupScheduler: { triggerManualBackup: (...a) => triggerManualBackup(...a), refresh: () => refresh() },
}));
vi.mock('../../../services/api', () => ({ backupStatus: vi.fn() }));
vi.mock('../../../services/authUtils', () => ({ resolveServerAccount: vi.fn() }));
vi.mock('../../../hooks/usePremiumPricing.js', () => ({ usePremiumPriceBlurb: () => '' }));
// The not-in-vault row has its own spec (VaultGapRow.test.jsx) and its own
// `backup-progress` listener, which would share `eventHandlers` above. A stub
// marks where the card puts it.
vi.mock('../VaultGapRow', () => ({
  default: ({ account }) => React.createElement('div', { 'data-testid': 'vault-gap-row-stub', 'data-account-id': account.id }),
}));

// M4a (2.6 review): `maildir_storage_stats`'s daemon reply is `totalBytes`
// (camelCase, always has been), but the card read `total_bytes` — a
// pre-existing bug, not caused by moving the route into the daemon.
const sendMock = vi.fn().mockResolvedValue({ totalBytes: 2048 });
vi.mock('../../../services/transport', () => ({ send: (...a) => sendMock(...a) }));

const { default: BackupAccountCard } = await import('../BackupAccountCard');
const { useBackupStore } = await import('../../../stores/backupStore');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { formatDateTime } = await import('../../../utils/dateFormat');

const ACCOUNT = { id: 'acc-luke', email: 'luke@mock.test' };
const OTHER = 'acc-vader';
const PAID = { premiumAccess: true, clientAccessGranted: true, hasSubscription: true, status: 'active' };

/** The store's shape for a run that has started but reported no totals yet. */
const activeRun = (over = {}) => ({
  accountId: ACCOUNT.id,
  accountEmail: ACCOUNT.email,
  folder: '',
  totalFolders: 0,
  completedFolders: 0,
  completedEmails: 0,
  active: true,
  ...over,
});

const button = () => screen.queryByTestId('backup-now-button');
const verdict = () => screen.getByTestId('backup-verdict').dataset.verdict;
const progress = () => screen.queryByTestId('backup-card-progress');

function renderCard() {
  // `globalEnabled` false and `isPaidUser` true: the branch the Backup Schedule
  // sub-tab renders for a premium user who has not turned the global schedule on.
  return render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled={false} />);
}

let settingsSnapshot;
beforeEach(() => {
  vi.clearAllMocks();
  for (const name of Object.keys(eventHandlers)) delete eventHandlers[name];
  settingsSnapshot = useSettingsStore.getState();
  useSettingsStore.setState({
    backupSchedules: {}, backupState: {}, backupHistory: {}, accountColors: {},
    upsellBackupShown: false,
  });
  useBackupStore.setState({ activeBackup: null, queue: [] });
});
afterEach(() => {
  cleanup();
  useBackupStore.setState({ activeBackup: null, queue: [] });
  useSettingsStore.setState(settingsSnapshot, true);
});

describe('BackupAccountCard - the run the store knows about', () => {
  it('reads Queued... and refuses a second click while the id waits in the queue', () => {
    useBackupStore.setState({ queue: [OTHER, ACCOUNT.id] });
    renderCard();

    expect(button().textContent).toContain('Queued...');
    expect(button().disabled).toBe(true);
    expect(progress()).toBe(null);
  });

  it('shows an indeterminate bar before Rust reports any folder totals', () => {
    useBackupStore.setState({ activeBackup: activeRun() });
    renderCard();

    const bar = screen.getByTestId('backup-card-bar');
    expect(verdict()).toBe('now');
    expect(progress()).not.toBe(null);
    expect(progress().contains(bar)).toBe(true);
    expect(bar.className).toContain('animate-pulse');
    expect(bar.style.width).toBe('');
    expect(button()).toBe(null);
  });

  it('measures the bar once the totals arrive', () => {
    useBackupStore.setState({
      activeBackup: activeRun({ folder: 'INBOX', totalFolders: 9, completedFolders: 0, doneFolders: 3 }),
    });
    renderCard();

    const bar = screen.getByTestId('backup-card-bar');
    expect(bar.style.width).toBe('33%');
    expect(bar.className).not.toContain('animate-pulse');
    expect(progress().textContent).toContain('3 of 9 folders done');
  });

  it('drops the progress block for the three-second Complete tail', () => {
    // `done` is the coordinator saying "finished, read this for a moment" - not
    // a live run. A card that treats it as one stays disabled after the work is
    // over, which is how "Back up all accounts now" stayed grey for six hours.
    useBackupStore.setState({ activeBackup: activeRun({ folder: 'Complete', done: true }) });
    renderCard();

    expect(progress()).toBe(null);
    expect(button().disabled).toBe(false);
  });

  it('ignores a finished progress event while the store still says the run is live', async () => {
    useBackupStore.setState({ activeBackup: activeRun({ totalFolders: 9, completedFolders: 3, openFolders: [{ folder: 'Archive', saved: 0, to_save: 0, checked: 0, to_check: 0 }] }) });
    renderCard();

    eventHandlers['backup-progress']?.({
      payload: {
        account_id: ACCOUNT.id, folder: 'Complete', total_folders: 9,
        completed_folders: 9, completed_emails: 500, active: false,
      },
    });

    // A stale raw event must not repaint the facade's correlated live projection.
    await waitFor(() => expect(progress().textContent).toContain('Archive'));
    expect(progress().textContent).toContain('3 of 9 folders done');
  });

  it('stays out of the way when the run belongs to another account', () => {
    useBackupStore.setState({ activeBackup: activeRun({ accountId: OTHER, accountEmail: 'vader@mock.test' }) });
    renderCard();

    expect(progress()).toBe(null);
    expect(button().disabled).toBe(false);
  });

  // Task 3.3 (R3.2): the card reads `p.slow_drive_ms` today; Rust will emit
  // a fully camelCase payload (`slowDriveMs`). Written before the rename -
  // the read is `if`-guarded, so a naive rename drops the notice silently.
  it('shows the slow-drive notice from a camelCase slowDriveMs field', async () => {
    useBackupStore.setState({
      activeBackup: activeRun({ folder: 'INBOX', totalFolders: 5, completedFolders: 1 }),
    });
    renderCard();
    await waitFor(() => expect(typeof eventHandlers['archive-progress']).toBe('function'));

    eventHandlers['backup-progress']?.({
      payload: {
        account_id: ACCOUNT.id, active: true, folder: 'INBOX',
        total_folders: 5, completed_folders: 1, completed_emails: 10,
      },
    });
    eventHandlers['archive-progress']({
      payload: {
        total: 20, completed: 5, active: true, slowDriveMs: 4500,
        operation: 'backup', accountId: ACCOUNT.id, mailbox: 'INBOX',
      },
    });

    await waitFor(() => expect(screen.getByText(/Backup drive is slow \(4\.5s per file\)/)).toBeTruthy());
  });
});

describe('BackupAccountCard - the stored size on the card', () => {
  // The size fetch is gated on `window.__TAURI__?.core?.invoke` existing.
  beforeEach(() => {
    window.__TAURI__ = { core: { invoke: vi.fn().mockResolvedValue([]) } };
  });
  afterEach(() => {
    delete window.__TAURI__;
  });

  // 2026-12-08: a first backup saved 1,395 messages, then ended failed. The
  // card read "Backed up 0 emails" (a counter only a successful run adds to)
  // and "Storage 811 MB" (the whole local store, mostly the download mode's
  // cache). Both now read what the vault holds: its archived copies.
  it.each([
    ['with its own schedule', false],
    ['under the global schedule', true],
  ])("reads Backed up and the size from the vault's copies %s", async (_, globalEnabled) => {
    sendMock.mockResolvedValue({ totalBytes: 850 * 1048576, emailCount: 5249, vaultBytes: 2048, vaultCount: 1395 });
    useSettingsStore.setState({ backupState: { [ACCOUNT.id]: { lastStatus: 'failed', emailsBackedUp: 0, lastBackupTime: Date.now() - 60_000 } } });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled={globalEnabled} />);

    await waitFor(() => expect(screen.getByText('1,395 emails')).toBeTruthy());
    expect(screen.getByText('Vault size: 2 KB')).toBeTruthy();
    expect(screen.queryByText('0 emails')).toBe(null);
    expect(screen.queryByText(/850\.00 MB/)).toBe(null);
  });

  it('reads the vault again when a run ends', async () => {
    sendMock.mockResolvedValue({ totalBytes: 4096, emailCount: 2, vaultBytes: 2048, vaultCount: 1 });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled />);
    await waitFor(() => expect(screen.getByText('1 email')).toBeTruthy());

    sendMock.mockResolvedValue({ totalBytes: 8192, emailCount: 4, vaultBytes: 4096, vaultCount: 3 });
    act(() => { useSettingsStore.setState({ backupState: { [ACCOUNT.id]: { lastStatus: 'success', lastBackupTime: Date.now() } } }); });

    await waitFor(() => expect(screen.getByText('3 emails')).toBeTruthy());
    expect(screen.getByText('Vault size: 4 KB')).toBeTruthy();
  });
});

// 2026-12-08: the sidebar said "Backup failed, click to view" and opened a
// card under the global schedule that never showed why. The error showed only
// on the per-account layout, and there as a raw catalog key.
describe('BackupAccountCard - why the last run did not finish', () => {
  it.each([
    ['with its own schedule', false],
    ['under the global schedule', true],
  ])('words the failure %s', (_, globalEnabled) => {
    useSettingsStore.setState({ backupState: { [ACCOUNT.id]: { lastStatus: 'failed', lastError: 'errors.backupStalled', lastBackupTime: Date.now() - 60_000 } } });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled={globalEnabled} />);

    expect(screen.getByText('The backup paused after 15 minutes without progress. Everything it saved is kept, and the next backup continues from there.')).toBeTruthy();
    expect(screen.queryByText(/errors\.backupStalled/)).toBe(null);
  });

  it('shows the daily-limit pause under the global schedule', () => {
    useSettingsStore.setState({ backupState: { [ACCOUNT.id]: { lastStatus: 'limit', lastError: 'Paused at the daily limit', lastBackupTime: Date.now() - 60_000 } } });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled />);

    expect(screen.getByTestId('backup-limit-notice').textContent).toContain('Paused at the daily limit');
  });

  // A customer watched "Paused at your daily download limit" for hours over a
  // counter that went up: the state of the run before stays until this one ends.
  it('does not call a backup paused while it runs', () => {
    useSettingsStore.setState({ billingProfile: PAID, backupGlobalEnabled: true, backupState: { [ACCOUNT.id]: { lastStatus: 'limit' } } });
    useBackupStore.setState({ activeBackup: activeRun({ totalFolders: 9 }) });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled />);

    expect(verdict()).toBe('now');
    expect(screen.queryByTestId('backup-limit-notice')).toBe(null);
  });

  it('says that a limit is over, and names one next time, not two', () => {
    useSettingsStore.setState({ billingProfile: PAID, backupGlobalEnabled: true, backupState: { [ACCOUNT.id]: { lastStatus: 'limit' } } });
    useBackupStore.setState({ nativeStatus: { queue: [{ accountId: ACCOUNT.id, stage: 'limit', hold: true, notBefore: Date.now() - 1 }], nextEligibleTimes: { [ACCOUNT.id]: Date.now() - 432e6 } } });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled />);

    expect(screen.getByTestId('backup-limit-notice').textContent).toBe('The download limit is over. The backup goes on when you have not used the app for 3 minutes.');
    expect(screen.queryByText(/^Next:/)).toBe(null);
  });

  it('says when a paused scheduled backup tries again', () => {
    const at = Date.now() + 3_600_000;
    useSettingsStore.setState({ billingProfile: PAID, backupGlobalEnabled: true, backupState: { [ACCOUNT.id]: { lastStatus: 'limit', lastError: 'errors.backupProviderLimit' } } });
    useBackupStore.setState({ nativeStatus: { queue: [{ accountId: ACCOUNT.id, stage: 'limit', hold: true, notBefore: at }] } });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled />);

    expect(screen.getByTestId('backup-limit-notice').textContent)
      .toBe(`Download limit reached: your mail provider allows no more for now. Next try: ${formatDateTime(at)}.`);
  });

  it('promises no next try for a backup nobody scheduled', () => {
    useSettingsStore.setState({ billingProfile: PAID, backupGlobalEnabled: false, backupSchedules: {}, backupState: { [ACCOUNT.id]: { lastStatus: 'limit', lastError: null } } });
    useBackupStore.setState({ nativeStatus: { queue: [{ accountId: ACCOUNT.id, stage: 'limit', hold: true, notBefore: Date.now() + 3_600_000 }] } });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser />);

    expect(screen.getByTestId('backup-limit-notice').textContent)
      .toBe('Backup paused at your daily download limit. Run the backup again later to continue where it stopped.');
  });

  it.each([false, true])('shows the verified count (global schedule: %s)', globalEnabled => {
    useBackupStore.setState({ activeBackup: { active: true, done: false, accountId: ACCOUNT.id, openFolders: [{ folder: 'INBOX', saved: 0, to_save: 0, checked: 1200, to_check: 5000 }] } });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled={globalEnabled} />);
    expect(screen.getByTestId('backup-card-progress').textContent).toContain('Verifying 1,200 of 5,000 emails');
  });
});

// Phase 5 (D7): "not yet in your vault" is for every user, so it sits outside
// the Premium blur, once per card. With Premium the card's own lanes say it.
describe('BackupAccountCard - the not-in-vault row', () => {
  const stubs = () => [...document.querySelectorAll('[data-testid="vault-gap-row-stub"]')];

  it('shows it once, outside the Premium blur, for a free user', () => {
    render(<BackupAccountCard account={ACCOUNT} isPaidUser={false} globalEnabled={false} />);
    expect(stubs()).toHaveLength(1);
    expect(stubs()[0].dataset.accountId).toBe(ACCOUNT.id);
    expect(stubs()[0].closest('[aria-hidden="true"]')).toBe(null);
    expect(stubs()[0].closest('.pointer-events-none')).toBe(null);
  });

  it.each([
    ['with its own schedule', false],
    ['under the global schedule', true],
  ])('leaves it out for a Premium user %s: the lanes say it', (_, globalEnabled) => {
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled={globalEnabled} />);
    expect(stubs()).toHaveLength(0);
  });
});

describe('BackupAccountCard exact execution projection', () => {
  it('ignores an old nonterminal frame after another execution starts', async () => {
    useBackupStore.setState({activeBackup:activeRun({runId:'run-b',executionId:'exec-b',openFolders:[{folder:'CURRENT',saved:1,to_save:5}],totalFolders:10,completedFolders:4,completedEmails:40})});
    renderCard(); await waitFor(()=>expect(typeof eventHandlers['archive-progress']).toBe('function'));
    await act(async()=>{eventHandlers['backup-progress']?.({payload:{account_id:ACCOUNT.id,runId:'run-a',executionId:'exec-a',active:true,folder:'STALE',total_folders:10,completed_folders:1,completed_emails:1}});});
    expect(progress().textContent).toContain('CURRENT');expect(progress().textContent).not.toContain('STALE');
  });
  it('ignores an old terminal frame without clearing the current execution display', async () => {
    useBackupStore.setState({activeBackup:activeRun({runId:'run-b',executionId:'exec-b',openFolders:[{folder:'CURRENT',saved:1,to_save:5}],totalFolders:10,completedFolders:4,completedEmails:40})});
    renderCard();await waitFor(()=>expect(typeof eventHandlers['archive-progress']).toBe('function'));
    await act(async()=>{eventHandlers['archive-progress']({payload:{operation:'backup',accountId:ACCOUNT.id,active:true,slowDriveMs:4500,total:10,completed:4}});});
    expect(screen.getByText(/Backup drive is slow/)).toBeTruthy();
    await act(async()=>{eventHandlers['backup-progress']?.({payload:{account_id:ACCOUNT.id,runId:'run-a',executionId:'exec-a',active:false}});});
    expect(screen.getByText(/Backup drive is slow/)).toBeTruthy();expect(progress().textContent).toContain('CURRENT');
  });
});

// 2026-12-28: a card whose last backup ran before the counts existed showed no
// bars until the next run, two days later.
describe('BackupAccountCard - counts without waiting for a run', () => {
  const unique = { emails: 6, vault: 4, copied: 2, checked: 4, entries: 6, entries_vault: 4, as_of: 1 };
  const FULL = { emails: 6, vault: 4, copied: 2, complete: true, unique };
  const setup = async (coverage, backupState = { lastStatus: 'success', lastBackupTime: 1 }) => {
    const api = await import('../../../services/api');
    const { resolveServerAccount } = await import('../../../services/authUtils');
    resolveServerAccount.mockResolvedValue({ ok: true, account: ACCOUNT });
    api.backupStatus.mockReset().mockResolvedValue({ folders: [] });
    refresh.mockImplementation(async () => useBackupStore.setState({ nativeStatus: { coverage: { [ACCOUNT.id]: FULL } } }));
    useSettingsStore.setState({ externalBackupLocation: { displayPath: '/Volumes/Backup' }, backupState: { [ACCOUNT.id]: backupState } });
    useBackupStore.setState({ nativeStatus: { coverage: coverage ? { [ACCOUNT.id]: coverage } : {} } });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled />);
    return api.backupStatus;
  };
  afterEach(() => { refresh.mockReset(); useSettingsStore.setState({ externalBackupLocation: null }); });

  it.each([
    ['nothing is counted yet', null],
    ['the backup folder is not counted yet', { ...FULL, copied: null, unique: { ...unique, copied: null } }],
    ['the emails were only counted per folder', { ...FULL, unique: undefined }],
  ])('counts once and shows the bars when %s', async (_, coverage) => {
    const check = await setup(coverage);
    await waitFor(() => expect(screen.getByTestId('backup-lane-folder').textContent).toContain('2 of 6'));
    expect(screen.getByTestId('backup-lane-vault').textContent).toContain('4 of 6');
    expect(check).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('backup-verification-tree')).toBe(null);
  });

  it.each([
    ['the counts are there', FULL, undefined],
    ['nothing was ever backed up', null, {}],
    ['the account is at its download limit', null, { lastStatus: 'limit', lastBackupTime: 1 }],
  ])('leaves the server alone when %s', async (_, coverage, backupState) => {
    const check = await setup(coverage, backupState);
    await act(async () => {});
    expect(check).not.toHaveBeenCalled();
  });
});

// The daemon answers a coverage check with a catalog key. The card printed the
// key itself: "errors.E_ABD_NO_BACKUP_DRIVE".
describe('BackupAccountCard - a coverage check that fails', () => {
  it.each([
    ['an Error', new Error('errors.E_ABD_NO_BACKUP_DRIVE')],
    ['the bare string Tauri rejects with', 'errors.E_ABD_NO_BACKUP_DRIVE'],
  ])('words the catalog key it was given as %s', async (_, rejection) => {
    const api = await import('../../../services/api');
    const auth = await import('../../../services/authUtils');
    auth.resolveServerAccount.mockResolvedValue({ ok: true, account: ACCOUNT });
    api.backupStatus.mockRejectedValue(rejection);
    renderCard();

    await act(async () => { screen.getByText('Compare with the server').click(); });

    await waitFor(() => expect(screen.getByText('The backup drive is not available.')).toBeTruthy());
    expect(screen.queryByText(/errors\.E_ABD/)).toBe(null);
  });

  it('names the folder a catalog key carries', async () => {
    const api = await import('../../../services/api');
    const auth = await import('../../../services/authUtils');
    auth.resolveServerAccount.mockResolvedValue({ ok: true, account: ACCOUNT });
    api.backupStatus.mockRejectedValue('errors.backupFolderUnreadable: Outbox');
    renderCard();

    await act(async () => { screen.getByText('Compare with the server').click(); });

    await waitFor(() => expect(screen.getByText('The server did not open the folder Outbox, so no coverage figure can be given. Try again.')).toBeTruthy());
  });
});

// Every run backs up every folder: a picker here chose nothing, and the command
// that filled it is gone.
it('offers no folder choice and asks the shell for no folder list', () => {
  const invoke = vi.fn().mockResolvedValue(null);
  window.__TAURI__ = { core: { invoke } };
  try {
    renderCard();
    expect(invoke.mock.calls.map(([command]) => command)).not.toContain('list_mailboxes');
  } finally { delete window.__TAURI__; }
});

// 2026-12-27, a customer: green "every copy is in your vault" beside brown "151
// emails failed to copy to external backup". "Which is it?" One line decides,
// and each place has its own count.
describe('BackupAccountCard - one verdict, two places', () => {
  const FULL = { emails: 48210, vault: 48210, copied: 48210, complete: true };
  const show = (coverage, state = { lastStatus: 'success', lastBackupTime: 1 }, more = {}) => {
    useSettingsStore.setState({ backupState: { [ACCOUNT.id]: state }, externalBackupLocation: { status: 'ready', displayPath: '/drive/MailVault' } });
    useBackupStore.setState({ nativeStatus: { coverage: { [ACCOUNT.id]: coverage }, ...more } });
    return render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled />);
  };
  const lane = where => screen.getByTestId(`backup-lane-${where}`).textContent;

  it('is green only when both places hold every email', () => {
    show(FULL);
    expect(screen.getByText('Everything is backed up').className).toContain('text-mail-success');
    expect(lane('vault')).toContain('48,210 of 48,210All emails');
    expect(lane('folder')).toContain('/drive/MailVault');
    expect(screen.queryByTestId('backup-missing')).toBe(null);
  });

  it('counts the missing copies, says why, and lists them on request', async () => {
    show({ ...FULL, copied: 48059, why: 'errors.backupFolderSilent' }, { lastStatus: 'degraded', lastError: '151 emails failed to copy to external backup' });
    expect(screen.getByTestId('backup-verdict').textContent).toBe('151 emails are missing from your backup folder');
    expect(screen.queryByText(/failed to copy to external backup/)).toBe(null);
    expect(screen.queryByText('Everything is backed up')).toBe(null);
    expect(lane('vault')).toContain('48,210 of 48,210');
    expect(screen.queryByText('All emails')).toBeNull();
    expect(lane('folder')).toContain('48,059 of 48,210151 missing.');
    expect(screen.getByTestId('backup-missing').textContent).toContain('The backup folder stopped answering. The next backup copies them.');
    expect(button().textContent).toBe('Copy them now');

    sendMock.mockResolvedValue({ count: 151, emails: [{ mailbox: 'INBOX', uid: 7, subject: 'Invoice', from: { name: 'Shop', address: 'shop@mock.test' }, date: null }] });
    await act(async () => { screen.getByTestId('backup-missing-show').click(); });
    expect(sendMock).toHaveBeenCalledWith('backup.uncopied', { accountId: ACCOUNT.id });
    expect(screen.getByTestId('backup-missing-list').textContent).toBe('InvoiceShop · INBOXAnd 150 more');
  });

  it('never calls a partly counted account backed up, and gives no total for it', () => {
    show({ emails: 900, vault: 900, copied: 900, complete: false });
    expect(verdict()).toBe('unfinished');
    expect(lane('vault')).toContain('900 emails');
    expect(lane('vault')).not.toContain(' of ');
  });

  it('says a run that lost the backup folder is incomplete, whatever the counts', () => {
    show(FULL, { lastStatus: 'degraded', lastError: 'errors.backupDriveStuck' });
    expect(verdict()).toBe('incomplete');
    expect(screen.queryByText('All emails')).toBeNull();
    expect(screen.getByTestId('backup-lane-folder').querySelector('.bg-mail-success')).toBeNull();
    expect(screen.getByText(/The backup folder did not answer in time/)).toBeTruthy();
  });

  it('tells a new backup folder from none at all', () => {
    show({ emails: 5, vault: 5, copied: null, complete: true });
    expect(verdict()).toBe('nextFills');
    act(() => useSettingsStore.setState({ externalBackupLocation: null }));
    expect(verdict()).toBe('thisComputer');
    expect(lane('folder')).toContain('Add a backup folder on another drive');
  });

  it('shows the counts and every open folder of the run itself', () => {
    show(FULL);
    act(() => useBackupStore.setState({ activeBackup: activeRun({
      totalFolders: 23, completedFolders: 0, doneFolders: 7, coverage: { emails: 100, vault: 80, copied: 70, complete: true },
      openFolders: [{ folder: 'INBOX', saved: 210, to_save: 400, checked: 0, to_check: 0 }, { folder: 'Work', saved: 0, to_save: 0, checked: 0, to_check: 0 }],
    }) }));
    expect(lane('vault')).toContain('80 of 10020 emails still to download');
    expect(lane('folder')).toContain('70 of 10020 follow as they download. 10 missing.');
    expect(progress().textContent).toContain('7 of 23 folders done2 in progress, 14 waiting');
    expect(screen.getAllByTestId('backup-open-folder').map(row => row.textContent)).toEqual(['INBOX210 of 400 emails', 'WorkListing emails']);
  });

  it('says when an overdue run starts, not when it was due', () => {
    show(FULL, undefined, { nextEligibleTimes: { [ACCOUNT.id]: Date.now() - 60_000 } });
    expect(screen.getByText(/Next: due now, starts when you have not used the app for 3 minutes/)).toBeTruthy();
  });

  it('names the account it waits for', () => {
    show(FULL);
    act(() => useBackupStore.setState({ queue: [ACCOUNT.id], activeBackup: activeRun({ accountId: OTHER, accountEmail: 'vader@mock.test' }) }));
    expect(screen.getByTestId('backup-verdict').textContent).toBe('Account queue · 1 of 1 · Starts after vader@mock.test');
    act(() => useBackupStore.setState({ queue: ['another', ACCOUNT.id] }));
    expect(screen.getByTestId('backup-verdict').textContent).toBe('Account queue · 2 of 2');
  });
});

// 2026-12-30, a customer with 215,690 emails, all saved, read "76%": the count
// added up every Gmail label an email has.
describe('BackupAccountCard - each email counted once', () => {
  const AT = Date.UTC(2026, 11, 30, 9);
  const UNIQUE = { emails: 215690, vault: 215690, copied: 215690, checked: 215690, entries: 365492, entries_vault: 278531, as_of: AT };
  const LABELS_BEHIND = { emails: 368000, vault: 281039, copied: 281039, complete: true, unique: UNIQUE };
  const show = (coverage, lastStatus = 'success', store = {}) => {
    useSettingsStore.setState({ billingProfile: PAID, backupState: { [ACCOUNT.id]: { lastStatus, lastBackupTime: 1 } }, externalBackupLocation: { status: 'ready', displayPath: '/drive/MailVault' } });
    useBackupStore.setState({ nativeStatus: { coverage: { [ACCOUNT.id]: coverage } }, ...store });
    return render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled />);
  };
  const archived = () => screen.queryByTestId('backup-archived');
  afterEach(() => useSettingsStore.setState({ externalBackupLocation: null }));

  it('says the archive is complete while label copies are still to come', () => {
    show(LABELS_BEHIND);
    expect(verdict()).toBe('labels');
    expect(screen.getByTestId('backup-lane-folder').textContent).toContain('215,690 of 215,690');
    expect(screen.getByTestId('backup-label-copies').textContent).toContain('278,531 of 365,492');
    expect(archived().textContent).toContain('Archive complete: all 215,690 emails are in your backup folder');
    expect(archived().textContent).toContain(formatDateTime(AT));
  });

  it('says so at a download limit too', () => {
    show(LABELS_BEHIND, 'limit');
    expect(verdict()).toBe('paused');
    expect(archived()).not.toBe(null);
  });

  it.each([
    ['one email is not in the vault', { ...LABELS_BEHIND, unique: { ...UNIQUE, vault: 215689, copied: 215689 } }],
    ['one email is not in the backup folder', { ...LABELS_BEHIND, unique: { ...UNIQUE, copied: 215689 } }],
    ['kept old mail is not in the backup folder', { ...LABELS_BEHIND, copied: 281038 }],
    ['only folders were counted', { ...LABELS_BEHIND, unique: undefined }],
    ['the last run lost the folder', LABELS_BEHIND, 'degraded'],
    ['the last run failed', LABELS_BEHIND, 'failed'],
    ['a run writes to the folder', LABELS_BEHIND, 'success', { activeBackup: activeRun() }],
    ['a run is next in line', LABELS_BEHIND, 'success', { queue: [ACCOUNT.id] }],
  ])('never says so when %s', (_, coverage, status, store) => {
    show(coverage, status, store);
    expect(archived()).toBe(null);
  });

  it('counts what is still to download in emails, not in label copies', () => {
    show({ ...LABELS_BEHIND, unique: { ...UNIQUE, vault: 215680, copied: 215680 } });
    expect(screen.getByTestId('backup-verdict').textContent).toBe('10 emails still to download');
  });

  it('explains the numbers on request', async () => {
    show(LABELS_BEHIND);
    await act(async () => { screen.getByTestId('backup-about').click(); });
    expect(screen.getByRole('dialog').textContent).toContain('It does not limit backups.');
  });
});
