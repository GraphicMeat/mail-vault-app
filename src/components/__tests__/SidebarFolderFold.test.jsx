// @vitest-environment jsdom
import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { FolderTabs } from '../FolderTabs';
import { useFolderOpsStore } from '../../stores/folderOpsStore';
import { refreshFolderActivity } from '../../services/workflows/folderActivity';
import { _resetAccountMailboxes } from '../../services/workflows/accountMailboxes';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { openFolder } from '../../services/workflows/loadSubtree';
import { openNotificationTarget } from '../../utils/notificationOpen';
import { t } from '../../i18n';
import '../../services/workflows/bindStoreActions';

vi.mock('../../services/workflows/loadSubtree', () => ({ openFolder: vi.fn() }));
// The daemon answer for Smart mode is fed through the store in these tests.
vi.mock('../../services/workflows/folderActivity', () => ({ refreshFolderActivity: vi.fn(() => Promise.resolve()) }));
// The saved folder lists of accounts that are not on screen (what the account tree reads for them).
const saved = vi.hoisted(() => ({ lists: {}, gate: null }));
vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  readLocalEmailIndex: async () => [],
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  getCachedMailboxes: async id => { if (saved.gate) await saved.gate; return saved.lists[id] ?? null; },
}));

const accounts = [
  { id: 'studio', name: 'Studio', email: 'studio@example.com', authType: 'password' },
  { id: 'personal', name: 'Personal', email: 'personal@example.com', authType: 'oauth2' },
];
const names = ['INBOX', 'Clients', 'Sent', 'Drafts', 'Invoices'];
const mailboxes = names.map(path => ({ name: path, path, delimiter: '/' }));
const DAY = 24 * 3600 * 1000;

const list = () => screen.getByTestId('sidebar-folder-list');
const rowOf = path => list().querySelector(`[data-testid="folder-row"][data-path="${path}"]`);
const hide = name => t('sidebar.hideFoldersOf', { name });
const show = name => t('sidebar.showFoldersOf', { name });

beforeEach(() => {
  vi.clearAllMocks();
  saved.lists = {};
  saved.gate = null;
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list', sidebarBackupStatusLocation: 'avatar',
    displayNames: { studio: 'Design studio' }, hiddenAccounts: {}, accountOrder: [], accountColors: {}, unreadPerAccount: { personal: 3 },
    expandedFolders: {}, transferHoverEnabled: false, billingProfile: null, lastMailboxPerAccount: {}, accountGroups: {},
    collapsedAccountGroups: {}, foldedAccounts: {}, pinnedFolders: {},
  });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null, unifiedFolder: 'INBOX',
    mailboxes, localFolders: {}, emails: [], localEmails: [], connectionStatus: 'connected', connectionError: null,
    connectionErrorType: null, suspectEmptyServerData: null, loading: false, loadingMore: false, totalEmails: 0,
    viewMode: 'all', folderStatus: { studio: { Clients: { unseen: 2 } } }, folderActivity: {}, accountMailboxes: {},
    activateAccount: vi.fn(), setUnifiedInbox: vi.fn(() => Promise.resolve()), switchUnifiedFolder: vi.fn(),
  });
  useFolderOpsStore.setState({ menu: null, nameDialog: null, moveDialog: null, confirmDelete: null });
  _resetAccountMailboxes();
});
afterEach(() => { cleanup(); useViewStore.setState({ activeViewId: null }); });

// Every block starts folded outside the tree (Folder list folds like the account tree, below); these start open.
const OPEN = { studio: false, personal: false, __unified: false };

describe('Sidebar folding', () => {
  beforeEach(() => useSettingsStore.setState({ foldedAccounts: OPEN }));

  it('chevron folds and unfolds folders', () => {
    render(<Sidebar />);
    const chevron = screen.getByRole('button', { name: hide('Design studio') });
    expect(chevron.getAttribute('aria-expanded')).toBe('true');
    expect(rowOf('Clients')).toBeTruthy();
    fireEvent.click(chevron);
    const folded = screen.getByRole('button', { name: show('Design studio') });
    expect(folded.getAttribute('aria-expanded')).toBe('false');
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ ...OPEN, studio: true });
    expect(rowOf('Clients')).toBeNull();
    expect(rowOf('Invoices')).toBeNull();
    fireEvent.click(folded);
    expect(screen.getByRole('button', { name: hide('Design studio') }).getAttribute('aria-expanded')).toBe('true');
    expect(rowOf('Clients')).toBeTruthy();
    expect(useSettingsStore.getState().foldedAccounts).toEqual(OPEN);
  });

  it('pin from context menu shows pin glyph', () => {
    render(<Sidebar />);
    expect(within(rowOf('Clients')).queryByTestId('folder-pin')).toBeNull();
    fireEvent.contextMenu(rowOf('Clients'), { clientX: 20, clientY: 30 });
    fireEvent.click(within(screen.getByTestId('folder-context-menu')).getByRole('menuitem', { name: t('sidebar.pinFolder') }));
    expect(useSettingsStore.getState().pinnedFolders).toEqual({ studio: ['Clients'] });
    expect(within(rowOf('Clients')).getByTestId('folder-pin')).toBeTruthy();
    fireEvent.contextMenu(rowOf('Clients'), { clientX: 20, clientY: 30 });
    fireEvent.click(within(screen.getByTestId('folder-context-menu')).getByRole('menuitem', { name: t('sidebar.unpinFolder') }));
    expect(useSettingsStore.getState().pinnedFolders).toEqual({});
  });

  it('fold all from nav menu', () => {
    render(<Sidebar />);
    const nav = screen.getByTestId('sidebar-account-list').closest('.sidebar-navigation-scroll');
    fireEvent.contextMenu(nav);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: t('sidebar.foldAll') }));
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ studio: true, personal: true, __unified: true });
    expect(rowOf('Clients')).toBeNull();
    fireEvent.contextMenu(nav);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: t('sidebar.unfoldAll') }));
    expect(useSettingsStore.getState().foldedAccounts).toEqual(OPEN);
    expect(rowOf('Clients')).toBeTruthy();
  });

  it('nested and separate layouts also fold', () => {
    for (const sidebarFolders of ['nested', 'separate']) {
      useSettingsStore.setState({ sidebarFolders, foldedAccounts: OPEN });
      const view = render(<Sidebar />);
      expect(view.container.querySelector('[data-path="Clients"][data-testid="folder-row"]'), sidebarFolders).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: hide('Design studio') }));
      expect(view.container.querySelector('[data-path="Clients"][data-testid="folder-row"]'), sidebarFolders).toBeNull();
      view.unmount();
    }
  });

  it('All Inboxes folds the unified folder list', () => {
    useMailStore.setState({ unifiedInbox: true, unifiedFolder: 'INBOX' });
    render(<Sidebar />);
    expect(screen.getByText(t('list.sent'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: hide(t('sidebar.allInboxes')) }));
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ ...OPEN, __unified: true });
    expect(within(list()).queryByText(t('list.sent'))).toBeNull();
    expect(within(list()).queryByText(t('sidebar.inbox'))).toBeNull();
  });

  it('unfolds the account when a notification opens one of its folders', async () => {
    useSettingsStore.setState({ foldedAccounts: { studio: true, personal: true } });
    await openNotificationTarget({ accountId: 'studio', mailbox: 'Invoices' }, useMailStore.getState);
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ studio: false, personal: true });
  });

  it('folding and unfolding makes no daemon or store round trip', () => {
    render(<Sidebar />);
    const before = openFolder.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: hide('Design studio') }));
    expect(openFolder.mock.calls.length).toBe(before);
  });
});

describe('Sidebar pinned and smart modes', () => {
  beforeEach(() => useSettingsStore.setState({ foldedAccounts: OPEN }));

  it('pinned mode shows more row and expands', () => {
    useSettingsStore.setState({ sidebarFolders: 'pinned', pinnedFolders: { studio: ['Clients'] } });
    render(<Sidebar />);
    expect(rowOf('INBOX')).toBeTruthy();
    expect(rowOf('Clients')).toBeTruthy();
    expect(rowOf('Sent')).toBeNull();
    const more = screen.getByRole('button', { name: t('sidebar.moreFolders', { count: 3 }) });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(more);
    expect(rowOf('Sent')).toBeTruthy();
    expect(rowOf('Invoices')).toBeTruthy();
    expect(screen.getByRole('button', { name: t('sidebar.fewerFolders') }).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.fewerFolders') }));
    expect(rowOf('Sent')).toBeNull();
  });

  it('pinned mode keeps the open folder visible and out of the hidden count', () => {
    useSettingsStore.setState({ sidebarFolders: 'pinned', pinnedFolders: { studio: ['Clients'] } });
    useMailStore.setState({ activeMailbox: 'Drafts' });
    render(<Sidebar />);
    expect(rowOf('Drafts').getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('button', { name: t('sidebar.moreFolders', { count: 2 }) })).toBeTruthy();
  });

  it('pinned mode still finds a hidden folder in folder search', () => {
    useSettingsStore.setState({ sidebarFolders: 'pinned', pinnedFolders: {} });
    render(<Sidebar />);
    expect(rowOf('Invoices')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox', { name: t('sidebar.findFolder') }), { target: { value: 'invoi' } });
    expect(list().querySelector('[data-path="Invoices"]')).toBeTruthy();
  });

  it('smart mode hides quiet folder', () => {
    useSettingsStore.setState({ sidebarFolders: 'smart' });
    useMailStore.setState({
      folderActivity: { studio: { Clients: Date.now() - DAY, Sent: Date.now() - 30 * DAY, Drafts: Date.now() - 30 * DAY, Invoices: Date.now() - 2 * DAY } },
    });
    render(<Sidebar />);
    expect(rowOf('Clients')).toBeTruthy();
    expect(rowOf('Invoices')).toBeTruthy();
    expect(rowOf('Sent')).toBeNull();
    expect(rowOf('Drafts')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.quietFolders', { count: 2 }) }));
    expect(rowOf('Sent')).toBeTruthy();
  });

  it('smart mode hides nothing while the daemon has not answered', () => {
    useSettingsStore.setState({ sidebarFolders: 'smart' });
    render(<Sidebar />);
    for (const path of names) expect(rowOf(path), path).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Quiet folders/ })).toBeNull();
  });

  it('smart mode asks for folder activity once, not again when the same list is stored anew', async () => {
    useSettingsStore.setState({ sidebarFolders: 'smart' });
    render(<Sidebar />);
    await waitFor(() => expect(refreshFolderActivity).toHaveBeenCalledTimes(1));
    useMailStore.setState({ mailboxes: names.map(path => ({ name: path, path, delimiter: '/' })) });
    useMailStore.setState({ mailboxes: names.map(path => ({ name: path, path, delimiter: '/' })) });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(refreshFolderActivity).toHaveBeenCalledTimes(1);
  });

  it('tabs mode: a chip offers the full folder menu, rename included', () => {
    useSettingsStore.setState({ sidebarFolders: 'tabs', pinnedFolders: { studio: ['Clients'] } });
    render(<><Sidebar /><FolderTabs /></>);
    const nav = screen.getByRole('navigation', { name: t('sidebar.folderTabs') });
    const chip = within(nav).getAllByRole('button').find(button => button.textContent.startsWith('Clients'));
    fireEvent.contextMenu(chip, { clientX: 5, clientY: 5 });
    const menu = screen.getByTestId('folder-context-menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: t('sidebar.renameFolder') }));
    expect(screen.getByRole('dialog', { name: t('sidebar.folderRenameTitle') })).toBeTruthy();
  });

  it('keeps the placement of shared for pinned and smart, and draws no folder block for tabs', () => {
    useSettingsStore.setState({ sidebarFolders: 'pinned' });
    const first = render(<Sidebar />);
    expect(screen.getByRole('region', { name: t('sidebar.folders') })).toBeTruthy();
    expect(first.container.querySelector('[data-sidebar-folders="pinned"]')).toBeTruthy();
    first.unmount();
    useSettingsStore.setState({ sidebarFolders: 'tabs' });
    const second = render(<Sidebar />);
    expect(second.container.querySelector('[data-sidebar-folders="tabs"]')).toBeTruthy();
    expect(screen.queryByTestId('folder-selector')).toBeNull();
  });
});

describe('Sidebar account tree', () => {
  const box = path => ({ name: path.split('/').pop(), path, delimiter: '/' });
  const block = id => document.querySelector(`[data-testid="account-tree-folders"][data-account="${id}"]`);
  const rowIn = (id, path) => block(id)?.querySelector(`[data-testid="folder-row"][data-path="${path}"]`);
  beforeEach(() => {
    saved.lists = { personal: ['INBOX', 'Receipts', 'Travel', 'Travel/Paris'].map(box) };
    // The tree folds an untouched account (SidebarFolderModes.test.jsx); these tests start unfolded.
    useSettingsStore.setState({ sidebarFolders: 'tree', foldedAccounts: { studio: false, personal: false } });
  });

  it('tree mode chevron on right expands account folders', async () => {
    useSettingsStore.setState({ foldedAccounts: { personal: true } });
    render(<Sidebar />);
    expect(block('personal')).toBeNull();
    const chevron = screen.getByRole('button', { name: show('Personal') });
    expect(chevron.getAttribute('aria-expanded')).toBe('false');
    expect(chevron.dataset.side).toBe('right');
    expect(chevron.parentElement.lastElementChild).toBe(chevron);
    fireEvent.click(chevron);
    expect(screen.getByRole('button', { name: hide('Personal') }).getAttribute('aria-expanded')).toBe('true');
    await waitFor(() => expect(rowIn('personal', 'Receipts')).toBeTruthy());
  });

  it('two accounts open at once', async () => {
    render(<Sidebar />);
    await waitFor(() => expect(rowIn('personal', 'Receipts')).toBeTruthy());
    expect(rowIn('studio', 'Clients')).toBeTruthy();
    expect(screen.queryByTestId('sidebar-folder-list')).toBeNull();
    expect(screen.queryByTestId('folder-selector')).toBeNull();
  });

  it('shows Loading folders until the list arrives', async () => {
    let release;
    saved.gate = new Promise(resolve => { release = resolve; });
    render(<Sidebar />);
    expect(within(block('personal')).getByText(t('sidebar.loadingFolders'))).toBeTruthy();
    release();
    await waitFor(() => expect(rowIn('personal', 'Receipts')).toBeTruthy());
    expect(within(block('personal')).queryByText(t('sidebar.loadingFolders'))).toBeNull();
  });

  it('clicking other account folder switches account and folder', async () => {
    render(<Sidebar />);
    await waitFor(() => expect(rowIn('personal', 'Receipts')).toBeTruthy());
    expect(rowIn('studio', 'INBOX').getAttribute('aria-current')).toBe('true');
    expect(rowIn('personal', 'INBOX').getAttribute('aria-current')).toBeNull();
    fireEvent.click(rowIn('personal', 'Receipts'));
    expect(openFolder).toHaveBeenCalledWith('personal', 'Receipts');
  });

  it('highlights the open folder only under its own account', async () => {
    useMailStore.setState({ activeAccountId: 'personal', activeMailbox: 'Receipts', mailboxes: saved.lists.personal });
    saved.lists = { studio: mailboxes };
    render(<Sidebar />);
    await waitFor(() => expect(rowIn('studio', 'Clients')).toBeTruthy());
    expect(rowIn('personal', 'Receipts').getAttribute('aria-current')).toBe('true');
    expect(block('studio').querySelector('[aria-current="true"]')).toBeNull();
  });

  it('tree folded state persists via foldedAccounts', async () => {
    render(<Sidebar />);
    await waitFor(() => expect(rowIn('personal', 'Receipts')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: hide('Personal') }));
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ studio: false, personal: true });
    expect(block('personal')).toBeNull();
    expect(rowIn('studio', 'Clients')).toBeTruthy();
  });

  it('opens a subfolder of another account in that account, not the one on screen', async () => {
    render(<Sidebar />);
    await waitFor(() => expect(rowIn('personal', 'Travel')).toBeTruthy());
    expect(rowIn('personal', 'Travel/Paris')).toBeNull();
    fireEvent.click(rowIn('personal', 'Travel').querySelector('[data-testid="folder-toggle"]'));
    expect(useSettingsStore.getState().expandedFolders).toEqual({ personal: ['Travel'] });
    expect(rowIn('personal', 'Travel/Paris')).toBeTruthy();
  });

  it('a folder menu of another account offers pin and colour, not the operations of the account on screen', async () => {
    render(<Sidebar />);
    await waitFor(() => expect(rowIn('personal', 'Receipts')).toBeTruthy());
    fireEvent.contextMenu(rowIn('personal', 'Receipts'), { clientX: 10, clientY: 10 });
    const menu = screen.getByTestId('folder-context-menu');
    expect(within(menu).queryByRole('menuitem', { name: t('sidebar.renameFolder') })).toBeNull();
    expect(within(menu).queryByRole('menuitem', { name: t('sidebar.deleteFolder') })).toBeNull();
    fireEvent.click(within(menu).getByRole('menuitem', { name: t('sidebar.pinFolder') }));
    expect(useSettingsStore.getState().pinnedFolders).toEqual({ personal: ['Receipts'] });
    expect(within(rowIn('personal', 'Receipts')).getByTestId('folder-pin')).toBeTruthy();
  });

  it('All Inboxes expands to the unified folders with the same right chevron', () => {
    useMailStore.setState({ unifiedInbox: true, unifiedFolder: 'INBOX' });
    render(<Sidebar />);
    const unified = () => document.querySelector('[data-testid="account-tree-folders"][data-account="__unified"]');
    expect(within(unified()).getByText(t('list.sent'))).toBeTruthy();
    const chevron = screen.getByRole('button', { name: hide(t('sidebar.allInboxes')) });
    expect(chevron.dataset.side).toBe('right');
    fireEvent.click(chevron);
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ studio: false, personal: false, __unified: true });
    expect(unified()).toBeNull();
  });

  it('draws the tree inside account groups too', async () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' } });
    render(<Sidebar />);
    const group = screen.getByRole('group', { name: 'Work' });
    await waitFor(() => expect(within(group).getByText('Receipts')).toBeTruthy());
    expect(within(group).getByText('Clients')).toBeTruthy();
  });

  const unifiedBlock = () => block('__unified');
  const unifiedRow = name => within(unifiedBlock()).getByText(name).closest('[role="button"]');

  it('All Inboxes list highlights nothing while an account is on screen, and a click opens All Inboxes first', async () => {
    const order = [];
    useMailStore.setState({
      setUnifiedInbox: vi.fn(async () => { order.push('unified'); }),
      switchUnifiedFolder: vi.fn(async folder => { order.push(folder); }),
    });
    render(<Sidebar />);
    expect(unifiedBlock().querySelector('[aria-current="true"]')).toBeNull();
    fireEvent.click(unifiedRow(t('list.sent')));
    await waitFor(() => expect(order).toEqual(['unified', t('list.sent')]));
    expect(useMailStore.getState().setUnifiedInbox).toHaveBeenCalledWith(true);
  });

  it('All Inboxes list: Inbox while an account is on screen opens All Inboxes only', async () => {
    render(<Sidebar />);
    fireEvent.click(unifiedRow(t('sidebar.inbox')));
    await waitFor(() => expect(useMailStore.getState().setUnifiedInbox).toHaveBeenCalledWith(true));
    expect(useMailStore.getState().switchUnifiedFolder).not.toHaveBeenCalled();
  });

  it('All Inboxes list highlights nothing while a group inbox is open', () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' } });
    useMailStore.setState({ unifiedInbox: true, unifiedGroup: 'Work', unifiedFolder: 'INBOX' });
    render(<Sidebar />);
    expect(unifiedBlock().querySelector('[aria-current="true"]')).toBeNull();
  });

  it('All Inboxes list switches folders directly while All Inboxes is open', async () => {
    useMailStore.setState({ unifiedInbox: true, unifiedFolder: 'INBOX' });
    render(<Sidebar />);
    expect(unifiedRow(t('sidebar.inbox')).getAttribute('aria-current')).toBe('true');
    fireEvent.click(unifiedRow(t('list.sent')));
    await waitFor(() => expect(useMailStore.getState().switchUnifiedFolder).toHaveBeenCalledWith(t('list.sent')));
    expect(useMailStore.getState().setUnifiedInbox).not.toHaveBeenCalled();
  });

  it('an account with no saved folder list says so, and the button opens its Inbox', async () => {
    saved.lists = {};
    render(<Sidebar />);
    const button = await waitFor(() => within(block('personal')).getByRole('button', { name: t('sidebar.noFoldersYet') }));
    expect(within(block('personal')).queryByText(t('sidebar.loadingFolders'))).toBeNull();
    expect(useMailStore.getState().accountMailboxes).toHaveProperty('personal', null);
    fireEvent.click(button);
    expect(openFolder).toHaveBeenCalledWith('personal', 'INBOX');
  });

  it('a folded account on screen draws no folders, not its pinned or open one', () => {
    useSettingsStore.setState({ foldedAccounts: { studio: true }, pinnedFolders: { studio: ['Clients'] } });
    useMailStore.setState({ activeMailbox: 'Invoices' });
    render(<Sidebar />);
    for (const path of ['Clients', 'Invoices', 'Sent', 'INBOX']) expect(rowIn('studio', path)).toBeFalsy();
  });

  it('a folded account that is not on screen draws no folders, not its pinned one', async () => {
    useSettingsStore.setState({ foldedAccounts: { personal: true }, pinnedFolders: { personal: ['Receipts'] } });
    render(<Sidebar />);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(rowIn('personal', 'Receipts')).toBeFalsy();
  });

  it('a collapsed group draws no folders of its accounts', async () => {
    useSettingsStore.setState({
      accountGroups: { studio: 'Work', personal: 'Work' }, collapsedAccountGroups: { Work: true },
      pinnedFolders: { studio: ['Clients'], personal: ['Receipts'] },
    });
    useMailStore.setState({ activeMailbox: 'Invoices' });
    render(<Sidebar />);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.getByRole('group', { name: 'Work' }).querySelector('[data-testid="folder-row"]')).toBeNull();
  });
});

describe('Folder list folds like the account tree', () => {
  const findRow = () => screen.getByTestId('folder-selector').querySelector('.sidebar-find-row');

  it('has no Folders heading; New folder sits on the fold row', () => {
    useSettingsStore.setState({ foldedAccounts: { studio: false } });
    render(<Sidebar />);
    expect(screen.getByTestId('folder-selector').querySelector('h2')).toBeNull();
    expect(within(findRow()).getByTestId('new-folder-btn')).toBeTruthy();
  });

  it('an untouched account starts folded and draws no folder, not even its Inbox', () => {
    render(<Sidebar />);
    expect(screen.getByRole('button', { name: show('Design studio') }).getAttribute('aria-expanded')).toBe('false');
    expect(rowOf('INBOX')).toBeNull();
    expect(rowOf('Clients')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: show('Design studio') }));
    expect(rowOf('INBOX')).toBeTruthy();
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ studio: false });
  });

  it('a folded account draws neither its pinned nor its open folder', () => {
    useSettingsStore.setState({ foldedAccounts: { studio: true }, pinnedFolders: { studio: ['Clients'] } });
    useMailStore.setState({ activeMailbox: 'Invoices' });
    render(<Sidebar />);
    expect(rowOf('Clients')).toBeNull();
    expect(rowOf('Invoices')).toBeNull();
  });

  it('All Inboxes starts folded with no Inbox row below, and unfolds to its folders', () => {
    useMailStore.setState({ unifiedInbox: true, unifiedFolder: 'INBOX' });
    render(<Sidebar />);
    expect(within(list()).queryByText(t('sidebar.inbox'))).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: show(t('sidebar.allInboxes')) }));
    expect(within(list()).getByText(t('sidebar.inbox'))).toBeTruthy();
    expect(within(list()).getByText(t('list.sent'))).toBeTruthy();
  });

  it('selecting All Inboxes folds its folders again', () => {
    useSettingsStore.setState({ foldedAccounts: { __unified: false } });
    render(<Sidebar />);
    fireEvent.click(screen.getByTestId('all-inboxes-btn'));
    expect(useSettingsStore.getState().foldedAccounts.__unified).toBe(true);
  });

  it('selecting an account folds its folders again', () => {
    useSettingsStore.setState({ foldedAccounts: { personal: false } });
    render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: /Personal/ }));
    expect(useSettingsStore.getState().foldedAccounts.personal).toBe(true);
  });

  it('a group inbox folds its folders too, starts folded, and folds again when selected', () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' } });
    useMailStore.setState({ unifiedInbox: true, unifiedGroup: 'Work', unifiedFolder: 'INBOX' });
    const view = render(<Sidebar />);
    expect(within(list()).queryByText(t('sidebar.inbox'))).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: show('Work') }));
    expect(useSettingsStore.getState().foldedAccounts['__group:Work']).toBe(false);
    expect(within(list()).getByText(t('list.sent'))).toBeTruthy();
    fireEvent.click(view.container.querySelector('.sidebar-group-open'));
    expect(useSettingsStore.getState().foldedAccounts['__group:Work']).toBe(true);
  });
});
