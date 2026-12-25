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

const triggerManualBackup = vi.fn().mockResolvedValue({ status: 'success' });
vi.mock('../../../services/backupScheduler', () => ({
  backupScheduler: { triggerManualBackup: (...a) => triggerManualBackup(...a) },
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

const button = () => screen.getByTestId('backup-now-button');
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
    upsellBackupShown: false, backupScope: 'archived',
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
    expect(progress()).not.toBe(null);
    expect(progress().contains(bar)).toBe(true);
    expect(bar.className).toContain('animate-pulse');
    expect(bar.style.width).toBe('');
    expect(button().textContent).toContain('Backing up...');
    expect(button().disabled).toBe(true);
  });

  it('measures the bar once the totals arrive', () => {
    useBackupStore.setState({
      activeBackup: activeRun({ folder: 'INBOX', totalFolders: 9, completedFolders: 3, completedEmails: 120 }),
    });
    renderCard();

    const bar = screen.getByTestId('backup-card-bar');
    expect(bar.style.width).toBe('33%');
    expect(bar.className).not.toContain('animate-pulse');
    expect(progress().textContent).toContain('(3/9');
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
    useBackupStore.setState({ activeBackup: activeRun({ folder: 'Archive', totalFolders: 9, completedFolders: 3 }) });
    renderCard();

    eventHandlers['backup-progress']?.({
      payload: {
        account_id: ACCOUNT.id, folder: 'Complete', total_folders: 9,
        completed_folders: 9, completed_emails: 500, active: false,
      },
    });

    // A stale raw event must not repaint the facade's correlated live projection.
    await waitFor(() => expect(progress().textContent).toContain('Archive'));
    expect(progress().textContent).toContain('(3/9');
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

    await waitFor(() => expect(screen.getByText('1395 emails')).toBeTruthy());
    expect(screen.getByText('2 KB')).toBeTruthy();
    expect(screen.queryByText('0 emails')).toBe(null);
    expect(screen.queryByText('850.00 MB')).toBe(null);
  });

  it('reads the vault again when a run ends', async () => {
    sendMock.mockResolvedValue({ totalBytes: 4096, emailCount: 2, vaultBytes: 2048, vaultCount: 1 });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled />);
    await waitFor(() => expect(screen.getByText('1 email')).toBeTruthy());

    sendMock.mockResolvedValue({ totalBytes: 8192, emailCount: 4, vaultBytes: 4096, vaultCount: 3 });
    act(() => { useSettingsStore.setState({ backupState: { [ACCOUNT.id]: { lastStatus: 'success', lastBackupTime: Date.now() } } }); });

    await waitFor(() => expect(screen.getByText('3 emails')).toBeTruthy());
    expect(screen.getByText('4 KB')).toBeTruthy();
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
    useBackupStore.setState({ activeBackup: { active: true, done: false, accountId: ACCOUNT.id, folder: 'INBOX', checkedInFolder: 1200, toCheckInFolder: 5000 } });
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled={globalEnabled} />);
    expect(screen.getByTestId('backup-card-progress').textContent).toContain('Verifying 1,200 of 5,000 emails');
  });
});

// Phase 5 (D7): "not yet in your vault" is for every user, so it sits outside
// the Premium blur, once per card, in all three layouts.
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
  ])('shows it once for a Premium user %s', (_, globalEnabled) => {
    render(<BackupAccountCard account={ACCOUNT} isPaidUser globalEnabled={globalEnabled} />);
    expect(stubs()).toHaveLength(1);
    expect(stubs()[0].dataset.accountId).toBe(ACCOUNT.id);
  });
});

describe('BackupAccountCard exact execution projection', () => {
  it('ignores an old nonterminal frame after another execution starts', async () => {
    useBackupStore.setState({activeBackup:activeRun({runId:'run-b',executionId:'exec-b',folder:'CURRENT',totalFolders:10,completedFolders:4,completedEmails:40})});
    renderCard(); await waitFor(()=>expect(typeof eventHandlers['archive-progress']).toBe('function'));
    await act(async()=>{eventHandlers['backup-progress']?.({payload:{account_id:ACCOUNT.id,runId:'run-a',executionId:'exec-a',active:true,folder:'STALE',total_folders:10,completed_folders:1,completed_emails:1}});});
    expect(progress().textContent).toContain('CURRENT');expect(progress().textContent).not.toContain('STALE');
  });
  it('ignores an old terminal frame without clearing the current execution display', async () => {
    useBackupStore.setState({activeBackup:activeRun({runId:'run-b',executionId:'exec-b',folder:'CURRENT',totalFolders:10,completedFolders:4,completedEmails:40})});
    renderCard();await waitFor(()=>expect(typeof eventHandlers['archive-progress']).toBe('function'));
    await act(async()=>{eventHandlers['archive-progress']({payload:{operation:'backup',accountId:ACCOUNT.id,active:true,slowDriveMs:4500,total:10,completed:4}});});
    expect(screen.getByText(/Backup drive is slow/)).toBeTruthy();
    await act(async()=>{eventHandlers['backup-progress']?.({payload:{account_id:ACCOUNT.id,runId:'run-a',executionId:'exec-a',active:false}});});
    expect(screen.getByText(/Backup drive is slow/)).toBeTruthy();expect(progress().textContent).toContain('CURRENT');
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

    await act(async () => { screen.getByText('Verify backup coverage').click(); });

    await waitFor(() => expect(screen.getByText('The backup drive is not available.')).toBeTruthy());
    expect(screen.queryByText(/errors\.E_ABD/)).toBe(null);
  });

  it('names the folder a catalog key carries', async () => {
    const api = await import('../../../services/api');
    const auth = await import('../../../services/authUtils');
    auth.resolveServerAccount.mockResolvedValue({ ok: true, account: ACCOUNT });
    api.backupStatus.mockRejectedValue('errors.backupFolderUnreadable: Outbox');
    renderCard();

    await act(async () => { screen.getByText('Verify backup coverage').click(); });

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
