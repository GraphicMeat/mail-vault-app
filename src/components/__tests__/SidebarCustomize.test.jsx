// @vitest-environment jsdom
import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useViewStore } from '../../stores/viewStore';
import { useFocusStore } from '../../stores/focusStore';
import { usePrivacyStore } from '../../stores/privacyStore';
import { t } from '../../i18n';
import '../../services/workflows/bindStoreActions';

vi.mock('../../services/workflows/loadSubtree', () => ({ openFolder: vi.fn() }));
vi.mock('../../services/billingApi', async importOriginal => ({
  ...await importOriginal(),
  openInBrowser: vi.fn(() => Promise.resolve(true)),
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
const mailboxes = [{ name: 'INBOX', path: 'INBOX' }, { name: 'Archive', path: 'Archive' }];
const NONE_HIDDEN = { scheduled: false, insights: false, views: false, notes: false, contacts: false };

beforeEach(() => {
  vi.clearAllMocks();
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list', sidebarBackupStatusLocation: 'avatar',
    displayNames: { studio: 'Design studio' }, hiddenAccounts: { hidden: true },
    accountOrder: [], accountColors: {}, unreadPerAccount: {},
    expandedFolders: {}, transferHoverEnabled: false, billingProfile: null,
    lastMailboxPerAccount: {}, accountGroups: {}, collapsedAccountGroups: {},
    sidebarHidden: { ...NONE_HIDDEN }, sidebarShortcutsAt: 'top', sidebarFooter: true,
  });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null,
    mailboxes, emails: [], localEmails: [], connectionStatus: 'connected',
    connectionError: null, connectionErrorType: null, suspectEmptyServerData: null,
    loading: false, loadingMore: false, totalEmails: 0, viewMode: 'all', folderStatus: {},
    activateAccount: vi.fn(), setUnifiedInbox: vi.fn(),
  });
  useFocusStore.setState({ endsAt: null });
  usePrivacyStore.setState({ enabled: false });
});
afterEach(() => { cleanup(); useViewStore.setState({ activeViewId: null }); });

const hide = key => useSettingsStore.setState({ sidebarHidden: { ...NONE_HIDDEN, [key]: true } });
const openMenu = () => {
  fireEvent.click(screen.getByRole('button', { name: t('sidebar.more') }));
  return screen.getByRole('menu');
};
const startEditing = () => {
  fireEvent.click(within(openMenu()).getByRole('menuitem', { name: t('sidebar.customize.open') }));
  return screen.getByTestId('sidebar-edit-bar');
};
const follows = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING);

describe('Sidebar customization', () => {
  it('shows every shortcut and the footer by default', () => {
    render(<Sidebar />);
    for (const id of ['sidebar-scheduled-btn', 'open-insights', 'open-notes', 'open-contacts', 'focus-button']) {
      expect(screen.getByTestId(id), id).toBeTruthy();
    }
    expect(screen.getByRole('region', { name: t('views.section') })).toBeTruthy();
    expect(screen.getByRole('button', { name: t('sidebar.reportABug') })).toBeTruthy();
    expect(screen.queryByTestId('sidebar-edit-bar')).toBeNull();
  });

  it('hides a hidden shortcut in the wide sidebar and on the collapsed rail', () => {
    for (const key of ['notes', 'contacts', 'scheduled', 'insights']) {
      hide(key);
      useSettingsStore.setState({ sidebarCollapsed: false });
      const { unmount } = render(<Sidebar />);
      const ids = { notes: 'open-notes', contacts: 'open-contacts', scheduled: 'sidebar-scheduled-btn', insights: 'open-insights' };
      expect(screen.queryByTestId(ids[key]), key).toBeNull();
      unmount();
      useSettingsStore.setState({ sidebarCollapsed: true });
      render(<Sidebar />);
      const railIds = { ...ids, scheduled: 'sidebar-scheduled-btn-collapsed' };
      expect(screen.queryByTestId(railIds[key]), `${key} collapsed`).toBeNull();
      cleanup();
    }
  });

  it('hides the Views section but keeps Notes to Self and Contacts', () => {
    hide('views');
    render(<Sidebar />);
    expect(screen.queryByRole('region', { name: t('views.section') })).toBeNull();
    expect(screen.getByTestId('open-notes')).toBeTruthy();
    expect(screen.getByTestId('open-contacts')).toBeTruthy();
  });

  it('puts the shortcuts below the accounts when asked', () => {
    useSettingsStore.setState({ sidebarShortcutsAt: 'bottom' });
    render(<Sidebar />);
    const list = screen.getByTestId('sidebar-account-list');
    expect(follows(screen.getByTestId('open-notes'), list)).toBe(true);
    expect(follows(screen.getByTestId('sidebar-scheduled-btn'), list)).toBe(true);
  });

  it('with the bottom bar hidden, moves its links into the more menu', () => {
    useSettingsStore.setState({ sidebarFooter: false });
    render(<Sidebar />);
    expect(screen.queryByTestId('focus-button')).toBeNull();
    expect(screen.queryByRole('button', { name: t('sidebar.reportABug') })).toBeNull();
    const menu = openMenu();
    for (const label of [t('sidebar.reportABug'), t('sidebar.referAFriend'), t('bugReport.joinDiscord'), t('bugReport.followX'), t('sidebar.menu.startFocus')]) {
      expect(within(menu).getByRole('menuitem', { name: label }), label).toBeTruthy();
    }
  });

  it('offers only Customize in the menu while the bottom bar is shown', () => {
    render(<Sidebar />);
    const menu = openMenu();
    expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual([t('sidebar.customize.open')]);
  });

  it('still shows a running focus session and privacy mode with the bottom bar hidden', () => {
    useSettingsStore.setState({ sidebarFooter: false });
    const { rerender } = render(<Sidebar />);
    expect(screen.queryByTestId('sidebar-status-chips')).toBeNull();
    useFocusStore.setState({ endsAt: Date.now() + 60_000 });
    usePrivacyStore.setState({ enabled: true });
    rerender(<Sidebar />);
    const chips = screen.getByTestId('sidebar-status-chips');
    expect(within(chips).getByTestId('sidebar-chip-focus')).toBeTruthy();
    expect(within(chips).getByTestId('privacy-button')).toBeTruthy();
  });

  it('edits in place: arrows reorder, eyes hide, Done closes', () => {
    render(<Sidebar />);
    const bar = startEditing();
    expect(screen.queryByRole('button', { name: t('sidebar.compose') })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.customize.moveUp', { name: 'Personal' }) }));
    expect(useSettingsStore.getState().accountOrder).toEqual(['personal', 'studio', 'hidden']);
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.customize.hide', { name: t('notes.title') }) }));
    expect(useSettingsStore.getState().sidebarHidden.notes).toBe(true);
    // Still listed while editing, so it can be shown again.
    expect(screen.getByRole('button', { name: t('sidebar.customize.show', { name: t('notes.title') }) })).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: t('sidebar.customize.below') }));
    expect(useSettingsStore.getState().sidebarShortcutsAt).toBe('bottom');
    fireEvent.click(screen.getByRole('button', { name: t('sidebar.customize.hide', { name: t('sidebar.customize.bottomBar') }) }));
    expect(useSettingsStore.getState().sidebarFooter).toBe(false);
    fireEvent.click(within(bar).getByRole('button', { name: t('common.done') }));
    expect(screen.queryByTestId('sidebar-edit-bar')).toBeNull();
    expect(screen.queryByTestId('open-notes')).toBeNull();
    expect(screen.getByRole('button', { name: t('sidebar.compose') })).toBeTruthy();
  });

  it('keeps live state on screen while editing hides the bottom bar', () => {
    useFocusStore.setState({ endsAt: Date.now() + 60_000 });
    render(<Sidebar />);
    expect(screen.queryByTestId('sidebar-status-chips')).toBeNull();
    startEditing();
    expect(screen.queryByTestId('focus-button')).toBeNull();
    expect(within(screen.getByTestId('sidebar-status-chips')).getByTestId('sidebar-chip-focus')).toBeTruthy();
  });

  it('leaves an open view when Views is hidden, so a mail selection shows again', () => {
    useViewStore.setState({ activeViewId: 'v1' });
    const { rerender } = render(<Sidebar />);
    hide('views');
    rerender(<Sidebar />);
    expect(useViewStore.getState().activeViewId).toBeNull();
  });

  it('leaves edit mode on Escape', () => {
    render(<Sidebar />);
    startEditing();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByTestId('sidebar-edit-bar')).toBeNull();
  });

  it('opens Customize from a right click on the empty sidebar', () => {
    render(<Sidebar />);
    const nav = screen.getByTestId('sidebar-account-list').closest('.sidebar-navigation-scroll');
    fireEvent.contextMenu(nav);
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: t('sidebar.customize.open') }));
    expect(screen.getByTestId('sidebar-edit-bar')).toBeTruthy();
  });

  it('opens Customize from the collapsed rail by expanding first', () => {
    useSettingsStore.setState({ sidebarCollapsed: true });
    render(<Sidebar />);
    startEditing();
    expect(useSettingsStore.getState().sidebarCollapsed).toBe(false);
  });
});
