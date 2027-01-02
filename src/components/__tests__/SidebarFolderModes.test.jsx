// @vitest-environment jsdom
import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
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


const hide = name => t('sidebar.hideFoldersOf', { name });
const show = name => t('sidebar.showFoldersOf', { name });
const junk = t('mobile.folder.junk');
const block = id => document.querySelector(`[data-testid="account-tree-folders"][data-account="${id}"]`);
const accountList = () => screen.getByTestId('sidebar-account-list');
const sourceGroups = () => screen.queryAllByRole('group', { name: t('sidebar.mailSource') });

const box = path => ({ name: path, path, delimiter: '/' });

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

describe('account tree folds by default', () => {
  beforeEach(() => {
    saved.lists = { personal: ['INBOX', 'Receipts'].map(path => ({ name: path, path, delimiter: '/' })) };
    useSettingsStore.setState({ sidebarFolders: 'tree' });
  });

  it('an untouched account shows folded, All Inboxes does not', () => {
    render(<Sidebar />);
    expect(screen.getByRole('button', { name: show('Personal') }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: show('Design studio') }).getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByRole('button', { name: hide(t('sidebar.allInboxes')) }).getAttribute('aria-expanded')).toBe('true');
  });

  it('the unfold persists as an explicit false and survives a rerender', async () => {
    const view = render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: show('Personal') }));
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ personal: false });
    view.unmount();
    render(<Sidebar />);
    expect(screen.getByRole('button', { name: hide('Personal') })).toBeTruthy();
    await waitFor(() => expect(block('personal')?.textContent).toContain('Receipts'));
  });

  it('Unfold all and Fold all keep working from the default', () => {
    render(<Sidebar />);
    const nav = accountList().closest('.sidebar-navigation-scroll');
    fireEvent.contextMenu(nav);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: t('sidebar.unfoldAll') }));
    expect(screen.getByRole('button', { name: hide('Personal') })).toBeTruthy();
    expect(screen.getByRole('button', { name: hide('Design studio') })).toBeTruthy();
    fireEvent.contextMenu(nav);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: t('sidebar.foldAll') }));
    expect(screen.getByRole('button', { name: show('Personal') })).toBeTruthy();
  });

  it('an old persisted true still folds, and false is kept by normalize', async () => {
    const { normalizeFoldedAccounts } = await import('../../utils/folderModes');
    expect(normalizeFoldedAccounts({ a: true, b: false, c: 'x', '': true })).toEqual({ a: true, b: false });
  });
});

describe('fold chevron only where it folds something under the row', () => {
  const chevrons = () => [...accountList().querySelectorAll('[data-testid="fold-toggle"]')];
  const blockFold = () => within(screen.getByTestId('folder-selector')).getByTestId('fold-toggle');
  it.each(['shared', 'pinned', 'smart', 'separate'])('%s draws none on account rows, one in the folder block', mode => {
    useSettingsStore.setState({ sidebarFolders: mode });
    render(<Sidebar />);
    expect(chevrons()).toHaveLength(0);
    expect(blockFold()).toBeTruthy();
  });

  it('nested draws none on the rows; the block under the account folds it', () => {
    useSettingsStore.setState({ sidebarFolders: 'nested', foldedAccounts: { studio: false } });
    render(<Sidebar />);
    expect(chevrons().filter(c => c.closest('.sidebar-account-row, .sidebar-unified-wrap'))).toHaveLength(0);
    expect(blockFold().getAttribute('aria-label')).toBe(hide('Design studio'));
  });

  it('nested with All Inboxes open: the block folds All Inboxes', () => {
    useSettingsStore.setState({ sidebarFolders: 'nested', foldedAccounts: { __unified: false } });
    useMailStore.setState({ unifiedInbox: true });
    render(<Sidebar />);
    expect(blockFold().getAttribute('aria-label')).toBe(hide(t('sidebar.allInboxes')));
  });

  it('tabs draws none', () => {
    useSettingsStore.setState({ sidebarFolders: 'tabs' });
    render(<Sidebar />);
    expect(chevrons()).toHaveLength(0);
  });

  it('tree draws one per account and one for All Inboxes, last in each row', () => {
    useSettingsStore.setState({ sidebarFolders: 'tree' });
    render(<Sidebar />);
    expect(chevrons()).toHaveLength(3);
    for (const c of chevrons()) expect(c.parentElement.lastElementChild).toBe(c);
  });
});

// The mail source switch is the message list header's (mailSourceInListHeader.test.jsx).
describe('no mode draws a mail source selector in the sidebar', () => {
  const combos = [];
  for (const accountsMode of ['list', 'switcher']) {
    for (const folders of ['shared', 'pinned', 'smart', 'separate', 'nested', 'tree', 'tabs']) {
      for (const scenario of ['account', 'folded', 'allInboxes', 'group', 'view']) combos.push([accountsMode, folders, scenario]);
    }
  }
  it.each(combos)('%s / %s / %s', (accountsMode, folders, scenario) => {
    useSettingsStore.setState({ sidebarAccounts: accountsMode, sidebarFolders: folders });
    if (scenario === 'folded') useSettingsStore.setState({ foldedAccounts: { studio: true, __unified: true } });
    if (scenario === 'allInboxes') useMailStore.setState({ unifiedInbox: true });
    if (scenario === 'group') {
      useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' } });
      useMailStore.setState({ unifiedInbox: true, unifiedGroup: 'Work' });
    }
    if (scenario === 'view') useViewStore.setState({ activeViewId: 'v1' });
    render(<Sidebar />);
    expect(sourceGroups()).toHaveLength(0);
  });
});

describe('All Inboxes and groups list the generic folders', () => {
  const labels = () => [t('sidebar.inbox'), t('list.sent'), t('sidebar.drafts'), junk, t('settings.storage.trash'), t('common.archiveFolder')];
  const groupSetup = () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' } });
    useMailStore.setState({ unifiedInbox: true, unifiedGroup: 'Work' });
  };
  it('All Inboxes lists Inbox, Sent, Drafts, Junk, Trash, Archive', () => {
    useSettingsStore.setState({ foldedAccounts: { __unified: false } });
    useMailStore.setState({ unifiedInbox: true });
    render(<Sidebar />);
    const text = screen.getByTestId('sidebar-folder-list').textContent;
    for (const label of labels()) expect(text).toContain(label);
  });
  it('an open group lists them when its own fold is open, even when All Inboxes is folded', () => {
    groupSetup();
    useSettingsStore.setState({ foldedAccounts: { __unified: true, '__group:Work': false } });
    render(<Sidebar />);
    const text = screen.getByTestId('sidebar-folder-list').textContent;
    for (const label of labels()) expect(text).toContain(label);
  });
  it('a group has its own fold on the folder block, folded until opened, stored under __group:<name>', () => {
    groupSetup();
    useSettingsStore.setState({ foldedAccounts: { __unified: false } });
    render(<Sidebar />);
    const fold = within(screen.getByTestId('folder-selector')).getByTestId('fold-toggle');
    expect(fold.getAttribute('aria-label')).toBe(show('Work'));
    expect(screen.getByTestId('sidebar-folder-list').textContent).toBe('');
    fireEvent.click(fold);
    expect(useSettingsStore.getState().foldedAccounts['__group:Work']).toBe(false);
    for (const label of labels()) expect(screen.getByTestId('sidebar-folder-list').textContent).toContain(label);
  });
  it('tree: an open group lists them under its header, folded All Inboxes or not', () => {
    groupSetup();
    useSettingsStore.setState({ sidebarFolders: 'tree', foldedAccounts: { __unified: true } });
    render(<Sidebar />);
    const group = screen.getByRole('group', { name: 'Work' });
    for (const label of labels()) expect(group.textContent).toContain(label);
  });
  it('tree: an expanded group lists them without being selected, and opens its own folder', async () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' }, sidebarFolders: 'tree' });
    const setUnifiedInbox = vi.fn();
    useMailStore.setState({ setUnifiedInbox });
    render(<Sidebar />);
    const group = screen.getByRole('group', { name: 'Work' });
    for (const label of labels()) expect(block('__group:Work')?.textContent).toContain(label);
    fireEvent.click(within(group).getByText(t('list.sent')));
    await waitFor(() => expect(setUnifiedInbox).toHaveBeenCalledWith(true, 'Work'));
  });
  it('tree: a collapsed group draws no folders, selected or not', () => {
    groupSetup();
    useSettingsStore.setState({ sidebarFolders: 'tree', collapsedAccountGroups: { Work: true } });
    render(<Sidebar />);
    expect(block('__group:Work')).toBeNull();
  });
  it('tree: All Inboxes keeps the all-account unread count while a group is open', () => {
    useMailStore.setState({ accounts: [...accounts, { id: 'solo', name: 'Solo', email: 'solo@example.com', authType: 'password' }] });
    useSettingsStore.setState({ sidebarFolders: 'tree', unreadPerAccount: { personal: 3, solo: 4 } });
    groupSetup();
    render(<Sidebar />);
    expect(within(block('__unified')).getByTestId('folder-unseen').textContent).toBe('7');
  });
  it('Junk opens the Junk role folder', () => {
    useSettingsStore.setState({ foldedAccounts: { __unified: false } });
    useMailStore.setState({ unifiedInbox: true });
    render(<Sidebar />);
    fireEvent.click(within(screen.getByTestId('sidebar-folder-list')).getByText(junk));
    expect(useMailStore.getState().switchUnifiedFolder).toHaveBeenCalledWith('Junk');
  });
});

describe('chevron and row structure', () => {
  it('group header toggle is the same small fold button as an account chevron', () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' } });
    render(<Sidebar />);
    const toggle = screen.getByRole('button', { name: t('sidebar.groupCollapse', { name: 'Work' }) });
    expect(toggle.classList.contains('sidebar-fold-toggle')).toBe(true);
    expect(toggle.classList.contains('sidebar-group-toggle')).toBe(false);
    expect(toggle.closest('.sidebar-group-row')).toBeTruthy();
  });
  it('tree: group chevron sits last in its row like the account chevrons', () => {
    useSettingsStore.setState({ sidebarFolders: 'tree', accountGroups: { studio: 'Work', personal: 'Work' } });
    render(<Sidebar />);
    const toggle = screen.getByRole('button', { name: t('sidebar.groupCollapse', { name: 'Work' }) });
    expect(toggle.dataset.side).toBe('right');
    expect(toggle.parentElement.lastElementChild).toBe(toggle);
  });
  it('list mode: group chevron is first, like the nested account chevron', () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' } });
    render(<Sidebar />);
    const toggle = screen.getByRole('button', { name: t('sidebar.groupCollapse', { name: 'Work' }) });
    expect(toggle.dataset.side).toBe('left');
    expect(toggle.parentElement.firstElementChild).toBe(toggle);
  });
});

// On the phone (Tabs) an account has no folder block to fold: what folds is its group.
describe('Fold all and Unfold all fold the groups', () => {
  it('collapses every named group, and opens them again', () => {
    useSettingsStore.setState({ sidebarFolders: 'tabs', accountGroups: { studio: 'Work', personal: 'Home' } });
    render(<Sidebar />);
    const nav = accountList().closest('.sidebar-navigation-scroll');
    const expanded = name => screen.getByRole('button', { name: new RegExp(`^(Collapse|Expand) ${name}$`) }).getAttribute('aria-expanded');
    fireEvent.contextMenu(nav);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: t('sidebar.foldAll') }));
    expect([expanded('Work'), expanded('Home')]).toEqual(['false', 'false']);
    fireEvent.contextMenu(nav);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: t('sidebar.unfoldAll') }));
    expect([expanded('Work'), expanded('Home')]).toEqual(['true', 'true']);
  });
});
