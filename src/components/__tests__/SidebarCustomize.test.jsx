// @vitest-environment jsdom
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
const NONE_HIDDEN = { scheduled: false, insights: false, views: false, notes: false, contacts: false, allInboxes: false, links: false, progress: false };

beforeEach(() => {
  vi.clearAllMocks();
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list', sidebarBackupStatusLocation: 'avatar',
    displayNames: { studio: 'Design studio' }, hiddenAccounts: { hidden: true },
    accountOrder: [], accountColors: {}, unreadPerAccount: {},
    expandedFolders: {}, transferHoverEnabled: false, billingProfile: null,
    lastMailboxPerAccount: {}, accountGroups: {}, collapsedAccountGroups: {},
    sidebarHidden: { ...NONE_HIDDEN }, sidebarShortcutsAt: 'top', sidebarFooter: true, sidebarProgressAt: 'bottom',
  });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null,
    mailboxes, emails: [], localEmails: [], connectionStatus: 'connected',
    connectionError: null, connectionErrorType: null, suspectEmptyServerData: null,
    loading: false, loadingMore: false, totalEmails: 0, viewMode: 'all', folderStatus: {},
    activateAccount: vi.fn(), setUnifiedInbox: vi.fn(),
  });
  useMailStore.setState({ totalEmails: 0, cachedCount: 0 });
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

  const LINKS = [t('sidebar.reportABug'), t('sidebar.referAFriend'), t('bugReport.joinDiscord'), t('bugReport.followX')];

  it('with the bottom bar hidden, keeps its shown links in the sidebar and moves the rest into the more menu', () => {
    useSettingsStore.setState({ sidebarFooter: false });
    render(<Sidebar />);
    expect(screen.queryByTestId('focus-button')).toBeNull();
    for (const label of LINKS) expect(screen.getByRole('button', { name: label }), label).toBeTruthy();
    const menu = openMenu();
    expect(within(menu).getByRole('menuitem', { name: t('sidebar.menu.startFocus') })).toBeTruthy();
    for (const label of LINKS) expect(within(menu).queryByRole('menuitem', { name: label }), label).toBeNull();
  });

  it('with the bottom bar and the links hidden, lists the links in the more menu', () => {
    useSettingsStore.setState({ sidebarFooter: false, sidebarHidden: { ...NONE_HIDDEN, links: true } });
    render(<Sidebar />);
    for (const label of LINKS) expect(screen.queryByRole('button', { name: label }), label).toBeNull();
    const menu = openMenu();
    for (const label of LINKS) expect(within(menu).getByRole('menuitem', { name: label }), label).toBeTruthy();
  });

  it('with the bottom bar hidden, keeps the shown links on the collapsed rail', () => {
    useSettingsStore.setState({ sidebarFooter: false, sidebarCollapsed: true });
    render(<Sidebar />);
    expect(screen.getByTitle(t('sidebar.reportABug'))).toBeTruthy();
  });

  it('offers Customize and the fold commands, nothing of the bottom bar, while it is shown', () => {
    render(<Sidebar />);
    const menu = openMenu();
    expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual([t('sidebar.customize.open'), t('sidebar.foldAll'), t('sidebar.unfoldAll')]);
  });

  // Appearance lives in Settings: the sidebar has no light/dark switch, in the bar, on the rail or in More.
  it('has no appearance switch, with or without the bottom bar', () => {
    const names = [t('sidebar.switchLightMode'), t('sidebar.switchDarkMode')];
    const { unmount } = render(<Sidebar />);
    for (const name of names) expect(screen.queryByRole('button', { name }), name).toBeNull();
    unmount();
    useSettingsStore.setState({ sidebarFooter: false });
    const second = render(<Sidebar />);
    const menu = openMenu();
    for (const name of names) expect(within(menu).queryByRole('menuitem', { name }), name).toBeNull();
    second.unmount();
    useSettingsStore.setState({ sidebarFooter: true, sidebarCollapsed: true });
    render(<Sidebar />);
    for (const name of names) expect(screen.queryByTitle(name), name).toBeNull();
  });

  // An account row offers its address to copy: a right click, or a long press on a phone, opens
  // the menu, and the row's text is never selected by the press.
  it('offers Copy address on an account row', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<Sidebar />);
    const row = screen.getByRole('button', { name: /studio@example\.com/ });
    fireEvent.contextMenu(row);
    const menu = screen.getByRole('menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: t('contacts.action.copy') }));
    expect(writeText).toHaveBeenCalledWith('studio@example.com');
  });

  it('opens the copy menu on a long press', () => {
    vi.useFakeTimers();
    try {
      render(<Sidebar />);
      const row = screen.getByRole('button', { name: /studio@example\.com/ });
      fireEvent.pointerDown(row, { pointerId: 1, button: 0, isPrimary: true, clientX: 10, clientY: 10 });
      act(() => { vi.advanceTimersByTime(600); });
      expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: t('contacts.action.copy') })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  // Phone: a finger that lands on an account and scrolls the sidebar to see the folders. The scroll
  // fires on the scroller above the row, and the row itself hears no move, lift or cancel.
  it('does not open the copy menu when the press scrolls the sidebar', () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<Sidebar />);
      const row = screen.getByRole('button', { name: /studio@example\.com/ });
      fireEvent.pointerDown(row, { pointerId: 1, button: 0, isPrimary: true, clientX: 10, clientY: 10 });
      act(() => { vi.advanceTimersByTime(100); });
      fireEvent.scroll(container.querySelector('.sidebar-navigation-scroll'));
      act(() => { vi.advanceTimersByTime(600); });
      expect(screen.queryByTestId('account-row-menu')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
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

describe('Sidebar customization: All Inboxes, links, progress, groups', () => {
  const filling = () => {
    useMailStore.setState({ totalEmails: 100, cachedCount: 40 });
  };
  const footer = () => document.querySelector('.sidebar-footer');

  it('hides All Inboxes in the wide sidebar and on the collapsed rail', () => {
    hide('allInboxes');
    const { unmount } = render(<Sidebar />);
    expect(screen.queryByTestId('all-inboxes-btn')).toBeNull();
    unmount();
    useSettingsStore.setState({ sidebarCollapsed: true });
    render(<Sidebar />);
    expect(screen.queryByTestId('all-inboxes-btn')).toBeNull();
  });

  it('groups the four links in one bar without a version label', () => {
    render(<Sidebar />);
    const bar = footer().querySelector('.sidebar-footer-actions');
    for (const label of [t('sidebar.reportABug'), t('sidebar.referAFriend'), t('bugReport.joinDiscord'), t('bugReport.followX')]) {
      expect(within(bar).getByRole('button', { name: label })).toBeTruthy();
    }
    expect(footer().querySelector('.sidebar-version')).toBeNull();
  });

  it('can show the version independently of the bottom bar', () => {
    useSettingsStore.setState({ sidebarFooter: false, sidebarHidden: { version: false } });
    render(<Sidebar />);
    expect(footer().querySelector('.sidebar-version').textContent).toContain('MailVault');
    act(() => useSettingsStore.getState().setSidebarHidden('version', true));
    expect(footer().querySelector('.sidebar-version')).toBeNull();
  });

  it('hides the links but keeps the rest of the bottom bar, and lists them in the more menu', () => {
    hide('links');
    render(<Sidebar />);
    expect(screen.getByTestId('focus-button')).toBeTruthy();
    for (const label of [t('sidebar.reportABug'), t('sidebar.referAFriend'), t('bugReport.joinDiscord'), t('bugReport.followX')]) {
      expect(screen.queryByRole('button', { name: label }), label).toBeNull();
      expect(within(openMenu()).getByRole('menuitem', { name: label }), label).toBeTruthy();
      fireEvent.keyDown(document.body, { key: 'Escape' });
    }
  });

  it('hides the links on the collapsed rail', () => {
    hide('links');
    useSettingsStore.setState({ sidebarCollapsed: true });
    render(<Sidebar />);
    expect(screen.queryByTitle(t('sidebar.reportABug'))).toBeNull();
  });

  it('shows the download progress in the bottom bar by default', () => {
    filling();
    render(<Sidebar />);
    expect(within(footer()).getByRole('progressbar')).toBeTruthy();
    expect(screen.queryByTestId('sidebar-status-chips')).toBeNull();
  });

  it('hides the download progress everywhere', () => {
    filling();
    hide('progress');
    render(<Sidebar />);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(footer().querySelector('.sidebar-mail-count')).toBeNull();
  });

  it('moves the download progress to the top', () => {
    filling();
    useSettingsStore.setState({ sidebarProgressAt: 'top' });
    render(<Sidebar />);
    expect(within(footer()).queryByRole('progressbar')).toBeNull();
    expect(within(screen.getByTestId('sidebar-status-chips')).getByRole('progressbar')).toBeTruthy();
  });

  it('edit mode hides All Inboxes, the links and the progress, and moves the progress', () => {
    render(<Sidebar />);
    startEditing();
    fireEvent.click(screen.getByRole('radio', { name: t('sidebar.customize.progressTop') }));
    expect(useSettingsStore.getState().sidebarProgressAt).toBe('top');
    for (const [key, name] of [['allInboxes', t('sidebar.allInboxes')], ['links', t('sidebar.customize.links')], ['progress', t('sidebar.customize.progress')]]) {
      fireEvent.click(screen.getByRole('button', { name: t('sidebar.customize.hide', { name }) }));
      expect(useSettingsStore.getState().sidebarHidden[key], key).toBe(true);
    }
    // Nowhere to place a hidden progress bar.
    expect(screen.queryByRole('radio', { name: t('sidebar.customize.progressTop') })).toBeNull();
  });

  it('edit mode lists accounts inside their groups, and moves them within the group', () => {
    const four = [...accounts.slice(0, 2), { id: 'work', name: 'Work', email: 'work@example.com' }, { id: 'side', name: 'Side', email: 'side@example.com' }];
    useMailStore.setState({ accounts: four });
    useSettingsStore.setState({ hiddenAccounts: {}, accountGroups: { studio: 'Clients', work: 'Clients' }, collapsedAccountGroups: { Clients: true } });
    render(<Sidebar />);
    startEditing();
    const panel = screen.getByTestId('sidebar-edit-panel');
    const group = within(panel).getByRole('group', { name: 'Clients' });
    expect(within(group).getByText('Design studio')).toBeTruthy();
    expect(within(group).getByText('Work')).toBeTruthy();
    expect(within(group).queryByText('Personal')).toBeNull();
    // Last in its group: nowhere further down inside it, though another account follows in the sidebar.
    expect(within(group).getByRole('button', { name: t('sidebar.customize.moveDown', { name: 'Work' }) }).disabled).toBe(true);
    fireEvent.click(within(group).getByRole('button', { name: t('sidebar.customize.moveUp', { name: 'Work' }) }));
    const order = useSettingsStore.getState().accountOrder;
    expect(order.indexOf('work')).toBeLessThan(order.indexOf('studio'));
  });
});
