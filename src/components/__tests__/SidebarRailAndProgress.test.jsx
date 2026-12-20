// @vitest-environment jsdom
// The collapsed rail per folder mode (counts on the icon, Tabs draws none, Pinned only / Smart filter),
// and where the download progress sits: the chosen side even while customizing or without a bottom bar,
// with its height kept once it has shown so an account switch does not move the sidebar.
import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { useFocusStore } from '../../stores/focusStore';
import { usePrivacyStore } from '../../stores/privacyStore';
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
const mailboxes = [
  { name: 'INBOX', path: 'INBOX', delimiter: '/' },
  { name: 'Clients', path: 'Clients', delimiter: '/' },
  { name: 'Acme', path: 'Clients/Acme', delimiter: '/' },
  { name: 'Sent', path: 'Sent', delimiter: '/', specialUse: '\\Sent' },
  { name: 'Invoices', path: 'Invoices', delimiter: '/' },
  { name: 'Old', path: 'Old', delimiter: '/' },
];
const NONE_HIDDEN = { scheduled: false, insights: false, views: false, notes: false, contacts: false, allInboxes: false, links: false, progress: false };
const DAY = 24 * 3600 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list', sidebarBackupStatusLocation: 'avatar',
    displayNames: {}, hiddenAccounts: {}, accountOrder: [], accountColors: {}, unreadPerAccount: { studio: 4, personal: 3 },
    expandedFolders: {}, transferHoverEnabled: false, billingProfile: null, lastMailboxPerAccount: {}, accountGroups: {},
    collapsedAccountGroups: {}, foldedAccounts: {}, pinnedFolders: {},
    sidebarHidden: { ...NONE_HIDDEN }, sidebarShortcutsAt: 'top', sidebarFooter: true, sidebarProgressAt: 'bottom',
  });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null, unifiedFolder: 'INBOX',
    mailboxes, localFolders: {}, emails: [], localEmails: [], connectionStatus: 'connected', connectionError: null,
    connectionErrorType: null, suspectEmptyServerData: null, loading: false, loadingMore: false, totalEmails: 0, cachedCount: 0,
    viewMode: 'all', folderActivity: {}, accountMailboxes: {},
    folderStatus: { studio: { Clients: { unseen: 2 }, Invoices: { unseen: 150 } } },
    activateAccount: vi.fn(), setUnifiedInbox: vi.fn(() => Promise.resolve()), switchUnifiedFolder: vi.fn(),
  });
  useFocusStore.setState({ endsAt: null });
  usePrivacyStore.setState({ enabled: false });
});
afterEach(() => { cleanup(); useViewStore.setState({ activeViewId: null }); });

const rail = () => document.querySelector('.sidebar-collapsed-rail');
const railRows = () => [...rail().querySelectorAll('[data-testid="folder-row"]')].map(row => row.dataset.path);
const railRow = path => rail().querySelector(`[data-testid="folder-row"][data-path="${path}"]`);

describe('collapsed rail', () => {
  beforeEach(() => useSettingsStore.setState({ sidebarCollapsed: true }));

  it('pins a folder count to its icon, not to the far edge of the rail', () => {
    render(<Sidebar />);
    for (const path of ['Clients', 'Invoices']) {
      const badge = within(railRow(path)).getByTestId('folder-unseen');
      const icon = badge.parentElement;
      expect(icon.dataset.testid, path).toBe('folder-rail-icon');
      expect(icon.querySelector('svg'), path).toBeTruthy();
    }
    expect(within(railRow('Invoices')).getByTestId('folder-unseen').textContent).toBe('99+');
  });

  it('lines a leaf icon up with the icon of a folder that has a chevron', () => {
    render(<Sidebar />);
    expect(railRow('Sent').style.paddingLeft).toBe('28px');
    expect(railRow('Clients').style.paddingLeft).toBe('2px');
  });

  it('draws no folders in Tabs mode: the chips above the list hold them', () => {
    useSettingsStore.setState({ sidebarFolders: 'tabs' });
    const { unmount } = render(<Sidebar />);
    expect(railRows()).toEqual([]);
    expect(rail().querySelector('.sidebar-collapsed-folders')).toBeNull();
    unmount();
    useMailStore.setState({ unifiedInbox: true });
    render(<Sidebar />);
    expect(rail().querySelector('.sidebar-collapsed-folders')).toBeNull();
  });

  it('draws only Inbox, the pinned and the open folder in Pinned only mode', () => {
    useSettingsStore.setState({ sidebarFolders: 'pinned', pinnedFolders: { studio: ['Sent'] } });
    useMailStore.setState({ activeMailbox: 'Old' });
    render(<Sidebar />);
    expect(railRows().sort()).toEqual(['INBOX', 'Old', 'Sent']);
  });

  it('hides quiet folders in Smart mode and keeps the ones with unread mail', () => {
    const now = Date.now();
    useSettingsStore.setState({ sidebarFolders: 'smart' });
    useMailStore.setState({ folderActivity: { studio: { Old: now - 30 * DAY, Sent: now - 40 * DAY, Clients: now - 60 * DAY, 'Clients/Acme': now - 60 * DAY, Invoices: now - 60 * DAY } } });
    render(<Sidebar />);
    const rows = railRows();
    expect(rows).not.toContain('Old');
    expect(rows).not.toContain('Sent');
    for (const path of ['INBOX', 'Clients', 'Invoices']) expect(rows, path).toContain(path);
  });

  it('draws every folder in the other modes', () => {
    for (const mode of ['shared', 'separate', 'nested', 'tree']) {
      useSettingsStore.setState({ sidebarFolders: mode, foldedAccounts: {} });
      const { unmount } = render(<Sidebar />);
      expect(railRows(), mode).toEqual(['INBOX', 'Clients', 'Invoices', 'Old', 'Sent']);
      unmount();
    }
  });

  it('shows the All Inboxes unread count on the rail Inbox', () => {
    useMailStore.setState({ unifiedInbox: true });
    render(<Sidebar />);
    const inbox = rail().querySelector('.sidebar-collapsed-folders button[aria-current="true"]');
    expect(within(inbox).getByTestId('folder-unseen').textContent).toBe('7');
  });
});

describe('download progress placement', () => {
  const filling = () => useMailStore.setState({ totalEmails: 100, cachedCount: 40 });
  const chips = () => screen.queryByTestId('sidebar-status-chips');
  const bottom = () => screen.queryByTestId('sidebar-progress-bottom');
  const startEditing = () => {
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.more') }));
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: t('sidebar.customize.open') }));
  };

  it('stays at the bottom while customizing when Bottom is chosen', () => {
    filling();
    render(<Sidebar />);
    startEditing();
    expect(chips() && within(chips()).queryByRole('progressbar')).toBeFalsy();
    expect(within(bottom()).getByRole('progressbar')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: t('sidebar.customize.progressTop') }));
    expect(within(chips()).getByRole('progressbar')).toBeTruthy();
    expect(bottom()).toBeNull();
  });

  it('stays at the bottom without a bottom bar when Bottom is chosen', () => {
    filling();
    useSettingsStore.setState({ sidebarFooter: false });
    render(<Sidebar />);
    expect(chips() && within(chips()).queryByRole('progressbar')).toBeFalsy();
    expect(within(bottom()).getByRole('progressbar')).toBeTruthy();
  });

  it('keeps its height at the top once shown, when the next account has nothing to download', () => {
    useSettingsStore.setState({ sidebarProgressAt: 'top' });
    render(<Sidebar />);
    expect(chips()).toBeNull();
    act(() => filling());
    expect(within(chips()).getByRole('progressbar')).toBeTruthy();
    act(() => useMailStore.setState({ activeAccountId: 'personal', totalEmails: 0, cachedCount: 0 }));
    const slot = chips().querySelector('.sidebar-status-fill');
    expect(slot).toBeTruthy();
    expect(slot.getAttribute('aria-hidden')).toBe('true');
    expect(slot.style.visibility).toBe('hidden');
    expect(screen.queryByRole('progressbar')).toBeNull();
    act(() => useMailStore.setState({ totalEmails: 50, cachedCount: 50 }));
    expect(chips().querySelector('.sidebar-mail-count-label').textContent).toContain('50');
    expect(chips().querySelector('.sidebar-fill-track').style.visibility).toBe('hidden');
  });

  it('keeps its height in the bottom bar once shown', () => {
    render(<Sidebar />);
    act(() => filling());
    const footer = document.querySelector('.sidebar-footer');
    expect(within(footer).getByRole('progressbar')).toBeTruthy();
    act(() => useMailStore.setState({ activeAccountId: 'personal', totalEmails: 0, cachedCount: 0 }));
    const track = footer.querySelector('.sidebar-fill-track');
    expect(track).toBeTruthy();
    expect(track.style.visibility).toBe('hidden');
    const count = footer.querySelector('.sidebar-mail-count');
    expect(count).toBeTruthy();
    expect(count.style.visibility).toBe('hidden');
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('reserves nothing while hidden', () => {
    useSettingsStore.setState({ sidebarProgressAt: 'top' });
    render(<Sidebar />);
    act(() => filling());
    act(() => useSettingsStore.setState({ sidebarHidden: { ...NONE_HIDDEN, progress: true } }));
    expect(chips()).toBeNull();
    expect(document.querySelector('.sidebar-fill-track')).toBeNull();
  });
});
