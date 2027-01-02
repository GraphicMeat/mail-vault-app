// @vitest-environment jsdom
import React from 'react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { FolderTabs } from '../FolderTabs';
import { FolderOps } from '../sidebar/FolderOps';
import { useFolderOpsStore } from '../../stores/folderOpsStore';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useSearchStore } from '../../stores/searchStore';
import { useViewStore } from '../../stores/viewStore';
import { openFolder } from '../../services/workflows/loadSubtree';
import { t } from '../../i18n';
import '../../services/workflows/bindStoreActions';

vi.mock('../../services/workflows/loadSubtree', () => ({ openFolder: vi.fn() }));

const mailboxes = [
  { name: 'INBOX', path: 'INBOX', delimiter: '/' },
  { name: 'Clients', path: 'Clients', delimiter: '/' },
  { name: 'Sent', path: 'Sent', delimiter: '/', specialUse: '\\Sent' },
  { name: 'Drafts', path: 'Drafts', delimiter: '/', specialUse: '\\Drafts' },
  { name: 'Invoices', path: 'Invoices', delimiter: '/' },
  { name: 'Archive', path: 'Archive', delimiter: '/', specialUse: '\\Archive' },
];
const accounts = [{ id: 'studio', name: 'Studio', email: 'studio@example.com' }];
const chips = () => within(screen.getByRole('navigation', { name: t('sidebar.folderTabs') })).getAllByRole('button')
  .filter(button => button.getAttribute('aria-label') !== t('sidebar.allFolders'));
const chipNames = () => chips().map(button => button.textContent.replace(/\s+/g, ' ').trim());
const overflow = () => screen.getByRole('button', { name: t('sidebar.allFolders') });

beforeEach(() => {
  vi.clearAllMocks();
  useSettingsStore.setState({
    sidebarAccounts: 'list', sidebarFolders: 'tabs', pinnedFolders: { studio: ['Clients'] }, expandedFolders: {},
    hiddenAccounts: {}, unreadPerAccount: {}, accountGroups: {}, folderIconStyle: 'colored',
  });
  useSearchStore.setState({ searchActive: false });
  useFolderOpsStore.setState({ menu: null, nameDialog: null, moveDialog: null, confirmDelete: null });
  useViewStore.setState({ activeViewId: null });
  useMailStore.setState({
    accounts, activeAccountId: 'studio', activeMailbox: 'Invoices', mailboxes, localFolders: {}, unifiedInbox: false,
    unifiedGroup: null, unifiedFolder: 'INBOX', viewMode: 'all',
    folderStatus: { studio: { INBOX: { unseen: 9 }, Clients: { unseen: 3 }, Invoices: { unseen: 5 } } },
    switchUnifiedFolder: vi.fn(),
  });
});
afterEach(() => cleanup());

describe('FolderTabs chip icons', () => {
  const icon = chip => chip.querySelector('svg:not([data-testid="folder-pin"])');

  it('draws a hidden folder icon on every account chip', () => {
    render(<FolderTabs />);
    for (const chip of chips()) {
      expect(icon(chip), chip.textContent).toBeTruthy();
      expect(icon(chip).getAttribute('aria-hidden')).toBe('true');
    }
  });

  it('colours a chip with the folder colour picked in settings', () => {
    useSettingsStore.setState({ folderIconStyle: 'colorful', folderIconColors: { 'studio|Clients': '#ec4899' } });
    render(<FolderTabs />);
    const clients = chips().find(b => b.textContent.includes('Clients'));
    expect(icon(clients).style.color).toBe('rgb(236, 72, 153)');
  });

  it('uses the accent colour for every chip in the theme style', () => {
    useSettingsStore.setState({ folderIconStyle: 'theme', folderIconColors: {} });
    render(<FolderTabs />);
    for (const chip of chips()) expect(icon(chip).style.color).toBe('var(--mail-accent-text)');
  });

  it('draws the unified icon with the role colour on All Inboxes chips', () => {
    useSettingsStore.setState({ folderIconStyle: 'colorful' });
    useMailStore.setState({ unifiedInbox: true });
    render(<FolderTabs />);
    const all = chips();
    expect(all.length).toBeGreaterThan(0);
    for (const chip of all) expect(icon(chip)).toBeTruthy();
    expect(icon(all[0]).style.color).toBe('rgb(59, 130, 246)');
  });
});

describe('FolderTabs', () => {
  it('renders inbox, pins, system folders with counts', () => {
    render(<FolderTabs />);
    expect(chipNames()).toEqual([`${t('sidebar.inbox')} 9`, 'Clients 3', 'Sent', 'Drafts', 'Archive', 'Invoices']);
    expect(within(chips()[1]).getByTestId('folder-pin')).toBeTruthy();
  });

  it('keeps the open folder as a marked chip even when no rule picks it', () => {
    render(<FolderTabs />);
    const open = chips().find(button => button.textContent.includes('Invoices'));
    expect(open.getAttribute('aria-current')).toBe('true');
    expect(chips().filter(button => button.getAttribute('aria-current') === 'true')).toHaveLength(1);
  });

  it('names the parent of chips that would read the same', () => {
    useSettingsStore.setState({ pinnedFolders: { studio: ['A/Done', 'B/Done'] } });
    useMailStore.setState({ activeMailbox: 'INBOX', mailboxes: [...mailboxes, { name: 'Done', path: 'A/Done', delimiter: '/' }, { name: 'Done', path: 'B/Done', delimiter: '/' }] });
    render(<FolderTabs />);
    expect(chipNames().slice(1, 3)).toEqual(['A › Done', 'B › Done']);
  });

  it('click switches folder', () => {
    render(<FolderTabs />);
    fireEvent.click(chips()[1]);
    expect(openFolder).toHaveBeenCalledWith('studio', 'Clients');
  });

  it('overflow menu opens full tree and closes', async () => {
    render(<FolderTabs />);
    expect(overflow().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(overflow());
    const panel = screen.getByRole('dialog', { name: t('sidebar.allFolders') });
    expect(overflow().getAttribute('aria-expanded')).toBe('true');
    for (const path of ['INBOX', 'Clients', 'Sent', 'Drafts', 'Invoices', 'Archive']) {
      expect(panel.querySelector(`[data-testid="folder-row"][data-path="${path}"]`), path).toBeTruthy();
    }
    expect(within(panel).queryByRole('group', { name: t('sidebar.mailSource') })).toBeNull();
    const gone = () => waitFor(() => expect(screen.queryByRole('dialog', { name: t('sidebar.allFolders') })).toBeNull());
    fireEvent.click(within(panel).getByRole('button', { name: t('sidebar.closeFolderList') }));
    await gone();
    expect(overflow().getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(overflow());
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await gone();

    fireEvent.click(overflow());
    const row = screen.getByRole('dialog', { name: t('sidebar.allFolders') }).querySelector('[data-path="Drafts"]');
    fireEvent.click(row);
    expect(openFolder).toHaveBeenCalledWith('studio', 'Drafts');
    await gone();
  });

  it('pins and unpins from a chip menu, and the row follows the pins', () => {
    render(<><FolderTabs /><FolderOps /></>);
    fireEvent.contextMenu(chips()[2], { clientX: 5, clientY: 5 });
    fireEvent.click(within(screen.getByTestId('folder-context-menu')).getByRole('menuitem', { name: t('sidebar.pinFolder') }));
    expect(useSettingsStore.getState().pinnedFolders).toEqual({ studio: ['Clients', 'Sent'] });
    expect(chipNames().slice(0, 3)).toEqual([`${t('sidebar.inbox')} 9`, 'Clients 3', 'Sent']);
    expect(within(chips()[2]).getByTestId('folder-pin')).toBeTruthy();
  });

  it('not rendered in other modes', () => {
    for (const sidebarFolders of ['shared', 'separate', 'nested', 'pinned', 'smart', 'tree']) {
      useSettingsStore.setState({ sidebarFolders });
      const view = render(<FolderTabs />);
      expect(view.container.firstChild, sidebarFolders).toBeNull();
      expect(screen.queryByRole('navigation', { name: t('sidebar.folderTabs') }), sidebarFolders).toBeNull();
      view.unmount();
    }
  });

  it('draws with the account switcher too', () => {
    useSettingsStore.setState({ sidebarAccounts: 'switcher' });
    render(<FolderTabs />);
    expect(chips().length).toBeGreaterThan(0);
  });

  it('stands down over search results, and over an open view shows none of the account folders', () => {
    useSearchStore.setState({ searchActive: true });
    const view = render(<FolderTabs />);
    expect(view.container.firstChild).toBeNull();
    view.unmount();
    useSearchStore.setState({ searchActive: false });
    useViewStore.setState({ activeViewId: 'v1', viewFolders: [] });
    render(<FolderTabs />);
    expect(screen.getByTestId('folder-tabs').querySelectorAll('button')).toHaveLength(0);
    useViewStore.setState({ activeViewId: null });
  });

  it('shows the unified folders in All Inboxes and switches them', () => {
    useMailStore.setState({ unifiedInbox: true, unifiedFolder: 'INBOX', accounts: [...accounts, { id: 'b', name: 'B', email: 'b@example.com' }] });
    render(<FolderTabs />);
    expect(chipNames()).toEqual([t('sidebar.inbox'), t('list.sent'), t('sidebar.drafts'), t('mobile.folder.junk'), t('settings.storage.trash'), t('common.archiveFolder')]);
    expect(chips()[0].getAttribute('aria-current')).toBe('true');
    expect(screen.queryByRole('button', { name: t('sidebar.allFolders') })).toBeNull();
    fireEvent.click(chips()[1]);
    expect(useMailStore.getState().switchUnifiedFolder).toHaveBeenCalledWith(t('list.sent'));
    expect(openFolder).not.toHaveBeenCalled();
  });

  it('a chip opens the full folder menu of the account on screen', () => {
    render(<><FolderTabs /><FolderOps /></>);
    fireEvent.contextMenu(chips()[1], { clientX: 5, clientY: 5 });
    const menu = screen.getByTestId('folder-context-menu');
    expect(within(menu).getByRole('menuitem', { name: t('sidebar.unpinFolder') })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: t('sidebar.newSubfolder') })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: t('sidebar.renameFolder') })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: t('sidebar.deleteFolder') })).toBeTruthy();
    fireEvent.click(within(menu).getByRole('menuitem', { name: t('sidebar.renameFolder') }));
    expect(useFolderOpsStore.getState().nameDialog).toEqual({ mode: 'rename', node: expect.objectContaining({ path: 'Clients' }) });
    expect(screen.getByRole('dialog', { name: t('sidebar.folderRenameTitle') })).toBeTruthy();
  });

  it('a folder in the all folders panel opens the full folder menu', () => {
    render(<><FolderTabs /><FolderOps /></>);
    fireEvent.click(overflow());
    const row = screen.getByRole('dialog', { name: t('sidebar.allFolders') }).querySelector('[data-testid="folder-row"][data-path="Invoices"]');
    fireEvent.contextMenu(row, { clientX: 5, clientY: 5 });
    expect(useFolderOpsStore.getState().menu).toEqual(expect.objectContaining({ node: expect.objectContaining({ path: 'Invoices' }), accountId: 'studio' }));
    const menu = screen.getByTestId('folder-context-menu');
    expect(within(menu).getByRole('menuitem', { name: t('sidebar.renameFolder') })).toBeTruthy();
  });

  // Left open under the dialog, the panel took the first click on Create or
  // Rename, and the first Escape.
  it.each([
    ['newSubfolder', 'nameDialog'], ['renameFolder', 'nameDialog'], ['moveFolder', 'moveDialog'],
  ])('the panel closes when its folder menu opens a dialog (%s)', async (item, dialog) => {
    render(<><FolderTabs /><FolderOps /></>);
    fireEvent.click(overflow());
    fireEvent.contextMenu(screen.getByRole('dialog', { name: t('sidebar.allFolders') }).querySelector('[data-path="Invoices"]'), { clientX: 5, clientY: 5 });
    fireEvent.click(within(screen.getByTestId('folder-context-menu')).getByRole('menuitem', { name: t(`sidebar.${item}`) }));
    expect(useFolderOpsStore.getState()[dialog]).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: t('sidebar.allFolders') })).toBeNull());
  });

  it('the all folders panel has a New folder button', async () => {
    render(<><FolderTabs /><FolderOps /></>);
    fireEvent.click(overflow());
    const panel = screen.getByRole('dialog', { name: t('sidebar.allFolders') });
    fireEvent.click(within(panel).getByRole('button', { name: t('sidebar.newFolder') }));
    expect(useFolderOpsStore.getState().nameDialog).toEqual({ mode: 'create', node: null });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: t('sidebar.allFolders') })).toBeNull());
    expect(screen.getByRole('dialog', { name: t('sidebar.folderCreateTitle') })).toBeTruthy();
  });
});

describe('FolderTabs over an open view', () => {
  const FOLDERS = [
    { key: 'inbox', role: 'inbox', name: 'INBOX', count: 5, unread: 2, targets: {} },
    { key: 'sent', role: 'sent', name: 'Sent', count: 0, targets: {} },
    { key: 'box:Projects', name: 'Projects', count: 3, unread: 1, targets: {} },
  ];
  beforeEach(() => {
    useViewStore.setState({ activeViewId: 'v1', viewFolders: FOLDERS, activeFolderKey: 'inbox', openViewFolder: vi.fn(async () => true) });
  });
  afterEach(() => useViewStore.setState({ activeViewId: null, viewFolders: [], activeFolderKey: null }));

  it('draws the view folders as chips, the way an inbox draws its folders', () => {
    render(<FolderTabs />);
    expect(chipNames()).toEqual([t('sidebar.inbox'), 'Projects 1']);
    expect(chips()[0].getAttribute('aria-current')).toBe('true');
    expect(screen.queryByRole('button', { name: t('sidebar.allFolders') })).toBeNull();
  });

  it('a chip opens that folder of the view', () => {
    const onOpenMail = vi.fn();
    render(<FolderTabs onOpenMail={onOpenMail} />);
    fireEvent.click(chips()[1]);
    expect(useViewStore.getState().openViewFolder).toHaveBeenCalledWith('box:Projects');
    expect(onOpenMail).toHaveBeenCalled();
  });

  it('draws nothing over a view outside tabs mode or while searching', () => {
    useSettingsStore.setState({ sidebarFolders: 'shared' });
    const { unmount } = render(<FolderTabs />);
    expect(screen.queryByTestId('folder-tabs')).toBeNull();
    unmount();
    useSettingsStore.setState({ sidebarFolders: 'tabs' });
    useSearchStore.setState({ searchActive: true });
    render(<FolderTabs />);
    expect(screen.queryByTestId('folder-tabs')).toBeNull();
  });
});
