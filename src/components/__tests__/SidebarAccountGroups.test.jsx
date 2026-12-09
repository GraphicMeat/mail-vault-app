// @vitest-environment jsdom
import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { usePrivacyStore } from '../../stores/privacyStore';
import { openFolder } from '../../services/workflows/loadSubtree';
import { getUnifiedFolder, putUnifiedFolder } from '../../services/workflows/unifiedFolderCache';
import { readFileSync } from 'node:fs';
import { t } from '../../i18n';
import { hashColor } from '../../utils/accountAvatar';
import '../../services/workflows/bindStoreActions';

vi.mock('../../services/workflows/loadSubtree', () => ({ openFolder: vi.fn() }));
vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  readLocalEmailIndex: async () => [],
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
}));
const accounts = [
  { id: 'a', name: 'Alice', email: 'alice@example.com' },
  { id: 'b', name: 'Bob', email: 'bob@example.com' },
  { id: 'c', name: 'Carol', email: 'carol@example.com' },
];
beforeEach(() => {
  useSettingsStore.setState({ sidebarAccounts: 'list', sidebarFolders: 'shared', sidebarCollapsed: false, sidebarStyle: 'list',
    sidebarBackupStatusLocation: 'avatar', accountGroups: { a: 'Personal', b: 'Work', c: 'Work' },
    accountOrder: [], hiddenAccounts: {}, accountColors: {}, displayNames: {}, unreadPerAccount: {}, collapsedAccountGroups: {},
    accountGroupColors: {}, accountGroupIcons: {}, sidebarGroupStyle: 'tinted', expandedFolders: {}, transferHoverEnabled: false, billingProfile: null });
  useMailStore.setState({ accounts, activeAccountId: 'a', activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null,
    mailboxes: [], emails: [], localEmails: [], connectionStatus: 'connected', connectionError: null,
    connectionErrorType: null, suspectEmptyServerData: null, loading: false, loadingMore: false,
    totalEmails: 0, viewMode: 'all', folderStatus: {} });
});
afterEach(() => { cleanup(); vi.useRealTimers(); usePrivacyStore.setState({ enabled: false }); vi.restoreAllMocks(); });

describe('sidebar account groups', () => {
  it('opens a group inbox and leaves All Inboxes unselected', async () => {
    const onOpenMail = vi.fn();
    const load = useMailStore.getState().loadUnifiedInbox;
    useMailStore.setState({ loadUnifiedInbox: vi.fn().mockResolvedValue() });
    render(<Sidebar onOpenMail={onOpenMail} />);
    fireEvent.click(within(screen.getByRole('group', { name: 'Work' })).getByRole('button', { name: 'Work inbox' }));
    await vi.waitFor(() => expect(useMailStore.getState().unifiedGroup).toBe('Work'));
    expect(onOpenMail).toHaveBeenCalled();
    expect(within(screen.getByRole('group', { name: 'Work' })).getByRole('button', { name: 'Work inbox' }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByTestId('all-inboxes-btn').hasAttribute('aria-current')).toBe(false);
    useMailStore.setState({ loadUnifiedInbox: load });
  });
  it('renders a group as ONE row: shared account-row box, fold + open inside it', async () => {
    const load = useMailStore.getState().loadUnifiedInbox;
    useMailStore.setState({ loadUnifiedInbox: vi.fn().mockResolvedValue() });
    render(<Sidebar />);
    const work = screen.getByRole('group', { name: 'Work' });
    const open = within(work).getByRole('button', { name: 'Work inbox' });
    const fold = within(work).getByRole('button', { name: 'Collapse Work' });
    const row = open.closest('.sidebar-account-row');
    expect(row).toBeTruthy();
    expect(row.contains(fold)).toBe(true);
    expect(row.parentElement).toBe(work);
    fireEvent.click(open);
    await vi.waitFor(() => expect(row.classList.contains('sidebar-account-selected')).toBe(true));
    useMailStore.setState({ loadUnifiedInbox: load });
  });
  it('highlights the group on the row, not on its two buttons', () => {
    const css = readFileSync('src/styles/sidebar-navigation.css', 'utf8');
    expect(css).not.toMatch(/\.sidebar-group-(open|toggle)[^{]*:hover/);
    expect(css).not.toMatch(/\.sidebar-group-open\[aria-current[^{]*\{[^}]*background/);
    expect(css).not.toMatch(/\.sidebar-group-header\s*\{/);
  });
  it('colours Insights like Scheduled: muted, full text on hover', () => {
    const css = readFileSync('src/styles/sidebar-navigation.css', 'utf8');
    expect(css).toMatch(/\.sidebar-insights-row:not\(\.sidebar-account-selected\)\s*\{[^}]*color:\s*var\(--mail-text-muted\)/);
    expect(css).toMatch(/\.sidebar-insights-row:not\(\.sidebar-account-selected\):hover\s*\{[^}]*color:\s*var\(--mail-text\)/);
  });
  it('folds, keeps unread sum, and restores the fold after remount', () => {
    useSettingsStore.setState({ unreadPerAccount: { b: 3, c: 4 } });
    const view = render(<Sidebar />);
    const work = () => screen.getByRole('group', { name: 'Work' });
    const toggle = () => within(work()).getByRole('button', { name: 'Collapse Work' });
    fireEvent.click(toggle());
    expect(within(work()).getByRole('button', { name: 'Expand Work' }).getAttribute('aria-expanded')).toBe('false');
    expect(work().textContent).toContain('7');
    expect(within(work()).queryByRole('button', { name: /^Bob/ })).toBeNull();
    view.unmount();
    render(<Sidebar />);
    expect(within(work()).getByRole('button', { name: 'Expand Work' })).toBeTruthy();
    fireEvent.click(within(work()).getByRole('button', { name: 'Expand Work' }));
    expect(within(work()).getByRole('button', { name: /^Bob/ })).toBeTruthy();
  });
  it('All Inboxes shows the unread sum of every shown account', () => {
    useSettingsStore.setState({ unreadPerAccount: { a: 2, b: 3, c: 4 }, hiddenAccounts: { c: true } });
    const view = render(<Sidebar />);
    expect(screen.getByTestId('all-inboxes-btn').querySelector('.sidebar-unread-count')?.textContent).toBe('5');
    view.unmount();
    useSettingsStore.setState({ sidebarCollapsed: true });
    const rail = render(<Sidebar />);
    expect(screen.getByTestId('all-inboxes-btn').textContent).toContain('5');
    rail.unmount();
    useSettingsStore.setState({ sidebarCollapsed: false, sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
    useMailStore.setState({ unifiedInbox: true, unifiedGroup: null });
    render(<Sidebar />);
    const top = screen.getByRole('button', { name: new RegExp(t('sidebar.switchAccount')) });
    expect(top.querySelector('.sidebar-unread-count')?.textContent).toBe('5');
  });
  it('the All Inboxes Inbox folder shows the unread sum while another folder is open', () => {
    useSettingsStore.setState({ unreadPerAccount: { a: 2, b: 3, c: 4 } });
    useMailStore.setState({ unifiedInbox: true, unifiedGroup: null, unifiedFolder: 'INBOX' });
    const view = render(<Sidebar />);
    const inboxRow = () => screen.getAllByText(t('sidebar.inbox')).map(el => el.closest('.sidebar-folder-row')).find(Boolean);
    expect(inboxRow().querySelector('[data-testid="folder-unseen"]')).toBeNull();
    view.unmount();
    useMailStore.setState({ unifiedFolder: t('list.sent') });
    render(<Sidebar />);
    expect(inboxRow().querySelector('[data-testid="folder-unseen"]')?.textContent).toBe('9');
  });
  it('shows the group unread sum only while folded', () => {
    useSettingsStore.setState({ unreadPerAccount: { b: 3, c: 4 } });
    render(<Sidebar />);
    const work = () => screen.getByRole('group', { name: 'Work' });
    const groupCount = () => work().querySelector('.sidebar-group-open .sidebar-unread-count');
    expect(groupCount()).toBeNull();
    fireEvent.click(within(work()).getByRole('button', { name: 'Collapse Work' }));
    expect(groupCount()?.textContent).toBe('7');
  });
  it('falls back to All Inboxes when the open group disappears', async () => {
    const load = useMailStore.getState().loadUnifiedInbox;
    useMailStore.setState({ unifiedInbox: true, unifiedGroup: 'Work', loadUnifiedInbox: vi.fn().mockResolvedValue() });
    render(<Sidebar />);
    act(() => useSettingsStore.setState({ accountGroups: { a: 'Personal' } }));
    await vi.waitFor(() => expect(useMailStore.getState().unifiedGroup).toBeNull());
    useMailStore.setState({ loadUnifiedInbox: load });
  });
  it('reloads an open group when an account moves out', async () => {
    const load = useMailStore.getState().loadUnifiedInbox;
    const reload = vi.fn().mockResolvedValue();
    useMailStore.setState({ unifiedInbox: true, unifiedGroup: 'Work', activeMailbox: 'UNIFIED',
      emails: [{ uid: 1, _accountId: 'c', _mailbox: 'INBOX', subject: 'Moved account' }], loadUnifiedInbox: reload });
    putUnifiedFolder('INBOX', [{ uid: 1, _accountId: 'c', _mailbox: 'INBOX' }]);
    render(<Sidebar />);
    act(() => useSettingsStore.setState({ accountGroups: { a: 'Personal', b: 'Work', c: 'Personal' } }));
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(getUnifiedFolder('INBOX')).toBeUndefined();
    expect(useMailStore.getState().emails.some(email => email._accountId === 'c')).toBe(false);
    expect(useMailStore.getState().unifiedGroup).toBe('Work');
    useMailStore.setState({ loadUnifiedInbox: load });
  });
  it('keeps a group named toString expanded and toggleable', () => {
    useSettingsStore.setState({ accountGroups: { a: 'toString', b: 'Work', c: 'Work' } });
    render(<Sidebar />);
    const group = () => screen.getByRole('group', { name: 'toString' });
    expect(within(group()).getByRole('button', { name: /^Alice/ })).toBeTruthy();
    fireEvent.click(within(group()).getByRole('button', { name: 'Collapse toString' }));
    expect(within(group()).queryByRole('button', { name: /^Alice/ })).toBeNull();
    fireEvent.click(within(group()).getByRole('button', { name: 'Expand toString' }));
    expect(within(group()).getByRole('button', { name: /^Alice/ })).toBeTruthy();
  });
  it('opens a folded group from the chooser and exposes matches during search', async () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate', collapsedAccountGroups: { Work: true } });
    const load = useMailStore.getState().loadUnifiedInbox;
    useMailStore.setState({ loadUnifiedInbox: vi.fn().mockResolvedValue() });
    render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: /Switch account/ }));
    const chooser = screen.getByRole('dialog', { name: 'Accounts' });
    expect(within(chooser).queryByRole('button', { name: /^Bob/ })).toBeNull();
    fireEvent.change(within(chooser).getByRole('searchbox'), { target: { value: 'bob' } });
    expect(within(chooser).getByRole('button', { name: /^Bob/ })).toBeTruthy();
    fireEvent.click(within(chooser).getByRole('button', { name: 'Work inbox' }));
    await vi.waitFor(() => expect(useMailStore.getState().unifiedGroup).toBe('Work'));
    expect(screen.queryByRole('dialog', { name: 'Accounts' })).toBeNull();
    useMailStore.setState({ loadUnifiedInbox: load });
  });
  it('opens a group from the rail while account avatars stay visible', async () => {
    useSettingsStore.setState({ sidebarCollapsed: true, collapsedAccountGroups: { Work: true } });
    const load = useMailStore.getState().loadUnifiedInbox;
    useMailStore.setState({ loadUnifiedInbox: vi.fn().mockResolvedValue() });
    render(<Sidebar />);
    const rail = document.querySelector('.sidebar-collapsed-accounts');
    expect(rail.querySelectorAll('button[aria-label*="@"]')).toHaveLength(3);
    fireEvent.click(within(rail).getByRole('button', { name: 'Work inbox' }));
    await vi.waitFor(() => expect(useMailStore.getState().unifiedGroup).toBe('Work'));
    expect(rail.querySelectorAll('button[aria-label*="@"]')).toHaveLength(3);
    useMailStore.setState({ loadUnifiedInbox: load });
  });
  it('renders named groups and keeps account order', () => {
    render(<Sidebar />);
    const personal = screen.getByRole('group', { name: 'Personal' });
    const work = screen.getByRole('group', { name: 'Work' });
    expect(within(personal).getByRole('button', { name: /^Alice/ })).toBeTruthy();
    expect([...work.querySelectorAll('.sidebar-account-open')].map(row => row.getAttribute('aria-label')))
      .toEqual(['Bob, bob@example.com', 'Carol, carol@example.com']);
    expect(within(screen.getByTestId('sidebar-account-list')).queryByRole('heading')).toBeNull();
  });
  it('puts ungrouped accounts first without a wrapper', () => {
    useSettingsStore.setState({ accountGroups: { b: 'Work' } });
    render(<Sidebar />);
    const list = screen.getByTestId('sidebar-account-list');
    expect(list.querySelector('[aria-label="Work"]').previousElementSibling.textContent).toContain('Carol');
    expect(list.querySelector('[aria-label="Work"]').textContent).toContain('Bob');
  });
  it('keeps the old row DOM when no groups exist', () => {
    useSettingsStore.setState({ accountGroups: {} });
    render(<Sidebar />);
    const list = screen.getByTestId('sidebar-account-list');
    expect(list.querySelector('.sidebar-group-label')).toBeNull();
    expect(list.querySelectorAll('[role="group"]')).toHaveLength(0);
    expect(list.querySelectorAll('.sidebar-account-open')).toHaveLength(3);
  });
  it('omits hidden accounts and their empty groups', () => {
    useSettingsStore.setState({ hiddenAccounts: { a: true } });
    render(<Sidebar />);
    expect(screen.queryByRole('group', { name: 'Personal' })).toBeNull();
    expect(screen.getByRole('group', { name: 'Work' })).toBeTruthy();
  });
  it('groups filtered chooser results', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
    render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: /Switch account/ }));
    const chooser = screen.getByRole('dialog', { name: 'Accounts' });
    fireEvent.change(within(chooser).getByRole('searchbox'), { target: { value: 'bob' } });
    expect(within(chooser).getByRole('group', { name: 'Work' })).toBeTruthy();
    expect(within(chooser).queryByRole('group', { name: 'Personal' })).toBeNull();
  });
  it('opens a grouped account and keeps its connection notice under its row', () => {
    vi.useFakeTimers();
    const onOpenAccounts = vi.fn();
    render(<Sidebar onOpenAccounts={onOpenAccounts} />);
    fireEvent.click(within(screen.getByRole('group', { name: 'Work' })).getByRole('button', { name: /^Bob/ }));
    expect(openFolder).toHaveBeenCalledWith('b', 'INBOX');
    act(() => useMailStore.setState({ activeAccountId: 'b', connectionStatus: 'error', connectionErrorType: 'passwordMissing' }));
    act(() => vi.advanceTimersByTime(3000));
    const work = screen.getByRole('group', { name: 'Work' });
    fireEvent.click(within(work).getByRole('button', { name: t('sidebar.enterPassword') }));
    expect(onOpenAccounts).toHaveBeenCalledWith('b', 'connection');
  });
  it('separates collapsed sections without changing account order', () => {
    useSettingsStore.setState({ sidebarCollapsed: true });
    render(<Sidebar />);
    const rail = document.querySelector('.sidebar-collapsed-accounts');
    expect(rail.querySelectorAll('.sidebar-collapsed-divider')).toHaveLength(1);
    expect([...rail.querySelectorAll('button[aria-label*="@"]')].map(row => row.getAttribute('aria-label')))
      .toEqual(['Alice, alice@example.com', 'Bob, bob@example.com', 'Carol, carol@example.com']);
  });
  it('masks group labels, accessible names, and divider titles in privacy mode', () => {
    vi.spyOn(usePrivacyStore.persist, 'hasHydrated').mockReturnValue(true);
    usePrivacyStore.setState({ enabled: true });
    const { rerender } = render(<Sidebar />);
    const list = screen.getByTestId('sidebar-account-list');
    expect(list.textContent).not.toContain('Personal');
    expect(list.textContent).not.toContain('Work');
    expect(list.querySelector('[role="group"][aria-label="Personal"]')).toBeNull();
    expect(list.querySelector('[role="group"][aria-label="Work"]')).toBeNull();
    useSettingsStore.setState({ sidebarCollapsed: true });
    rerender(<Sidebar />);
    const divider = document.querySelector('.sidebar-collapsed-divider');
    expect(divider).toBeTruthy();
    expect(divider.title).not.toBe('Work');
  });
  const rgb = hex => `rgb(${hex.slice(1).match(/../g).map(part => parseInt(part, 16)).join(', ')})`;
  const rowOf = name => within(screen.getByRole('group', { name })).getByRole('button', { name: `${name} inbox` }).closest('.sidebar-account-row');
  it('tinted (default): fold first, then the inbox glyph in the group colour', () => {
    useSettingsStore.setState({ accountGroupColors: { work: '#14b8a6' } });
    render(<Sidebar />);
    const row = rowOf('Work');
    expect(row.dataset.groupStyle).toBe('tinted');
    expect(row.firstElementChild.classList.contains('sidebar-fold-toggle')).toBe(true);
    const glyph = row.querySelector('.sidebar-group-open .sidebar-group-icon');
    expect(glyph.style.color).toBe(rgb('#14b8a6'));
    expect(row.querySelector('.sidebar-group-avatar')).toBeNull();
    expect(rowOf('Personal').querySelector('.sidebar-group-icon').style.color).toBe(rgb(hashColor('personal')));
  });
  it('bubble: fold first, then a bubble in the group colour', () => {
    useSettingsStore.setState({ sidebarGroupStyle: 'bubble', accountGroupColors: { work: '#14b8a6' } });
    render(<Sidebar />);
    const row = rowOf('Work');
    expect(row.firstElementChild.classList.contains('sidebar-fold-toggle')).toBe(true);
    expect(row.querySelector('.sidebar-group-open .sidebar-group-avatar').style.backgroundColor).toBe(rgb('#14b8a6'));
  });
  it('trailing: bubble leads the row, fold at its end after the folded count', () => {
    useSettingsStore.setState({ sidebarGroupStyle: 'trailing', unreadPerAccount: { b: 3, c: 4 } });
    render(<Sidebar />);
    fireEvent.click(within(screen.getByRole('group', { name: 'Work' })).getByRole('button', { name: 'Collapse Work' }));
    const row = rowOf('Work');
    expect(row.dataset.groupStyle).toBe('trailing');
    expect(row.firstElementChild.classList.contains('sidebar-group-open')).toBe(true);
    expect(row.lastElementChild.classList.contains('sidebar-fold-toggle')).toBe(true);
    expect(row.querySelector('.sidebar-group-open').firstElementChild.classList.contains('sidebar-group-avatar')).toBe(true);
    expect(row.querySelector('.sidebar-group-open .sidebar-unread-count')?.textContent).toBe('7');
  });
  it('colours a group named toString with its hashed colour', () => {
    useSettingsStore.setState({ accountGroups: { a: 'toString', b: 'Work', c: 'Work' } });
    render(<Sidebar />);
    expect(rowOf('toString').querySelector('.sidebar-group-icon').style.color).toBe(rgb(hashColor('tostring')));
  });
  it('a group icon replaces the glyph in the tinted row and the bubble', () => {
    useSettingsStore.setState({ accountGroupIcons: { work: '🏡' } });
    const { unmount } = render(<Sidebar />);
    expect(rowOf('Work').querySelector('.sidebar-group-icon').textContent).toBe('🏡');
    expect(rowOf('Work').querySelector('svg.sidebar-group-icon')).toBeNull();
    expect(rowOf('Personal').querySelector('svg.sidebar-group-icon')).toBeTruthy();
    unmount();
    useSettingsStore.setState({ sidebarGroupStyle: 'bubble' });
    render(<Sidebar />);
    expect(rowOf('Work').querySelector('.sidebar-group-avatar').textContent).toBe('🏡');
  });
  it('the group icon never leaks into privacy mode', () => {
    useSettingsStore.setState({ accountGroupIcons: { work: '🏡' } });
    usePrivacyStore.setState({ enabled: true });
    render(<Sidebar />);
    expect(document.body.textContent).not.toContain('🏡');
  });
  it('the rail chip wears the icon when the group has one', () => {
    useSettingsStore.setState({ sidebarCollapsed: true, accountGroupIcons: { work: '🏡' } });
    render(<Sidebar />);
    const rail = document.querySelector('.sidebar-collapsed-accounts');
    expect(within(rail).getByRole('button', { name: 'Work inbox' }).textContent).toContain('🏡');
  });
  it('the rail chip wears the group colour', () => {
    useSettingsStore.setState({ sidebarCollapsed: true, accountGroupColors: { work: '#14b8a6' } });
    render(<Sidebar />);
    const rail = document.querySelector('.sidebar-collapsed-accounts');
    expect(within(rail).getByRole('button', { name: 'Work inbox' }).style.backgroundColor).toBe(rgb('#14b8a6'));
  });
  it('lines the group chevron up with the account fold chevrons in both densities', () => {
    const css = readFileSync('src/styles/sidebar-navigation.css', 'utf8');
    expect(css).toMatch(/\.sidebar-account-fold-left > \.sidebar-fold-toggle \{ margin-left: 2px; \}/);
    expect(css).toMatch(/\.sidebar-group-row\[data-fold-side="left"\] > \.sidebar-fold-toggle \{ margin-left: 2px; \}/);
    expect(css).toMatch(/\.sidebar-account-fold-right > \.sidebar-fold-toggle \{ margin-right: 4px; \}/);
    expect(css).toMatch(/\.sidebar-group-row\[data-fold-side="right"\] > \.sidebar-fold-toggle \{ margin-right: 4px; \}/);
    expect(css).toMatch(/\.sidebar-unified-icon\s*\{[^}]*width:\s*var\(--sidebar-avatar-size[,)]/);
  });
});
