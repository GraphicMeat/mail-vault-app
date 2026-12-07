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

const ACCOUNT = { id: 'acc-luke', email: 'luke@mock.test' };
const OTHER = 'acc-vader';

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

  it("shows the account's stored size once maildir_storage_stats replies", async () => {
    renderCard();
    // M4a: was stuck at '--' forever because the card read the wrong key
    // (`total_bytes`) off a reply that has always been `totalBytes`.
    await waitFor(() => expect(screen.getByText('2 KB')).toBeTruthy());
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
