// @vitest-environment jsdom
// Fold controls below the mail source switch, the account tree's fold and highlight rules, the own
// section's bottom-anchored resizable folders, the overlay scrollbar and the chevron-only hover.
import React from 'react';
import fs from 'node:fs';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { thumbGeometry } from '../ui/OverlayScrollArea';
import { useFolderOpsStore } from '../../stores/folderOpsStore';
import { _resetAccountMailboxes } from '../../services/workflows/accountMailboxes';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { openFolder } from '../../services/workflows/loadSubtree';
import { t } from '../../i18n';
import '../../services/workflows/bindStoreActions';

vi.mock('../../services/workflows/loadSubtree', () => ({ openFolder: vi.fn() }));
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
const mailboxes = ['INBOX', 'Clients', 'Sent'].map(path => ({ name: path, path, delimiter: '/' }));
const block = id => document.querySelector(`[data-testid="account-tree-folders"][data-account="${id}"]`);
const after = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
const rowOf = name => screen.getByRole('button', { name: new RegExp(`^${name}`) }).closest('.sidebar-account-row');

beforeEach(() => {
  vi.clearAllMocks();
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list', sidebarBackupStatusLocation: 'avatar',
    displayNames: {}, hiddenAccounts: {}, accountOrder: [], accountColors: {}, unreadPerAccount: {},
    expandedFolders: {}, transferHoverEnabled: false, billingProfile: null, lastMailboxPerAccount: {}, accountGroups: {},
    collapsedAccountGroups: {}, foldedAccounts: {}, pinnedFolders: {}, sidebarFolderHeight: null,
  });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null, unifiedFolder: 'INBOX',
    mailboxes, localFolders: {}, emails: [], localEmails: [], connectionStatus: 'connected', connectionError: null,
    connectionErrorType: null, suspectEmptyServerData: null, loading: false, loadingMore: false, totalEmails: 0,
    viewMode: 'all', folderStatus: {}, folderActivity: {}, accountMailboxes: { personal: mailboxes },
    activateAccount: vi.fn(), setUnifiedInbox: vi.fn(() => Promise.resolve()), switchUnifiedFolder: vi.fn(),
  });
  useFolderOpsStore.setState({ menu: null, nameDialog: null, moveDialog: null, confirmDelete: null });
  _resetAccountMailboxes();
});

afterEach(() => { cleanup(); useViewStore.setState({ activeViewId: null }); });

describe('the folder fold sits in the folder block', () => {
  it.each(['shared', 'separate', 'pinned', 'smart'])('%s: no heading, starts folded with no rows, the chevron in the block unfolds', mode => {
    useSettingsStore.setState({ sidebarFolders: mode });
    render(<Sidebar />);
    // The section has no title: the fold row names it, and the only chevron is the block's.
    expect(screen.queryByRole('heading', { name: t('sidebar.folders') })).toBeNull();
    const section = screen.getByRole('region', { name: t('sidebar.folders') });
    expect(section.querySelectorAll('[data-testid="fold-toggle"]')).toHaveLength(1);
    expect(screen.getByTestId('sidebar-folder-list').textContent).toBe('');
    fireEvent.click(within(screen.getByTestId('folder-selector')).getByTestId('fold-toggle'));
    expect(useSettingsStore.getState().foldedAccounts.studio).toBe(false);
    expect(screen.getByTestId('sidebar-folder-list').textContent).toContain('INBOX');
    // Unfolded, the chevron stays in the block.
    expect(within(screen.getByTestId('folder-selector')).getByTestId('fold-toggle')).toBeTruthy();
    fireEvent.click(within(screen.getByTestId('folder-selector')).getByTestId('fold-toggle'));
    expect(useSettingsStore.getState().foldedAccounts.studio).toBe(true);
    expect(screen.getByTestId('sidebar-folder-list').textContent).toBe('');
  });

  it.each([['account', false], ['All Inboxes', true]])('nested (%s): no chevron on the rows, one in the block', (_, unified) => {
    useSettingsStore.setState({ sidebarFolders: 'nested' });
    useMailStore.setState({ unifiedInbox: unified });
    render(<Sidebar />);
    const toggles = screen.getAllByTestId('fold-toggle');
    expect(toggles).toHaveLength(1);
    expect(toggles[0].closest('[data-testid="folder-selector"]')).toBeTruthy();
  });
});

describe('account tree: folded shows nothing, unfolded shows all and marks only the folder', () => {
  beforeEach(() => useSettingsStore.setState({ sidebarFolders: 'tree' }));

  it('a folded account draws no folders, not even a pinned or the open one', () => {
    useSettingsStore.setState({ foldedAccounts: { studio: true, personal: true }, pinnedFolders: { studio: ['Clients'], personal: ['Sent'] } });
    useMailStore.setState({ activeMailbox: 'Clients' });
    render(<Sidebar />);
    expect(block('studio')).toBeNull();
    expect(block('personal')).toBeNull();
  });

  it('a collapsed group draws no folders of its accounts', () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' }, collapsedAccountGroups: { Work: true },
      pinnedFolders: { studio: ['Clients'] } });
    render(<Sidebar />);
    expect(block('studio')).toBeNull();
  });

  it('an unfolded account draws every folder', () => {
    useSettingsStore.setState({ foldedAccounts: { studio: false } });
    render(<Sidebar />);
    for (const name of ['INBOX', 'Clients', 'Sent']) expect(block('studio').textContent).toContain(name);
  });

  it('picking a folded account opens its Inbox, whatever was open last', () => {
    useSettingsStore.setState({ foldedAccounts: { personal: true }, lastMailboxPerAccount: { personal: 'Sent' } });
    render(<Sidebar />);
    fireEvent.click(rowOf('Personal').querySelector('.sidebar-account-open'));
    expect(openFolder).toHaveBeenCalledWith('personal', 'INBOX');
  });

  it('picking an unfolded account opens the folder open last', () => {
    useSettingsStore.setState({ foldedAccounts: { personal: false }, lastMailboxPerAccount: { personal: 'Sent' } });
    render(<Sidebar />);
    fireEvent.click(rowOf('Personal').querySelector('.sidebar-account-open'));
    expect(openFolder).toHaveBeenCalledWith('personal', 'Sent');
  });

  it('unfolded, the account row is not highlighted, the folder is', () => {
    useSettingsStore.setState({ foldedAccounts: { studio: false } });
    useMailStore.setState({ activeMailbox: 'Clients' });
    render(<Sidebar />);
    const row = rowOf('Studio');
    expect(row.classList.contains('sidebar-account-selected')).toBe(false);
    expect(row.querySelector('[aria-current="true"]')).toBeNull();
    expect(within(block('studio')).getByText('Clients').closest('[aria-current="true"]')).toBeTruthy();
  });

  it('folded, the account row is highlighted', () => {
    useSettingsStore.setState({ foldedAccounts: { studio: true } });
    render(<Sidebar />);
    expect(rowOf('Studio').classList.contains('sidebar-account-selected')).toBe(true);
  });

  it('unfolded All Inboxes is not highlighted, folded it is', () => {
    useMailStore.setState({ unifiedInbox: true });
    const view = render(<Sidebar />);
    expect(screen.getByTestId('all-inboxes-btn').classList.contains('sidebar-account-selected')).toBe(false);
    view.unmount();
    useSettingsStore.setState({ foldedAccounts: { __unified: true } });
    render(<Sidebar />);
    expect(screen.getByTestId('all-inboxes-btn').classList.contains('sidebar-account-selected')).toBe(true);
  });

  it('an open group header is not highlighted: its folders are drawn under it', () => {
    useSettingsStore.setState({ accountGroups: { studio: 'Work', personal: 'Work' } });
    useMailStore.setState({ unifiedInbox: true, unifiedGroup: 'Work' });
    render(<Sidebar />);
    expect(document.querySelector('.sidebar-group-row').classList.contains('sidebar-account-selected')).toBe(false);
  });
});

describe('own section: folders sit at the bottom at a height the user drags', () => {
  const handle = () => screen.queryByRole('separator', { name: t('sidebar.resizeFolders') });

  it('list + own section draws a resize handle above the folders', () => {
    useSettingsStore.setState({ sidebarFolders: 'separate' });
    render(<Sidebar />);
    expect(handle()).toBeTruthy();
    expect(after(handle(), screen.getByTestId('folder-selector'))).toBe(true);
  });

  it('arrow keys change the stored height, and the section takes it', () => {
    useSettingsStore.setState({ sidebarFolders: 'separate', sidebarFolderHeight: 300 });
    render(<Sidebar />);
    expect(screen.getByTestId('folder-selector').style.getPropertyValue('--sidebar-folder-height')).toBe('300px');
    fireEvent.keyDown(handle(), { key: 'ArrowUp' });
    expect(useSettingsStore.getState().sidebarFolderHeight).toBeGreaterThan(300);
    fireEvent.keyDown(handle(), { key: 'ArrowDown' });
    fireEvent.keyDown(handle(), { key: 'ArrowDown' });
    expect(useSettingsStore.getState().sidebarFolderHeight).toBeLessThan(300);
  });

  it('the stored height never drops below a usable floor', () => {
    useSettingsStore.getState().setSidebarFolderHeight(10);
    expect(useSettingsStore.getState().sidebarFolderHeight).toBeGreaterThanOrEqual(96);
  });

  it.each([['switcher', 'separate'], ['list', 'shared']])('%s / %s draws no handle', (accountsMode, folders) => {
    useSettingsStore.setState({ sidebarAccounts: accountsMode, sidebarFolders: folders });
    render(<Sidebar />);
    expect(handle()).toBeNull();
  });
});

describe('overlay scrollbar', () => {
  it('thumb is proportional and tracks the scroll position', () => {
    expect(thumbGeometry({ scrollTop: 0, scrollHeight: 400, clientHeight: 400 })).toBeNull();
    expect(thumbGeometry({ scrollTop: 0, scrollHeight: 800, clientHeight: 400 })).toEqual({ size: 200, offset: 0 });
    expect(thumbGeometry({ scrollTop: 400, scrollHeight: 800, clientHeight: 400 })).toEqual({ size: 200, offset: 200 });
    expect(thumbGeometry({ scrollTop: 0, scrollHeight: 100000, clientHeight: 400 }).size).toBe(24);
  });

  it('the sidebar scrollers are overlay scroll areas', () => {
    useSettingsStore.setState({ sidebarFolders: 'separate' });
    render(<Sidebar />);
    for (const el of [document.querySelector('.sidebar-navigation-scroll'), screen.getByTestId('sidebar-account-list'), screen.getByTestId('sidebar-folder-list')]) {
      expect(el.classList.contains('overlay-scroll')).toBe(true);
      expect(el.parentElement.classList.contains('overlay-scroll-frame')).toBe(true);
    }
  });

  const css = fs.readFileSync('src/styles/sidebar-navigation.css', 'utf8');
  it('rows keep the same inset on both sides: no gutter, no scrollbar padding hack', () => {
    expect(css).not.toContain('--sidebar-scrollbar');
    const rule = css.split('\n').find(line => line.startsWith('.sidebar-navigation-scroll {'));
    expect(rule).not.toContain('scrollbar-gutter');
    expect(rule).toContain('padding: 8px var(--sidebar-pad) 16px');
  });
  it('the native bar is hidden over every overlay area, beating the global thin-scrollbar rule', () => {
    expect(css).toMatch(/:root \.overlay-scroll \{[^}]*scrollbar-width: none/);
    expect(css).toMatch(/:root \.overlay-scroll::-webkit-scrollbar \{[^}]*display: none/);
  });
});

describe('chevron hover lights only the chevron', () => {
  const css = fs.readFileSync('src/styles/sidebar-navigation.css', 'utf8');
  it('a row hover does not apply while the pointer is on its fold chevron', () => {
    const rule = css.split('\n').find(line => line.startsWith('.sidebar-account-row:hover'));
    expect(rule).toContain(':not(:has(> .sidebar-fold-toggle:hover))');
  });
});
