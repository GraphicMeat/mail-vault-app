// @vitest-environment jsdom

import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useBackupStore } from '../../stores/backupStore';
import { useViewStore } from '../../stores/viewStore';
import { setHoveredAccount, clearHoveredAccount, useAccountHoverStore } from '../../stores/accountHoverStore';
import { t } from '../../i18n';
import '../../services/workflows/bindStoreActions';
import { legacySidebarLayout } from '../../utils/sidebarLayouts';
import { normalizeSidebarHidden } from '../../utils/sidebarCustomize';

vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  readLocalEmailIndex: async () => [],
}));

const accounts = [
  { id: 'studio', name: 'Old studio name', email: 'studio@example.com', authType: 'password' },
  { id: 'personal', name: 'Personal', email: 'personal@example.com', authType: 'oauth2' },
];
const viewStoreInitial = useViewStore.getState();
const VIEW = { id: 'v1', name: 'Receipts', icon: 'tag', position: 0, builtin: null, def: {} };

beforeEach(() => {
  useSettingsStore.setState({
    sidebarCollapsed: false, sidebarStyle: 'list', sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarBackupStatusLocation: 'avatar',
    // The full sidebar (every shortcut, the bottom bar), not a new install's quieter one.
    sidebarDensity: 'comfortable', sidebarFooter: true, sidebarHidden: normalizeSidebarHidden(null),
    backupGlobalEnabled: false, backupSchedules: {}, backupState: {}, displayNames: { studio: 'Design studio' },
    hiddenAccounts: {}, accountOrder: [], accountColors: {}, unreadPerAccount: { personal: 3 },
    expandedFolders: {}, foldedAccounts: { studio: false, personal: false }, transferHoverEnabled: false, billingProfile: null,
  });
  useBackupStore.setState({ activeBackup: null });
  useViewStore.setState(viewStoreInitial, true);
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false,
    mailboxes: [{ name: 'INBOX', path: 'INBOX' }, { name: 'Archive', path: 'Archive', specialUse: '\\Archive' }],
    emails: [{ uid: 1, subject: 'Sample', date: '2026-09-08' }], localEmails: [],
    connectionStatus: 'connected', connectionError: null, connectionErrorType: null,
    suspectEmptyServerData: null, loading: false, loadingMore: false, totalEmails: 1,
    viewMode: 'all', folderStatus: {},
  });
});

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('Sidebar navigation', () => {
  it('makes Insights the only selected navigation entry while open', () => {
    render(<Sidebar insightsOpen onOpenInsights={() => {}} />);
    expect(screen.getByTestId('open-insights').getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Design studio, studio@example.com' }).getAttribute('aria-current')).toBeNull();
  });
  it('makes Notes to Self the only selected navigation entry while open', () => {
    const onOpenNotes = vi.fn();
    render(<Sidebar notesOpen onOpenNotes={onOpenNotes} />);
    expect(screen.getByTestId('open-notes').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('open-insights').getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('button', { name: 'Design studio, studio@example.com' }).getAttribute('aria-current')).toBeNull();
    fireEvent.click(screen.getByTestId('open-notes'));
    expect(onOpenNotes).toHaveBeenCalledTimes(1);
  });
  it('makes Contacts the only selected navigation entry while open', () => {
    const onOpenContacts = vi.fn();
    render(<Sidebar contactsOpen onOpenContacts={onOpenContacts} />);
    expect(screen.getByTestId('open-contacts').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('open-notes').getAttribute('aria-current')).toBeNull();
    expect(screen.getByTestId('open-insights').getAttribute('aria-current')).toBeNull();
    expect(document.querySelectorAll('[aria-current="true"]')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('open-contacts'));
    expect(onOpenContacts).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])('leaves no folder or view selected under Notes to Self (collapsed %s)', collapsed => {
    useSettingsStore.setState({ sidebarCollapsed: collapsed });
    const openView = vi.fn(async () => true);
    useViewStore.setState({ views: [VIEW], activeViewId: 'v1', openView, closeView: vi.fn() });
    const onOpenMail = vi.fn();
    render(<Sidebar notesOpen onOpenMail={onOpenMail} />);
    expect(document.querySelector('[aria-current="true"]')).toBeNull();
    act(() => useViewStore.setState({ activeViewId: null }));
    expect(document.querySelector('[aria-current="true"]')).toBeNull();
    // A view click is a way out of the board like any mail entry.
    fireEvent.click(screen.getByTestId('view-row-v1'));
    expect(onOpenMail).toHaveBeenCalledOnce();
    expect(openView).toHaveBeenCalledWith(VIEW, { inbox: true });
  });
  it('leaves no All Inboxes folder selected under Notes to Self', () => {
    useMailStore.setState({ unifiedInbox: true, unifiedFolder: 'INBOX' });
    render(<Sidebar notesOpen />);
    expect(document.querySelector('[aria-current="true"]')).toBeNull();
  });
  it('does not visually select collapsed All Inboxes while Insights is open', () => {
    useSettingsStore.setState({ sidebarCollapsed: true });
    useMailStore.setState({ unifiedInbox: true });
    render(<Sidebar insightsOpen onOpenInsights={() => {}} />);
    expect(screen.getByTestId('all-inboxes-btn').className).not.toContain('bg-mail-accent/10');
    expect(screen.getByTestId('open-insights').className).toContain('sidebar-account-selected');
  });
  it.each(['list', 'tagcloud'])('uses the saved account name and address in %s navigation', style => {
    useSettingsStore.setState({ sidebarStyle: style });
    render(<Sidebar />);
    const row = screen.getByRole('button', { name: 'Design studio, studio@example.com' });
    expect(within(row).getByText('Design studio')).toBeTruthy();
    expect(within(row).getByText('studio@example.com')).toBeTruthy();
    expect(screen.queryByText('Old studio name')).toBeNull();
  });

  it.each([false, true])('lights the account a list row points at, and only that one (collapsed %s)', collapsed => {
    useSettingsStore.setState({ sidebarCollapsed: collapsed });
    useMailStore.setState({ unifiedInbox: true });
    render(<Sidebar />);
    const rows = () => [...document.querySelectorAll(collapsed ? '[data-pointed]' : '.sidebar-account-pointed')];
    expect(rows()).toHaveLength(0);
    act(() => setHoveredAccount('personal'));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent + rows()[0].getAttribute('aria-label')).toContain('Personal');
    // Another row taking the pointer moves the light; a stale leave cannot wipe it.
    act(() => setHoveredAccount('studio'));
    act(() => clearHoveredAccount('personal'));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].getAttribute('aria-label') || rows()[0].textContent).toContain('studio@example.com');
    act(() => clearHoveredAccount('studio'));
    expect(rows()).toHaveLength(0);
    expect(useAccountHoverStore.getState().accountId).toBeNull();
  });

  it.each([true, false])('keeps Settings and Refresh outside the scrolling navigation with footer %s', sidebarFooter => {
    useSettingsStore.setState({ sidebarFooter });
    const onOpenSettings = vi.fn();
    render(<Sidebar onOpenSettings={onOpenSettings} />);
    const header = screen.getByTestId('sidebar-header');
    const refreshArea = sidebarFooter ? document.querySelector('.sidebar-footer') : header;
    expect(within(refreshArea).getByTitle('Refresh emails')).toBeTruthy();
    fireEvent.click(within(header).getByRole('button', { name: 'Settings' }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(screen.getAllByTestId('open-settings')).toHaveLength(1);
  });

  // A tap on a phone reports a pointer over the row; the switch for this readout is not offered there.
  it.each([['', true], ['true', false]])('shows an account\'s data usage under the pointer, never on a phone (ARIA_PHONE=%j)', async (phone, shown) => {
    vi.stubEnv('ARIA_PHONE', phone);
    vi.useFakeTimers();
    useSettingsStore.setState({ transferHoverEnabled: true });
    render(<Sidebar />);
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Design studio, studio@example.com' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    vi.unstubAllEnvs();
    expect(!!document.querySelector('body > .fixed.w-64')).toBe(shown);
  });

  it('updates a renamed account immediately and keeps its name in the collapsed rail', () => {
    render(<Sidebar />);
    act(() => useSettingsStore.setState({ displayNames: { studio: 'Client work' } }));
    expect(screen.getByRole('button', { name: 'Client work, studio@example.com' })).toBeTruthy();
    act(() => useSettingsStore.setState({ sidebarCollapsed: true }));
    expect(screen.getByRole('button', { name: 'Client work, studio@example.com' })).toBeTruthy();
  });

  it.each([false, true])('exposes backup separately from account activation when collapsed is %s', collapsed => {
    useSettingsStore.setState({
      sidebarCollapsed: collapsed,
      billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active' },
      backupSchedules: { studio: { enabled: true, interval: 'daily' } },
      backupState: { studio: { lastStatus: 'success', lastBackupTime: Date.now() } },
    });
    const onOpenBackup = vi.fn();
    render(<Sidebar onOpenBackup={onOpenBackup} />);
    const account = screen.getByRole('button', { name: 'Design studio, studio@example.com' });
    const backup = screen.getByRole('button', { name: 'Backup up to date' });
    expect(account.tagName).toBe('BUTTON');
    expect(account.contains(backup)).toBe(false);
    expect(backup.closest('[role="button"]')).toBeNull();
    fireEvent.click(backup);
    expect(onOpenBackup).toHaveBeenCalledWith('studio');
  });

  describe.each(['avatar', 'row'])('backup health with %s placement', placement => {
    it.each([
      ['success', 1, 'sidebar.backupUpDate'],
      ['success', 72, 'sidebar.backupUpDate'],
      ['failed', 1, 'sidebar.backupFailedClickView'],
      ['degraded', 1, 'sidebar.backupIncompleteClickView'],
      [null, null, 'sidebar.neverBackedUpClickConfigure'],
      [null, 72, 'sidebar.backupOverdueClickView'],
    ])('preserves the meaning of %s after %s hours', (lastStatus, hoursAgo, labelKey) => {
      useSettingsStore.setState({
        sidebarBackupStatusLocation: placement,
        billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active' },
        backupSchedules: { studio: { enabled: true, interval: 'daily' } },
        backupState: { studio: { lastStatus, lastBackupTime: hoursAgo === null ? 0 : Date.now() - hoursAgo * 3600_000 } },
      });
      render(<Sidebar />);
      expect(screen.getByRole('button', { name: t(labelKey) }).title).toBe(t(labelKey));
      expect(document.querySelectorAll('.sidebar-backup-status')).toHaveLength(1);
    });

    it('only exposes schedule health when automatic backups can run', () => {
      useSettingsStore.setState({ sidebarBackupStatusLocation: placement, backupGlobalEnabled: true });
      render(<Sidebar />);
      expect(document.querySelector('.sidebar-backup-status')).toBeNull();
      act(() => useSettingsStore.setState({ billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active' } }));
      expect(screen.getAllByRole('button', { name: t('sidebar.neverBackedUpClickConfigure') })).toHaveLength(2);
      act(() => useSettingsStore.setState({ backupGlobalEnabled: false }));
      expect(document.querySelector('.sidebar-backup-status')).toBeNull();
    });
  });

  it('shows the latest failure when a hidden indicator is restored on a memoized account row', () => {
    useSettingsStore.setState({
      sidebarBackupStatusLocation: 'hidden',
      billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active' },
      backupSchedules: { studio: { enabled: true, interval: 'daily' } },
      backupState: { studio: { lastStatus: 'success', lastBackupTime: Date.now() } },
    });
    render(<Sidebar />);
    act(() => useSettingsStore.setState({ backupState: { ...useSettingsStore.getState().backupState, studio: { ...useSettingsStore.getState().backupState.studio, lastStatus: 'failed' } } }));
    expect(screen.queryByRole('button', { name: t('sidebar.backupFailedClickView') })).toBeNull();
    act(() => useSettingsStore.getState().setSidebarBackupStatusLocation('row'));
    expect(screen.getByRole('button', { name: t('sidebar.backupFailedClickView') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('sidebar.backupUpDate') })).toBeNull();
  });

  it.each([false, true])('keeps live backup progress available with hidden account icons (collapsed: %s)', collapsed => {
    useSettingsStore.setState({ sidebarCollapsed: collapsed, sidebarBackupStatusLocation: 'hidden' });
    useBackupStore.setState({ activeBackup: {
      active: true, done: false, accountId: 'studio', accountEmail: 'studio@example.com',
      totalFolders: 4, completedFolders: 2, queueLength: 0,
    } });
    const onOpenBackup = vi.fn();
    render(<Sidebar onOpenBackup={onOpenBackup} />);
    expect(document.querySelector('.sidebar-backup-status')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Backing up studio@example.com/ }));
    expect(onOpenBackup).toHaveBeenCalledOnce();
  });

  it('updates the account queue while the same folders are running', () => {
    useSettingsStore.setState({ sidebarCollapsed: false });
    useBackupStore.setState({ queue: ['other'], activeBackup: {
      active: true, accountId: 'studio', totalFolders: 5, doneFolders: 2, queueLength: 0,
    } });
    render(<Sidebar onOpenBackup={vi.fn()} />);
    expect(screen.getByText('1 other account starts when this one ends.')).toBeTruthy();
    act(() => useBackupStore.setState({ queue: [] }));
    expect(screen.queryByText(/other account starts/)).toBeNull();
  });

  it.each([false, true])('names the account of a run it heard of before the accounts loaded (collapsed: %s)', collapsed => {
    const { accounts } = useMailStore.getState();
    useSettingsStore.setState({ sidebarCollapsed: collapsed });
    useBackupStore.setState({ activeBackup: {
      active: true, done: false, accountId: 'late', accountEmail: undefined, totalFolders: 0, completedFolders: 0, queueLength: 0,
    } });
    render(<Sidebar onOpenBackup={vi.fn()} />);
    expect(document.body.innerHTML).not.toContain('undefined');
    act(() => useMailStore.setState({ accounts: [...accounts, { id: 'late', email: 'late@example.com' }] }));
    expect(screen.getByRole('button', { name: /Backing up late@example.com/ })).toBeTruthy();
  });

  it('leaves the mail locations to the message list header', () => {
    render(<Sidebar />);
    expect(screen.queryByText('Show mail from')).toBeNull();
    // All mail / Server / Vault sit in the list header (mailSourceInListHeader.test.jsx).
    expect(screen.queryByRole('group', { name: t('sidebar.mailSource') })).toBeNull();
  });

  it('puts repair and server-change details in the account dialog without displaying technical text in navigation', () => {
    vi.useFakeTimers();
    useMailStore.setState({ connectionStatus: 'error', connectionErrorType: 'serverError', connectionError: 'IMAP greeting failed: test detail' });
    render(<Sidebar />);
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.queryByText('IMAP greeting failed: test detail')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Change server' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.details') }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('IMAP greeting failed: test detail')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Change server' })).toBeTruthy();
    expect(within(dialog).getByText('studio@example.com')).toBeTruthy();
  });

  it('scopes the cached-data notice to its own account', () => {
    // The notice group is keyed by account so switching accounts SWAPS it
    // rather than collapsing the outgoing card. Without the key the exiting
    // card lingers for the length of its animation, over the incoming
    // account's row.
    render(<Sidebar />);
    act(() => useMailStore.setState({
      suspectEmptyServerData: { accountId: 'studio', type: 'emails', message: 'Cached copy shown.', timestamp: 1 },
    }));
    expect(screen.getByTestId('cached-data-banner')).toBeTruthy();
    act(() => useMailStore.setState({ activeAccountId: 'personal' }));
    expect(screen.queryByTestId('cached-data-banner')).toBeNull();
  });

  it('waits for a persistent error on each account before offering its repair', () => {
    vi.useFakeTimers();
    useMailStore.setState({ connectionStatus: 'error', connectionErrorType: 'serverError', connectionError: 'Connection failed' });
    render(<Sidebar />);
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByRole('button', { name: t('sidebar.details') })).toBeTruthy();
    act(() => useMailStore.setState({ activeAccountId: 'personal', connectionErrorType: 'oauthExpired' }));
    expect(screen.queryByRole('button', { name: t('sidebar.reconnect') })).toBeNull();
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByRole('button', { name: t('sidebar.reconnect') })).toBeTruthy();
  });
});

describe('connection notice Retry', () => {
  const realActivate = useMailStore.getState().activateAccount;
  afterEach(() => useMailStore.setState({ activateAccount: realActivate }));

  // With the real AnimatePresence the card stays in the DOM while it animates
  // out, and its Retry is still clickable. (Hiding itself is covered in
  // sidebarConnectionRetry.test.jsx, where exits finish at once.)
  it('starts one retry however often Retry is clicked while it runs', async () => {
    let finish;
    const activateAccount = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    vi.useFakeTimers();
    useMailStore.setState({ connectionStatus: 'error', connectionErrorType: 'serverError', connectionError: 'Connection failed', activateAccount });
    render(<Sidebar />);
    act(() => vi.advanceTimersByTime(3000));
    const retry = screen.getByRole('button', { name: t('common.retry') });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(activateAccount).toHaveBeenCalledOnce();
    await act(async () => finish());
  });
});

describe('Insights workspace entry', () => {
  it.each(['account','current folder','all inboxes'])('leaves Insights before navigating to %s',async target=>{
    const onOpenMail=vi.fn();render(<Sidebar onOpenMail={onOpenMail} insightsOpen />);
    const control = target==='account' ? screen.getByRole('button',{name:'Design studio, studio@example.com'})
      : target==='current folder' ? screen.getByTestId('sidebar-folder-list').querySelector('[title="INBOX"]')
      : screen.getByTestId('all-inboxes-btn');
    expect(control).toBeTruthy();await act(async()=>fireEvent.click(control));
    expect(onOpenMail).toHaveBeenCalledOnce();
  });
  it.each([
    ['list','stacked',false],['tagcloud','stacked',false],['list','split',false],['list','switcher',false],['list','stacked',true],
  ])('is independently reachable in %s / %s / collapsed %s', (style,layout,collapsed) => {
    useSettingsStore.setState({sidebarStyle:style,...legacySidebarLayout(layout),sidebarCollapsed:collapsed});
    const open=vi.fn();render(<Sidebar onOpenInsights={open} insightsOpen />);
    const button=screen.getByRole('button',{name:t('insights.title')});
    expect(button.getAttribute('aria-current')).toBe('page');
    fireEvent.click(button);expect(open).toHaveBeenCalledOnce();
    expect(useMailStore.getState().activeMailbox).toBe('INBOX');
  });
  it.each([
    ['list','stacked',false],['tagcloud','stacked',false],['list','split',false],['list','switcher',false],['list','stacked',true],
  ])('sits directly below Scheduled in %s / %s / collapsed %s', (style,layout,collapsed) => {
    useSettingsStore.setState({sidebarStyle:style,...legacySidebarLayout(layout),sidebarCollapsed:collapsed});
    render(<Sidebar onOpenInsights={() => {}} />);
    const scheduled = screen.getByTestId(collapsed ? 'sidebar-scheduled-btn-collapsed' : 'sidebar-scheduled-btn');
    const insights = screen.getByTestId('open-insights');
    const row = el => collapsed ? el.parentElement : el;
    expect(row(scheduled).nextElementSibling).toBe(row(insights));
  });
});
