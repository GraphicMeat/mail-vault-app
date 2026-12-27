// @vitest-environment jsdom
// All mail / Server / Vault sits in the message list's header (and the chat view's, which has no
// message list), in every sidebar layout; the sidebar and the Tabs "..." panel no longer draw it.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '../../services/workflows/bindStoreActions';

vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: options => ({
  scrollToIndex: vi.fn(), measure: vi.fn(), measureElement: vi.fn(), getTotalSize: () => 600,
  getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, key: options.getItemKey?.(index) ?? index, start: index * 72 })),
}) }));
vi.mock('../../hooks/useChatBodyLoader', async () => {
  const { emailKey } = await import('../../stores/slices/unifiedHelpers');
  return { emailKey, useChatBodyLoader: () => ({ bodiesMapRef: { current: new Map() }, registerListener: () => () => {} }) };
});
vi.mock('../email/EmailActionBar', () => ({ EmailActionBar: () => null }));
vi.mock('../../services/workflows/threadReadTimer', () => ({
  startThreadReadTimer: vi.fn(async () => {}), stopThreadReadTimer: vi.fn(() => false), forgetThreadReadTimer: vi.fn(),
  cancelThreadReadTimers: vi.fn(),
}));
vi.mock('../../services/workflows/loadSubtree', () => ({ openFolder: vi.fn() }));
vi.mock('../../services/workflows/folderActivity', () => ({ refreshFolderActivity: vi.fn(() => Promise.resolve()) }));
vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  readLocalEmailIndex: async () => [],
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  getCachedMailboxes: async () => null,
}));

const { setLocale, t } = await import('../../i18n');
const { useMailStore } = await import('../../stores/mailStore');
const { useSettingsStore } = await import('../../stores/settingsStore');
const { useSearchStore } = await import('../../stores/searchStore');
const { useViewStore } = await import('../../stores/viewStore');
const { usePrivacyStore } = await import('../../stores/privacyStore');
const { EmailList } = await import('../EmailList');
const { ChatSenderList } = await import('../ChatSenderList');
const { Sidebar } = await import('../Sidebar');
const { FolderTabs } = await import('../FolderTabs');
const { SearchBar } = await import('../SearchBar');

const accounts = [{ id: 'studio', name: 'Studio', email: 'studio@example.com', authType: 'password' }];
const mailboxes = ['INBOX', 'Sent', 'Drafts', 'Archive', 'Clients'].map(path => ({ name: path, path, delimiter: '/' }));
const sourceGroup = root => within(root).queryByRole('group', { name: t('sidebar.mailSource') });

beforeEach(() => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list', viewStyle: 'list',
    displayNames: {}, hiddenAccounts: {}, accountOrder: [], accountColors: {}, expandedFolders: {}, accountGroups: {},
    collapsedAccountGroups: {}, foldedAccounts: {}, pinnedFolders: {}, lastMailboxPerAccount: {},
  });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null, unifiedFolder: 'INBOX',
    mailboxes, localFolders: {}, emails: [], localEmails: [], connectionStatus: 'connected', connectionError: null,
    connectionErrorType: null, loading: false, loadingMore: false, totalEmails: 0, folderStatus: {}, folderActivity: {},
    accountMailboxes: {}, viewMode: 'all', getChatEmails: () => [], activateAccount: vi.fn(), setUnifiedInbox: vi.fn(() => Promise.resolve()),
  });
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals();
  useSearchStore.setState({ searchActive: false });
  useViewStore.setState({ views: [], activeViewId: null });
});

describe('the mail source switch', () => {
  it('sits in the message list header and switches the source', async () => {
    render(<EmailList />);
    const group = sourceGroup(screen.getByTestId('email-list-header'));
    expect(group).toBeTruthy();
    for (const key of ['sidebar.allMail', 'sidebar.viewServer', 'sidebar.viewVault']) {
      expect(within(group).getByRole('button', { name: t(key) })).toBeTruthy();
    }
    const vault = within(group).getByRole('button', { name: t('sidebar.viewVault') });
    await act(async () => { fireEvent.click(vault); });
    expect(useMailStore.getState().viewMode).toBe('local');
    expect(vault.getAttribute('aria-pressed')).toBe('true');
    expect(vault.getAttribute('data-source')).toBe('local');
  });

  it('sits in the chat view header too', async () => {
    useSettingsStore.setState({ viewStyle: 'chat' });
    // No conversations yet (an empty vault, say): the switch is still there to switch back.
    render(<ChatSenderList onSelectSender={vi.fn()} />);
    const group = sourceGroup(document.body);
    expect(group).toBeTruthy();
    await act(async () => { fireEvent.click(within(group).getByRole('button', { name: t('sidebar.viewServer') })); });
    expect(useMailStore.getState().viewMode).toBe('server');
  });

  it.each(['shared', 'tabs', 'tree'])('is not in the sidebar with %s folders', (mode) => {
    useSettingsStore.setState({ sidebarFolders: mode });
    const { container } = render(<Sidebar />);
    expect(sourceGroup(container)).toBeNull();
  });

  it('is not in the Tabs "..." panel', () => {
    useSettingsStore.setState({ sidebarFolders: 'tabs' });
    render(<FolderTabs />);
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.allFolders') }));
    const panel = screen.getByRole('dialog', { name: t('sidebar.allFolders') });
    expect(sourceGroup(panel)).toBeNull();
  });

  // App's onOpenMail closes a view or a search, as the sidebar's switch did: the source then shows
  // the folder's mail.
  it.each([
    ['a search', () => useSearchStore.setState({ searchActive: true })],
    ['a view', () => useViewStore.setState({ views: [{ id: 'v1', name: 'Receipts', def: {} }], activeViewId: 'v1' })],
  ])('opens the mail and switches the source with %s open', async (_, open) => {
    open();
    const onOpenMail = vi.fn();
    render(<EmailList onOpenMail={onOpenMail} />);
    const group = sourceGroup(screen.getByTestId('email-list-header'));
    await act(async () => { fireEvent.click(within(group).getByRole('button', { name: t('sidebar.viewServer') })); });
    expect(onOpenMail).toHaveBeenCalledTimes(1);
    expect(useMailStore.getState().viewMode).toBe('server');
  });
});

describe('the list title across accounts', () => {
  const title = () => screen.getByTestId('mailbox-title');
  const open = (unifiedGroup, unifiedFolder, activeMailbox = 'UNIFIED') =>
    useMailStore.setState({ unifiedInbox: true, activeMailbox, unifiedGroup, unifiedFolder });
  afterEach(() => usePrivacyStore.setState({ enabled: false }));

  it.each([
    [null, 'INBOX', 'All Inboxes'],
    [null, 'Sent', 'All Inboxes - Sent'],
    [null, 'Junk', `All Inboxes - ${t('mobile.folder.junk')}`],
    ['Work', 'INBOX', 'Work'],
    ['Work', 'Trash', 'Work - Trash'],
  ])('group %s, folder %s: %s', (group, folder, expected) => {
    open(group, folder);
    render(<EmailList />);
    expect(title().textContent).toBe(expected);
    expect(title().getAttribute('title')).toBe(expected);
  });

  // The phone keeps the folder itself in activeMailbox (src/preview/workspace.js).
  it.each([['INBOX', 'Work'], ['Trash', 'Work - Trash']])('reads the same on the phone in %s', (folder, expected) => {
    open('Work', folder, folder);
    render(<EmailList />);
    expect(title().textContent).toBe(expected);
  });

  it('privacy mode masks the group name and keeps the folder', () => {
    usePrivacyStore.setState({ enabled: true });
    open('Work', 'Trash');
    render(<EmailList />);
    for (const text of [title().textContent, title().getAttribute('title')]) {
      expect(text).not.toContain('Work');
      expect(text).toMatch(/ - Trash$/);
    }
  });

  it('the title and the search summary name the folder in the reader language', async () => {
    await setLocale('de');
    try {
      open(null, 'Sent');
      render(<EmailList />);
      expect(title().textContent).toBe(`${t('sidebar.allInboxes')} - Gesendet`);
      cleanup();
      useSearchStore.setState({ searchActive: true, isSearching: false, searchResults: [{ uid: 1 }] });
      useSearchStore.getState().setSearchFilters({ folder: 'current' });
      render(<SearchBar />);
      expect(screen.getByTestId('search-summary').textContent).toContain('Gesendet');
    } finally {
      useSearchStore.setState({ searchResults: [] });
      useSearchStore.getState().setSearchFilters({ folder: 'all' });
      await setLocale('en');
    }
  });
});
