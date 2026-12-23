// @vitest-environment jsdom
import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { openFolder } from '../../services/workflows/loadSubtree';
import { t } from '../../i18n';
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts';
import '../../services/workflows/bindStoreActions';
import { legacySidebarLayout } from '../../utils/sidebarLayouts';
import { normalizeSidebarHidden } from '../../utils/sidebarCustomize';

vi.mock('../../services/workflows/loadSubtree', () => ({ openFolder: vi.fn() }));
const openInBrowser = vi.fn(() => Promise.resolve(true));
vi.mock('../../services/billingApi', async importOriginal => ({
  ...await importOriginal(),
  openInBrowser: url => openInBrowser(url),
}));
vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  readLocalEmailIndex: async () => [],
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
}));
const accounts = [
  { id: 'studio', name: 'Studio', email: 'studio@example.com', authType: 'password' },
  { id: 'personal', name: 'Personal', email: 'personal@example.com', authType: 'oauth2' },
  { id: 'hidden', name: 'Hidden', email: 'hidden@example.com' },
];
const mailboxes = Array.from({ length: 12 }, (_, i) => ({ name: i ? `Project ${i}` : 'INBOX', path: i ? `Project ${i}` : 'INBOX' }));
const activateAccount = vi.fn();
const setUnifiedInbox = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list', sidebarBackupStatusLocation: 'avatar',
    // The full sidebar (every shortcut, the bottom bar), not a new install's quieter one.
    sidebarDensity: 'comfortable', sidebarFooter: true, sidebarHidden: normalizeSidebarHidden(null),
    displayNames: { studio: 'Design studio' }, hiddenAccounts: { hidden: true },
    accountOrder: [], accountColors: {}, unreadPerAccount: { personal: 3 },
    expandedFolders: {}, foldedAccounts: { studio: false, personal: false, __unified: false }, transferHoverEnabled: false, billingProfile: null,
    lastMailboxPerAccount: { personal: 'Archive' }, accountGroups: {}, collapsedAccountGroups: {},
  });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null,
    mailboxes, emails: [], localEmails: [], connectionStatus: 'connected',
    connectionError: null, connectionErrorType: null, suspectEmptyServerData: null,
    loading: false, loadingMore: false, totalEmails: 0, viewMode: 'all', folderStatus: {},
    activateAccount, setUnifiedInbox,
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); useViewStore.setState({ activeViewId: null }); });
const switcher = () => screen.getByRole('button', { name: new RegExp(t('sidebar.switchAccount')) });
const openChooser = () => { switcher().focus(); fireEvent.click(switcher()); return screen.getByRole('dialog', { name: t('workspace.accounts') }); };

describe('Sidebar layouts', () => {
  it('keeps split section controls outside their independent lists', () => {
    useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'separate' });
    render(<Sidebar />);
    const accountList = screen.getByTestId('sidebar-account-list');
    const folderList = screen.getByTestId('sidebar-folder-list');
    expect(accountList.closest('[data-sidebar-accounts="list"][data-sidebar-folders="separate"]')).toBeTruthy();
    expect(folderList.closest('[data-sidebar-accounts="list"][data-sidebar-folders="separate"]')).toBeTruthy();
    expect(within(accountList).queryByRole('heading')).toBeNull();
    expect(within(folderList).queryByRole('group', { name: t('sidebar.mailSource') })).toBeNull();
    expect(within(folderList).queryByRole('searchbox')).toBeNull();
    expect(within(folderList).getByText('Project 11')).toBeTruthy();
    expect(within(accountList).getByText('personal@example.com')).toBeTruthy();
  });

  it('draws the account switcher above folders in one scroll', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'shared' });
    render(<Sidebar />);
    const nav = screen.getByTestId('sidebar-folder-list').closest('[data-sidebar-accounts]');
    expect(nav.dataset).toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'shared' });
    expect(nav.contains(switcher())).toBe(true);
    expect(screen.queryByTestId('sidebar-account-list')).toBeNull();
    expect(screen.getByRole('region', { name: t('sidebar.folders') })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: t('sidebar.folders') })).toBeNull();
  });

  it('never nests folders under a switcher that has no account list', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'nested' });
    render(<Sidebar />);
    expect(switcher()).toBeTruthy();
    expect(screen.getByRole('region', { name: t('sidebar.folders') })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: t('sidebar.folders') })).toBeNull();
    expect(screen.getByTestId('folder-selector')).toBeTruthy();
  });

  it('offers searchable accounts, preserves last folder, and restores trigger focus', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
    render(<Sidebar />);
    expect(screen.queryByText('personal@example.com')).toBeNull();
    const chooser = openChooser();
    const search = within(chooser).getByRole('searchbox', { name: t('sidebar.findAccount') });
    expect(document.activeElement).toBe(search);
    expect(within(chooser).queryByText('hidden@example.com')).toBeNull();
    fireEvent.change(search, { target: { value: 'personal@' } });
    expect(within(chooser).queryByRole('button', { name: 'Design studio, studio@example.com' })).toBeNull();
    const personal = within(chooser).getByRole('button', { name: 'Personal, personal@example.com' });
    expect(within(personal).getByText('3')).toBeTruthy();
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(personal);
    fireEvent.click(personal);
    expect(openFolder).toHaveBeenCalledWith('personal', 'Archive');
    expect(screen.queryByRole('dialog', { name: t('workspace.accounts') })).toBeNull();
    expect(document.activeElement).toBe(switcher());
  });

  it('keeps All Inboxes and Add account accessible, including when search has no results', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
    const onAddAccount = vi.fn();
    render(<Sidebar onAddAccount={onAddAccount} />);
    let chooser = openChooser();
    fireEvent.click(within(chooser).getByRole('button', { name: t('sidebar.allInboxes') }));
    expect(setUnifiedInbox).toHaveBeenCalledWith(true);
    chooser = openChooser();
    fireEvent.change(within(chooser).getByRole('searchbox'), { target: { value: 'unmatched' } });
    expect(within(chooser).getByText(t('sidebar.noAccountsFound'))).toBeTruthy();
    fireEvent.click(within(chooser).getByRole('button', { name: t('sidebar.addAccount') }));
    expect(onAddAccount).toHaveBeenCalledOnce();
  });

  it('closes the account chooser with Escape and uses arrows between results', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
    render(<Sidebar />);
    const chooser = openChooser();
    fireEvent.keyDown(within(chooser).getByRole('searchbox'), { key: 'ArrowDown' });
    const all = within(chooser).getByRole('button', { name: t('sidebar.allInboxes') });
    expect(document.activeElement).toBe(all);
    fireEvent.keyDown(all, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(within(chooser).getByRole('button', { name: 'Design studio, studio@example.com' }));
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: t('workspace.accounts') })).toBeNull();
    expect(document.activeElement).toBe(switcher());
  });


  it('isolates account chooser keys from real global mail actions', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate', keyboardShortcutsEnabled: true,
      keyboardShortcuts: { deleteEmail: '#', reply: 'r', nextEmail: 'j', previousEmail: 'k' },
    });
    const handlers = { deleteEmail: vi.fn(), reply: vi.fn(), nextEmail: vi.fn(), previousEmail: vi.fn() };
    renderHook(() => useKeyboardShortcuts(handlers));
    render(<Sidebar />);
    const chooser = openChooser();
    const account = within(chooser).getByRole('button', { name: 'Design studio, studio@example.com' });
    account.focus();
    for (const key of ['#', 'r', 'j', 'k']) fireEvent.keyDown(account, { key });
    for (const handler of Object.values(handlers)) expect(handler).not.toHaveBeenCalled();
    fireEvent.keyDown(account, { key: 'Escape' });
    fireEvent.keyDown(document.body, { key: '#' });
    expect(handlers.deleteEmail).toHaveBeenCalledOnce();
  });

  it.each([1, 2])('shows empty account search only without a unified result (%s visible accounts)', count => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
    useMailStore.setState({ accounts: accounts.slice(0, count) });
    render(<Sidebar />);
    const chooser = openChooser();
    fireEvent.change(within(chooser).getByRole('searchbox'), { target: { value: t('sidebar.allInboxes') } });
    expect(within(chooser).queryByRole('button', { name: t('sidebar.allInboxes') }) !== null).toBe(count > 1);
    expect(within(chooser).queryByText(t('sidebar.noAccountsFound')) !== null).toBe(count < 2);
  });

  // The failing account's notice is under the open account: with All Inboxes open nothing said a word.
  it('marks an account that could not be reached while All Inboxes is open', () => {
    useMailStore.setState({ unifiedInbox: true, failingAccounts: { personal: true } });
    const page = render(<Sidebar />);
    const problem = row => within(row).queryByLabelText(t('sidebar.connectionProblem'));
    const list = screen.getByTestId('sidebar-account-list');
    expect(problem(within(list).getByRole('button', { name: /^Personal/ }))).toBeTruthy();
    expect(problem(within(list).getByRole('button', { name: /^Design studio/ }))).toBeNull();
    page.unmount();
    useSettingsStore.setState({ sidebarCollapsed: true });
    const rail = render(<Sidebar />);
    expect(rail.container.querySelectorAll(`[title="${t('sidebar.connectionProblem')}"]`)).toHaveLength(1);
    rail.unmount();
    // The closed switcher says it for all of them.
    useSettingsStore.setState({ sidebarCollapsed: false, sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
    render(<Sidebar />);
    expect(problem(switcher())).toBeTruthy();
    act(() => useMailStore.setState({ failingAccounts: {} }));
    expect(problem(switcher())).toBeNull();
  });

  it('shows active connection repair outside the closed chooser, without duplicating it inside', () => {
    vi.useFakeTimers();
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
    useMailStore.setState({ connectionStatus: 'error', connectionErrorType: 'passwordMissing' });
    const onOpenAccounts = vi.fn();
    render(<Sidebar onOpenAccounts={onOpenAccounts} />);
    act(() => vi.advanceTimersByTime(3000));
    const repair = screen.getByRole('button', { name: t('sidebar.enterPassword') });
    fireEvent.click(repair);
    expect(onOpenAccounts).toHaveBeenCalledWith('studio', 'connection');
    const chooser = openChooser();
    expect(within(chooser).queryByRole('button', { name: t('sidebar.enterPassword') })).toBeNull();
    expect(screen.getAllByRole('button', { name: t('sidebar.enterPassword') })).toHaveLength(1);
  });

  it.each(['stacked', 'split', 'switcher', 'nested'])('clears folder search when the account changes in %s', layout => {
    useSettingsStore.setState({ ...legacySidebarLayout(layout) });
    render(<Sidebar />);
    const search = screen.getByRole('searchbox', { name: t('sidebar.findFolder') });
    fireEvent.change(search, { target: { value: 'Project 11' } });
    act(() => useMailStore.setState({ activeAccountId: 'personal', mailboxes: [{ name: 'INBOX', path: 'INBOX' }] }));
    expect(screen.getByRole('searchbox', { name: t('sidebar.findFolder') }).value).toBe('');
    expect(screen.getByTestId('folder-row').dataset.path).toBe('INBOX');
  });


  describe('folders under the account', () => {
    const selector = () => screen.getByTestId('folder-selector');
    const before = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const row = name => screen.getByRole('button', { name: new RegExp(`^${name}`) }).closest('.sidebar-account-row');

    it('saves the layout through the store', () => {
      useSettingsStore.getState().setSidebarFolders('nested');
      expect(useSettingsStore.getState().sidebarFolders).toBe('nested');
    });

    it('opens the folder selector right below the selected account, with no Folders section', () => {
      useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'nested' });
      render(<Sidebar />);
      const list = screen.getByTestId('sidebar-account-list');
      expect(list.contains(selector())).toBe(true);
      expect(screen.getAllByTestId('folder-selector')).toHaveLength(1);
      expect(screen.queryByRole('region', { name: t('sidebar.folders') })).toBeNull();
      expect(before(row('Design studio'), selector())).toBe(true);
      expect(before(selector(), row('Personal'))).toBe(true);
      expect(within(selector()).getByRole('searchbox', { name: t('sidebar.findFolder') })).toBeTruthy();
      expect(within(selector()).getByText('Project 11')).toBeTruthy();
    });

    it('puts New folder on the selected account row', () => {
      useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'nested' });
      render(<Sidebar />);
      const button = screen.getByTestId('new-folder-btn');
      expect(row('Design studio').contains(button)).toBe(true);
      expect(row('Personal').querySelector('[data-testid="new-folder-btn"]')).toBeNull();
    });

    it('moves under the next account picked', () => {
      useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'nested' });
      render(<Sidebar />);
      act(() => useMailStore.setState({ activeAccountId: 'personal', mailboxes: [{ name: 'INBOX', path: 'INBOX' }] }));
      expect(before(row('Personal'), selector())).toBe(true);
      expect(before(row('Design studio'), selector())).toBe(true);
      expect(row('Personal').querySelector('[data-testid="new-folder-btn"]')).toBeTruthy();
      expect(within(selector()).getByTestId('folder-row').dataset.path).toBe('INBOX');
    });

    it('keeps a picked account under the pointer while the folders above it close', () => {
      useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'nested' });
      const { container } = render(<Sidebar />);
      const scroller = container.querySelector('.sidebar-navigation-scroll');
      Object.defineProperty(scroller, 'scrollTop', { value: 1000, writable: true, configurable: true });
      const wrapper = row('Personal').parentElement;
      let top = 600;
      wrapper.getBoundingClientRect = () => ({ top, bottom: top + 40, left: 0, right: 256, height: 40, width: 256 });
      fireEvent.click(screen.getByRole('button', { name: 'Personal, personal@example.com' }));
      // Studio's folder list above Personal closes: Personal would jump 480px up.
      top = 120;
      act(() => useMailStore.setState({ activeAccountId: 'personal', mailboxes: [{ name: 'INBOX', path: 'INBOX' }] }));
      expect(scroller.scrollTop).toBe(520);
    });

    it('opens the All Inboxes folders below the All Inboxes row', () => {
      useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'nested' });
      useMailStore.setState({ unifiedInbox: true, unifiedFolder: 'INBOX' });
      render(<Sidebar />);
      expect(before(screen.getByTestId('all-inboxes-btn'), selector())).toBe(true);
      expect(before(selector(), row('Design studio'))).toBe(true);
      expect(within(selector()).getByText(t('sidebar.inbox'))).toBeTruthy();
      expect(screen.queryByTestId('new-folder-btn')).toBeNull();
    });

    it("opens a group inbox's folders below that group's header", () => {
      useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'nested', accountGroups: { studio: 'Work', personal: 'Work' } });
      useMailStore.setState({ unifiedInbox: true, unifiedGroup: 'Work', unifiedFolder: 'INBOX' });
      render(<Sidebar />);
      const group = screen.getByRole('group', { name: 'Work' });
      expect(group.contains(selector())).toBe(true);
      expect(before(selector(), row('Design studio'))).toBe(true);
      expect(before(screen.getByTestId('all-inboxes-btn'), selector())).toBe(true);
      expect(screen.getAllByTestId('folder-selector')).toHaveLength(1);
    });

    it("keeps the selector and New folder under the header when the active account's group is collapsed", () => {
      useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'nested', accountGroups: { studio: 'Work' }, collapsedAccountGroups: { Work: true } });
      render(<Sidebar />);
      const group = screen.getByRole('group', { name: 'Work' });
      expect(group.contains(selector())).toBe(true);
      expect(screen.queryByRole('button', { name: /^Design studio/ })).toBeNull();
      expect(within(selector()).getByTestId('new-folder-btn')).toBeTruthy();
      expect(screen.getAllByTestId('new-folder-btn')).toHaveLength(1);
    });

    it.each([
      ['an account', {}, {}],
      ['All Inboxes', {}, { unifiedInbox: true, unifiedFolder: 'INBOX' }],
      ['a group inbox', { accountGroups: { studio: 'Work', personal: 'Work' } }, { unifiedInbox: true, unifiedGroup: 'Work', unifiedFolder: 'INBOX' }],
    ])('closes the folders while a view is open and reopens them in the same source for %s', (_name, settings, mail) => {
      useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'nested', ...settings });
      useMailStore.setState({ viewMode: 'server', ...mail });
      useViewStore.setState({ activeViewId: 'view-1' });
      render(<Sidebar />);
      expect(screen.queryByTestId('folder-selector')).toBeNull();
      expect(screen.queryByTestId('new-folder-btn')).toBeNull();
      act(() => useViewStore.setState({ activeViewId: null }));
      expect(selector()).toBeTruthy();
      expect(useMailStore.getState().viewMode).toBe('server');
    });

    it('keeps the stacked Folders section for the other layouts', () => {
      render(<Sidebar />);
      expect(screen.getByRole('region', { name: t('sidebar.folders') })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: t('sidebar.folders') })).toBeNull();
      expect(screen.getByTestId('sidebar-account-list').contains(selector())).toBe(false);
    });
  });

  it('finds and opens an exact folder and preserves the query while refreshing a small result list', () => {
    useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'separate' });
    render(<Sidebar />);
    const search = screen.getByRole('searchbox', { name: t('sidebar.findFolder') });
    fireEvent.change(search, { target: { value: 'Project 11' } });
    const result = screen.getByRole('button', { name: 'Project 11' });
    fireEvent.click(result);
    expect(openFolder).toHaveBeenCalledWith('studio', 'Project 11');
    act(() => useMailStore.setState({ mailboxes: [{ name: 'Project 11', path: 'Project 11' }] }));
    expect(screen.getByRole('searchbox', { name: t('sidebar.findFolder') }).value).toBe('Project 11');
    act(() => useMailStore.setState({ unifiedInbox: true }));
    expect(screen.getByRole('searchbox', { name: t('sidebar.findFolder') }).value).toBe('');
    act(() => useMailStore.setState({ unifiedInbox: false, mailboxes }));
    expect(screen.getByRole('searchbox', { name: t('sidebar.findFolder') }).value).toBe('');
  });

  it('offers folder search for an account with few folders', () => {
    useMailStore.setState({ mailboxes: [{ name: 'INBOX', path: 'INBOX' }, { name: 'Sent', path: 'Sent', specialUse: '\\Sent' }] });
    render(<Sidebar />);
    fireEvent.change(screen.getByRole('searchbox', { name: t('sidebar.findFolder') }), { target: { value: 'sen' } });
    expect(screen.getByRole('button', { name: 'Sent' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'INBOX' })).toBeNull();
  });

  it('searches and colours the All Inboxes folders', () => {
    useMailStore.setState({ unifiedInbox: true, unifiedFolder: 'INBOX' });
    render(<Sidebar />);
    const list = screen.getByTestId('sidebar-folder-list');
    const inbox = within(list).getByText(t('sidebar.inbox')).closest('[role="button"]');
    expect(inbox.querySelector('svg').style.color).not.toBe('');
    const trash = within(list).getByText(t('settings.storage.trash')).closest('[role="button"]');
    expect(trash.querySelector('svg').style.color).not.toBe(inbox.querySelector('svg').style.color);
    fireEvent.change(screen.getByRole('searchbox', { name: t('sidebar.findFolder') }), { target: { value: t('settings.storage.trash') } });
    expect(within(list).getByText(t('settings.storage.trash'))).toBeTruthy();
    expect(within(list).queryByText(t('sidebar.inbox'))).toBeNull();
    fireEvent.change(screen.getByRole('searchbox', { name: t('sidebar.findFolder') }), { target: { value: 'zzz' } });
    expect(within(list).getByRole('status').textContent).toBe(t('sidebar.noFoldersFound'));
  });

  it('keeps backup actions separate in the chooser and closes before opening backup settings', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate',
      billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active' },
      backupSchedules: { studio: { enabled: true, interval: 'daily' } },
      backupState: { studio: { lastStatus: 'success', lastBackupTime: Date.now() } },
    });
    const onOpenBackup = vi.fn();
    render(<Sidebar onOpenBackup={onOpenBackup} />);
    const chooser = openChooser();
    const backup = within(chooser).getByRole('button', { name: t('sidebar.backupUpDate') });
    const account = within(chooser).getByRole('button', { name: 'Design studio, studio@example.com' });
    expect(account.contains(backup)).toBe(false);
    fireEvent.click(backup);
    expect(onOpenBackup).toHaveBeenCalledWith('studio');
    expect(openFolder).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: t('workspace.accounts') })).toBeNull();
  });

  it('keeps collapsed mode unchanged and preserves direct Inbox activation in the lists', () => {
    useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'separate' });
    render(<Sidebar />);
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Personal, personal@example.com' }));
    expect(activateAccount).toHaveBeenCalledWith('personal', 'INBOX');
    act(() => useSettingsStore.setState({ sidebarCollapsed: true, sidebarAccounts: 'switcher', sidebarFolders: 'separate' }));
    expect(screen.queryByRole('button', { name: new RegExp(t('sidebar.switchAccount')) })).toBeNull();
    expect(screen.getByRole('button', { name: 'Personal, personal@example.com' })).toBeTruthy();
  });

  it.each(['stacked', 'split', 'switcher', 'collapsed'])('hides backup status in %s without disabling backups, then restores the account action', layout => {
    useSettingsStore.setState({
      ...legacySidebarLayout(layout === 'collapsed' ? 'stacked' : layout), sidebarCollapsed: layout === 'collapsed',
      sidebarBackupStatusLocation: 'hidden', backupGlobalEnabled: true,
      billingProfile: { hasSubscription: true, premiumAccess: true, status: 'active' },
      backupState: { studio: { lastStatus: 'degraded', lastBackupTime: Date.now() } },
    });
    const onOpenBackup = vi.fn();
    render(<Sidebar onOpenBackup={onOpenBackup} />);
    if (layout === 'switcher') openChooser();
    expect(screen.queryByRole('button', { name: t('sidebar.backupIncompleteClickView') })).toBeNull();
    act(() => useSettingsStore.getState().setSidebarBackupStatusLocation('avatar'));
    const scope = layout === 'switcher' ? within(screen.getByRole('dialog', { name: t('workspace.accounts') })) : screen;
    const backup = scope.getByRole('button', { name: t('sidebar.backupIncompleteClickView') });
    expect(backup.closest('button')?.parentElement.closest('button')).toBeNull();
    fireEvent.click(backup);
    expect(onOpenBackup).toHaveBeenCalledWith('studio');
    expect(openFolder).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().backupGlobalEnabled).toBe(true);
  });

  it.each([false, true])('links Discord and X from the footer (collapsed: %s)', collapsed => {
    useSettingsStore.setState({ sidebarCollapsed: collapsed });
    render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: t('bugReport.joinDiscord') }));
    expect(openInBrowser).toHaveBeenCalledWith('https://discord.gg/3GB62ethD8');
    fireEvent.click(screen.getByRole('button', { name: t('bugReport.followX') }));
    expect(openInBrowser).toHaveBeenCalledWith('https://x.com/GraphicMeat');
  });
});
