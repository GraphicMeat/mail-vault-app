// @vitest-environment jsdom
import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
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
vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  readLocalEmailIndex: async () => [],
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  getCachedMailboxes: async () => null,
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
    viewMode: 'all', folderStatus: { studio: { Clients: { unseen: 2 } } }, folderActivity: {},
    activateAccount: vi.fn(), setUnifiedInbox: vi.fn(),
  });
});
afterEach(() => { cleanup(); useViewStore.setState({ activeViewId: null }); });

describe('Sidebar folding', () => {
  it('chevron folds and unfolds folders', () => {
    render(<Sidebar />);
    const chevron = screen.getByRole('button', { name: hide('Design studio') });
    expect(chevron.getAttribute('aria-expanded')).toBe('true');
    expect(rowOf('Clients')).toBeTruthy();
    fireEvent.click(chevron);
    const folded = screen.getByRole('button', { name: show('Design studio') });
    expect(folded.getAttribute('aria-expanded')).toBe('false');
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ studio: true });
    expect(rowOf('Clients')).toBeNull();
    expect(rowOf('Invoices')).toBeNull();
    fireEvent.click(folded);
    expect(screen.getByRole('button', { name: hide('Design studio') }).getAttribute('aria-expanded')).toBe('true');
    expect(rowOf('Clients')).toBeTruthy();
    expect(useSettingsStore.getState().foldedAccounts).toEqual({});
  });

  it('folded account keeps pinned folder', () => {
    useSettingsStore.setState({ foldedAccounts: { studio: true }, pinnedFolders: { studio: ['Clients'] } });
    render(<Sidebar />);
    expect(rowOf('Clients')).toBeTruthy();
    expect(rowOf('Invoices')).toBeNull();
    expect(rowOf('Sent')).toBeNull();
  });

  it('active folder stays visible when folded', () => {
    useSettingsStore.setState({ foldedAccounts: { studio: true } });
    useMailStore.setState({ activeMailbox: 'Invoices' });
    render(<Sidebar />);
    expect(rowOf('Invoices').getAttribute('aria-current')).toBe('true');
    expect(rowOf('Sent')).toBeNull();
    expect(rowOf('INBOX')).toBeNull();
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
    expect(useSettingsStore.getState().foldedAccounts).toEqual({});
    expect(rowOf('Clients')).toBeTruthy();
  });

  it('nested and separate layouts also fold', () => {
    for (const sidebarFolders of ['nested', 'separate']) {
      useSettingsStore.setState({ sidebarFolders, foldedAccounts: {} });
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
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ __unified: true });
    expect(screen.queryByText(t('list.sent'))).toBeNull();
    expect(screen.getByText(t('sidebar.inbox'))).toBeTruthy();
  });

  it('unfolds the account when a notification opens one of its folders', async () => {
    useSettingsStore.setState({ foldedAccounts: { studio: true, personal: true } });
    await openNotificationTarget({ accountId: 'studio', mailbox: 'Invoices' }, useMailStore.getState);
    expect(useSettingsStore.getState().foldedAccounts).toEqual({ personal: true });
  });

  it('folding and unfolding makes no daemon or store round trip', () => {
    render(<Sidebar />);
    const before = openFolder.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: hide('Design studio') }));
    expect(openFolder.mock.calls.length).toBe(before);
  });
});

describe('Sidebar pinned and smart modes', () => {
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

  it('keeps the placement of shared for pinned and smart, and draws no folder block for tabs', () => {
    useSettingsStore.setState({ sidebarFolders: 'pinned' });
    const first = render(<Sidebar />);
    expect(screen.getByRole('heading', { name: t('sidebar.folders') })).toBeTruthy();
    expect(first.container.querySelector('[data-sidebar-folders="pinned"]')).toBeTruthy();
    first.unmount();
    useSettingsStore.setState({ sidebarFolders: 'tabs' });
    const second = render(<Sidebar />);
    expect(second.container.querySelector('[data-sidebar-folders="tabs"]')).toBeTruthy();
    expect(screen.queryByTestId('folder-selector')).toBeNull();
  });
});
