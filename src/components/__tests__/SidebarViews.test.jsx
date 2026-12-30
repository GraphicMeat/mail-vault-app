// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { create } from 'zustand';

vi.mock('lucide-react', () => {
  const icon = (name) => props => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, { get: (_t, name) => typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name)), has: () => true });
});
vi.mock('../../i18n/index.js', () => ({
  getLocale: () => 'en',
  t: key => key,
  useT: () => (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
}));

let useViewStoreMock;
function useViewStore(selector) { return useViewStoreMock(selector); }
useViewStore.getState = () => useViewStoreMock.getState();
useViewStore.setState = (...args) => useViewStoreMock.setState(...args);
vi.mock('../../stores/viewStore', async () => {
  const actual = await vi.importActual('../../stores/viewStore');
  return { useViewStore, viewLabel: actual.viewLabel, viewFolderLabel: actual.viewFolderLabel };
});
let useSettingsStoreMock;
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: Object.assign(selector => useSettingsStoreMock(selector), {
    getState: () => useSettingsStoreMock.getState(),
    setState: (...args) => useSettingsStoreMock.setState(...args),
  }),
}));

const { SidebarViews } = await import('../SidebarViews');

const STARRED = { id: 'builtin-starred', name: '', icon: 'star', position: 0, builtin: 'starred', def: {} };
const MINE = { id: 'v1', name: 'Receipts', icon: 'tag', position: 1, builtin: null, def: {} };

beforeEach(() => {
  useViewStoreMock = create(() => ({
    views: [STARRED, MINE],
    counts: { 'builtin-starred': 4 },
    activeViewId: null,
    unavailableReason: null,
    pendingNew: false,
    openView: vi.fn(async () => true),
    closeView: vi.fn(),
  }));
  useSettingsStoreMock = create(set => ({
    viewsSectionCollapsed: false,
    toggleViewsSection: () => set(state => ({ viewsSectionCollapsed: !state.viewsSectionCollapsed })),
  }));
});
afterEach(cleanup);

describe('the Views section', () => {
  it('names a starter by its builtin id and a saved view by its name', () => {
    render(<SidebarViews />);
    expect(screen.getByText('views.builtin.starred')).toBeTruthy();
    expect(screen.getByText('Receipts')).toBeTruthy();
  });

  it('renders a saved emoji icon in the sidebar', () => {
    useViewStoreMock.setState({ views: [{ ...MINE, icon: 'emoji:🧑🏽‍💻' }] });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-row-v1').textContent).toContain('🧑🏽‍💻');
  });

  it('shows the count the daemon gave, and nothing where there is none', () => {
    useSettingsStoreMock.setState({ viewCountMode: 'total' });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-count-builtin-starred').textContent).toBe('4');
    expect(screen.queryByTestId('view-count-v1')).toBeNull();
  });

  it('opens the view that was clicked at its Inbox', () => {
    render(<SidebarViews />);
    fireEvent.click(screen.getByTestId('view-row-v1'));
    expect(useViewStoreMock.getState().openView).toHaveBeenCalledWith(MINE, { inbox: true });
  });

  it('marks the open view', () => {
    useViewStoreMock.setState({ activeViewId: 'v1' });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-row-v1').getAttribute('aria-current')).toBe('true');
  });

  it('says when the index could not answer instead of showing an empty view', () => {
    useViewStoreMock.setState({ activeViewId: 'v1', unavailableReason: 'building' });
    render(<SidebarViews />);
    expect(screen.getByTestId('views-unavailable').textContent).toContain('views.unavailable.building');
  });

  /// The collapsed rail is its own render: a section that only exists in the
  /// wide sidebar silently vanishes when someone narrows it.
  it('still shows every view when the sidebar is collapsed', () => {
    render(<SidebarViews collapsed />);
    expect(screen.getByTestId('view-row-builtin-starred')).toBeTruthy();
    expect(screen.getByTestId('view-row-v1')).toBeTruthy();
    expect(screen.queryByText('Receipts')).toBeNull();
  });

  /// A view is edited on the Views page in Settings, never from its row: a
  /// pencil at the end of every row was one more target in a list that is only
  /// for opening things, so the row is the only control each view gets.
  it('gives a row no edit control, wide or collapsed', () => {
    const { unmount } = render(<SidebarViews onOpenSettings={vi.fn()} />);
    expect(screen.queryByTestId('view-edit-v1')).toBeNull();
    // Rows have no edit action; the shared Edit button sits beside +.
    expect(screen.getAllByRole('button').map(b => b.dataset.testid).sort())
      .toEqual(['open-contacts', 'open-notes', 'view-edit', 'view-new', 'view-row-builtin-starred', 'view-row-v1', 'views-fold']);
    unmount();
    render(<SidebarViews collapsed onOpenSettings={vi.fn()} />);
    expect(screen.queryByTestId('view-edit-v1')).toBeNull();
    // The two views, and the fixed Notes to Self and Contacts entries above them.
    expect(screen.getAllByRole('button')).toHaveLength(4);
  });

  /// The + is the accounts + : it makes one, rather than only showing the
  /// place where one could be made.
  it('asks the Views page for a new view', () => {
    const onOpenSettings = vi.fn();
    render(<SidebarViews onOpenSettings={onOpenSettings} />);
    fireEvent.click(screen.getByTestId('view-new'));
    expect(useViewStoreMock.getState().pendingNew).toBe(true);
    expect(onOpenSettings).toHaveBeenCalledWith('views');
  });

  it('opens Views settings from Edit without starting a new view', () => {
    const onOpenSettings = vi.fn();
    render(<SidebarViews onOpenSettings={onOpenSettings} />);
    const controls = screen.getAllByRole('button').map(button => button.dataset.testid);
    expect(controls.indexOf('view-edit')).toBeLessThan(controls.indexOf('view-new'));
    fireEvent.click(screen.getByTestId('view-edit'));
    expect(onOpenSettings).toHaveBeenCalledWith('views');
    expect(useViewStoreMock.getState().pendingNew).toBe(false);
  });

  it('folds the list away and keeps the heading', () => {
    render(<SidebarViews />);
    fireEvent.click(screen.getByTestId('views-fold'));
    expect(useSettingsStoreMock.getState().viewsSectionCollapsed).toBe(true);
  });

  it('shows no rows while folded', () => {
    useSettingsStoreMock.setState({ viewsSectionCollapsed: true });
    render(<SidebarViews />);
    expect(screen.queryByTestId('view-row-v1')).toBeNull();
    expect(screen.getByTestId('views-fold').getAttribute('aria-expanded')).toBe('false');
  });
});

describe('the Contacts entry', () => {
  it('opens the contacts view and marks itself while it is open', () => {
    const onOpenContacts = vi.fn();
    const { unmount } = render(<SidebarViews onOpenContacts={onOpenContacts} />);
    fireEvent.click(screen.getByTestId('open-contacts'));
    expect(onOpenContacts).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('open-contacts').getAttribute('aria-current')).toBeNull();
    unmount();
    render(<SidebarViews contactsOpen />);
    expect(screen.getByTestId('open-contacts').getAttribute('aria-current')).toBe('page');
  });
});

describe('the Notes to Self entry', () => {
  /// A fixed entry, not a saved view: it sits above the views, wide or
  /// collapsed, and stays when the list is folded or empty.
  it('sits above the saved views and opens the board', () => {
    const onOpenNotes = vi.fn();
    render(<SidebarViews onOpenNotes={onOpenNotes} />);
    const rows = [...document.querySelectorAll('[data-testid="open-notes"], [data-testid^="view-row-"]')].map(el => el.dataset.testid);
    expect(rows[0]).toBe('open-notes');
    expect(screen.getByTestId('open-notes').textContent).toContain('notes.title');
    fireEvent.click(screen.getByTestId('open-notes'));
    expect(onOpenNotes).toHaveBeenCalledTimes(1);
  });

  it('marks itself as the page on screen while the board is open', () => {
    const { unmount } = render(<SidebarViews />);
    expect(screen.getByTestId('open-notes').getAttribute('aria-current')).toBeNull();
    unmount();
    render(<SidebarViews notesOpen />);
    expect(screen.getByTestId('open-notes').getAttribute('aria-current')).toBe('page');
  });

  /// Notes to Self is the one selection on screen: the view open behind it
  /// loses its highlight, wide or collapsed.
  it('leaves no view marked while the board is open', () => {
    useViewStoreMock.setState({ activeViewId: 'v1', unavailableReason: 'building' });
    const { unmount } = render(<SidebarViews notesOpen />);
    expect(screen.getByTestId('view-row-v1').getAttribute('aria-current')).toBeNull();
    expect(screen.getByTestId('view-row-v1').className).not.toContain('is-active');
    expect(screen.queryByTestId('views-unavailable')).toBeNull();
    unmount();
    render(<SidebarViews collapsed notesOpen />);
    expect(screen.getByTestId('view-row-v1').getAttribute('aria-current')).toBeNull();
  });

  /// The way out of the board is the same one every mail entry takes. The
  /// view that was open behind it opens again rather than toggling off.
  it.each([
    ['the view that was open behind it', 'v1'],
    ['another view', null],
  ])('leaves the board for %s', (_label, activeViewId) => {
    useViewStoreMock.setState({ activeViewId });
    const onOpenMail = vi.fn();
    render(<SidebarViews notesOpen onOpenMail={onOpenMail} />);
    fireEvent.click(screen.getByTestId('view-row-v1'));
    expect(onOpenMail).toHaveBeenCalledOnce();
    // The store keeps the folder of a view already open behind the board.
    expect(useViewStoreMock.getState().openView).toHaveBeenCalledWith(MINE, { inbox: true });
    expect(useViewStoreMock.getState().closeView).not.toHaveBeenCalled();
  });

  it('stays when the views are folded away or there are none, collapsed too', () => {
    useSettingsStoreMock.setState({ viewsSectionCollapsed: true });
    const { unmount } = render(<SidebarViews />);
    expect(screen.getByTestId('open-notes')).toBeTruthy();
    unmount();
    useViewStoreMock.setState({ views: [] });
    render(<SidebarViews collapsed />);
    expect(screen.getByTestId('open-notes').getAttribute('aria-label')).toBe('notes.title');
  });
});

describe('the folders under the open view', () => {
  const FOLDERS = [
    { key: 'inbox', role: 'inbox', name: 'INBOX', count: 5, targets: {} },
    { key: 'sent', role: 'sent', name: 'Sent Items', count: 0, targets: {} },
    { key: 'box:Projects', name: 'Projects', count: 2, targets: {} },
  ];
  beforeEach(() => {
    useViewStoreMock.setState({ viewFolders: FOLDERS, activeFolderKey: null, openViewFolder: vi.fn(async () => true) });
    useSettingsStoreMock.setState({ viewCountMode: 'total', viewFolderMode: 'all' });
  });

  it('lists the folders below the open view only, and none it finds nothing in', () => {
    useViewStoreMock.setState({ activeViewId: 'v1' });
    render(<SidebarViews />);
    const list = screen.getByTestId('view-folders-v1');
    expect(list.textContent).toContain('sidebar.inbox');
    expect(list.textContent).toContain('Projects');
    expect(screen.queryByTestId('view-folder-sent')).toBeNull();
    expect(screen.getByTestId('view-folder-inbox').textContent).toContain('5');
    expect(screen.queryByTestId('view-folders-builtin-starred')).toBeNull();
    // Right below its own row.
    expect(screen.getByTestId('view-row-v1').nextElementSibling).toBe(list);
  });

  it('shows no folders with no view open, on a full page, or in the rail', () => {
    const { unmount } = render(<SidebarViews />);
    expect(screen.queryByTestId('view-folder-inbox')).toBeNull();
    unmount();
    useViewStoreMock.setState({ activeViewId: 'v1' });
    const page = render(<SidebarViews notesOpen />);
    expect(screen.queryByTestId('view-folder-inbox')).toBeNull();
    page.unmount();
    render(<SidebarViews collapsed />);
    expect(screen.queryByTestId('view-folder-inbox')).toBeNull();
  });

  it('draws each folder with the sidebar glyph and its folder icon colour', () => {
    useViewStoreMock.setState({ activeViewId: 'v1', viewFolders: [
      ...FOLDERS,
      { key: 'junk', role: 'junk', name: 'Spam', count: 1, targets: { a: '[Gmail]/Spam' } },
      { key: 'box:Clients', name: 'Clients', count: 1, targets: { a: 'Clients' } },
    ] });
    useSettingsStoreMock.setState({ folderIconStyle: 'colorful', folderIconColors: { 'a|Clients': '#ec4899' } });
    const { unmount } = render(<SidebarViews />);
    const icon = key => screen.getByTestId(`view-folder-${key}`).querySelector('[data-icon]');
    expect(icon('inbox').getAttribute('data-icon')).toBe('Inbox');
    expect(icon('inbox').style.color).toBe('rgb(59, 130, 246)');
    expect(icon('junk').getAttribute('data-icon')).toBe('Trash2');
    expect(icon('junk').style.color).toBe('rgb(245, 158, 11)');
    expect(icon('box:Projects').style.color).toBe('rgb(20, 184, 166)');
    expect(icon('box:Clients').style.color).toBe('rgb(236, 72, 153)');
    unmount();
    useSettingsStoreMock.setState({ folderIconStyle: 'theme', folderIconColors: {} });
    render(<SidebarViews />);
    expect(icon('inbox').getAttribute('style')).toContain('var(--mail-accent-text)');
  });

  it('opens the folder that was clicked, and marks it instead of the view', () => {
    useViewStoreMock.setState({ activeViewId: 'v1' });
    const onOpenMail = vi.fn();
    const { rerender } = render(<SidebarViews onOpenMail={onOpenMail} />);
    fireEvent.click(screen.getByTestId('view-folder-box:Projects'));
    expect(useViewStoreMock.getState().openViewFolder).toHaveBeenCalledWith('box:Projects');
    expect(onOpenMail).toHaveBeenCalled();
    useViewStoreMock.setState({ activeFolderKey: 'box:Projects' });
    rerender(<SidebarViews onOpenMail={onOpenMail} />);
    expect(screen.getByTestId('view-folder-box:Projects').getAttribute('aria-current')).toBe('true');
    expect(screen.getByTestId('view-row-v1').getAttribute('aria-current')).toBeNull();
  });

  it('keeps the view marked in the rail while a folder of it is open', () => {
    useViewStoreMock.setState({ activeViewId: 'v1', activeFolderKey: 'inbox' });
    render(<SidebarViews collapsed />);
    expect(screen.getByTestId('view-row-v1').getAttribute('aria-current')).toBe('true');
  });

  it('the view title goes back to the whole view from a folder, and closes it from there', () => {
    useViewStoreMock.setState({ activeViewId: 'v1', activeFolderKey: 'inbox' });
    const { rerender } = render(<SidebarViews />);
    fireEvent.click(screen.getByTestId('view-row-v1'));
    expect(useViewStoreMock.getState().openView).toHaveBeenCalledWith(MINE, { folder: null });
    expect(useViewStoreMock.getState().closeView).not.toHaveBeenCalled();
    useViewStoreMock.setState({ activeFolderKey: null });
    rerender(<SidebarViews />);
    fireEvent.click(screen.getByTestId('view-row-v1'));
    expect(useViewStoreMock.getState().closeView).toHaveBeenCalledOnce();
  });
});


describe('view counts: unread, total or both', () => {
  beforeEach(() => {
    useViewStoreMock.setState({ counts: { 'builtin-starred': 45, v1: 7 }, unreadCounts: { 'builtin-starred': 3, v1: 0 } });
  });

  it('shows unread by default, in the accounts badge, and nothing at zero unread', () => {
    render(<SidebarViews />);
    const badge = screen.getByTestId('view-count-builtin-starred');
    expect(badge.textContent).toBe('3');
    expect(badge.className).toContain('sidebar-unread-count');
    expect(screen.queryByTestId('view-count-v1')).toBeNull();
  });

  it('caps the unread badge at 99+ like an account', () => {
    useViewStoreMock.setState({ unreadCounts: { 'builtin-starred': 120 } });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-count-builtin-starred').textContent).toBe('99+');
  });

  it('shows the total when set to total', () => {
    useSettingsStoreMock.setState({ viewCountMode: 'total' });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-count-builtin-starred').textContent).toBe('45');
    expect(screen.getByTestId('view-count-v1').textContent).toBe('7');
  });

  it('shows unread/total when set to both, and the total alone with nothing unread', () => {
    useSettingsStoreMock.setState({ viewCountMode: 'both' });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-count-builtin-starred').textContent).toBe('3/45');
    expect(screen.getByTestId('view-count-builtin-starred').className).toContain('sidebar-unread-count');
    expect(screen.getByTestId('view-count-v1').textContent).toBe('7');
    expect(screen.getByTestId('view-count-v1').className).not.toContain('sidebar-unread-count');
  });

  it('counts the folders under the open view the same way', () => {
    useViewStoreMock.setState({ activeViewId: 'v1', viewFolders: [
      { key: 'inbox', role: 'inbox', name: 'INBOX', count: 45, unread: 3, targets: {} },
      { key: 'box:Projects', name: 'Projects', count: 2, unread: 0, targets: {} },
    ] });
    useSettingsStoreMock.setState({ viewFolderMode: 'all' });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-folder-inbox').textContent).toContain('3');
    expect(screen.getByTestId('view-folder-inbox').textContent).not.toContain('45');
    expect(screen.getByTestId('view-folder-inbox').querySelector('.sidebar-unread-count')).toBeTruthy();
    expect(screen.getByTestId('view-folder-box:Projects').querySelector('.sidebar-unread-count')).toBeNull();
  });
});

describe('folding the folders under the open view', () => {
  const FOLDERS = [
    { key: 'inbox', role: 'inbox', name: 'INBOX', count: 5, unread: 1, targets: {} },
    { key: 'sent', role: 'sent', name: 'Sent Items', count: 3, unread: 0, targets: {} },
    { key: 'box:Projects', name: 'Projects', count: 2, unread: 0, targets: {} },
  ];
  beforeEach(() => {
    useViewStoreMock.setState({ activeViewId: 'v1', viewFolders: FOLDERS, activeFolderKey: null, openViewFolder: vi.fn(async () => true) });
    useSettingsStoreMock.setState({
      viewFoldersOpen: {},
      toggleViewFoldersOpen: id => useSettingsStoreMock.setState(state => ({ viewFoldersOpen: { ...state.viewFoldersOpen, [id]: !state.viewFoldersOpen[id] } })),
    });
  });

  it('folded by default: no folders, the view itself marked, and every folder once unfolded', () => {
    useViewStoreMock.setState({ activeFolderKey: 'inbox' });
    render(<SidebarViews />);
    expect(screen.queryByTestId('view-folders-v1')).toBeNull();
    expect(screen.queryByTestId('view-folder-inbox')).toBeNull();
    expect(screen.getByTestId('view-row-v1').getAttribute('aria-current')).toBe('true');
    const chevron = screen.getByTestId('view-folders-fold-v1');
    expect(chevron.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(chevron);
    expect(useSettingsStoreMock.getState().viewFoldersOpen.v1).toBe(true);
    expect(screen.getByTestId('view-folder-inbox').getAttribute('aria-current')).toBe('true');
    expect(screen.getByTestId('view-folder-sent')).toBeTruthy();
    expect(screen.getByTestId('view-folder-box:Projects')).toBeTruthy();
    expect(screen.getByTestId('view-row-v1').getAttribute('aria-current')).toBeNull();
    expect(screen.getByTestId('view-folders-fold-v1').getAttribute('aria-expanded')).toBe('true');
    // The chevron folds; it does not open or close the view.
    expect(useViewStoreMock.getState().closeView).not.toHaveBeenCalled();
    expect(useViewStoreMock.getState().openView).not.toHaveBeenCalled();
  });

  it('folded: the row marked from the Inbox goes to the whole view, and closes it from there', () => {
    useViewStoreMock.setState({ activeFolderKey: 'inbox' });
    const { rerender } = render(<SidebarViews />);
    fireEvent.click(screen.getByTestId('view-row-v1'));
    expect(useViewStoreMock.getState().openView).toHaveBeenCalledWith(MINE, { folder: null });
    expect(useViewStoreMock.getState().closeView).not.toHaveBeenCalled();
    useViewStoreMock.setState({ activeFolderKey: null });
    rerender(<SidebarViews />);
    fireEvent.click(screen.getByTestId('view-row-v1'));
    expect(useViewStoreMock.getState().closeView).toHaveBeenCalledOnce();
  });

  it('marks the view while its folders are still being asked for', () => {
    useViewStoreMock.setState({ activeFolderKey: 'inbox', viewFolders: [] });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-row-v1').getAttribute('aria-current')).toBe('true');
  });

  it('folded on another folder: still no folder rows, the view marked', () => {
    useViewStoreMock.setState({ activeFolderKey: 'box:Projects' });
    render(<SidebarViews />);
    expect(screen.queryByTestId('view-folder-box:Projects')).toBeNull();
    expect(screen.getByTestId('view-row-v1').getAttribute('aria-current')).toBe('true');
  });

  it('a view finding Inbox mail only still folds it away behind a chevron', () => {
    useViewStoreMock.setState({ viewFolders: FOLDERS.slice(0, 1), activeFolderKey: 'inbox' });
    render(<SidebarViews />);
    expect(screen.queryByTestId('view-folder-inbox')).toBeNull();
    expect(screen.getByTestId('view-folders-fold-v1')).toBeTruthy();
  });

  it('Inbox only: no chevron, nothing else, whatever was unfolded', () => {
    useSettingsStoreMock.setState({ viewFolderMode: 'inbox', viewFoldersOpen: { v1: true } });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-folder-inbox')).toBeTruthy();
    expect(screen.queryByTestId('view-folder-sent')).toBeNull();
    expect(screen.queryByTestId('view-folders-fold-v1')).toBeNull();
  });

  it('All folders: every folder, no chevron', () => {
    useSettingsStoreMock.setState({ viewFolderMode: 'all' });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-folder-sent')).toBeTruthy();
    expect(screen.getByTestId('view-folder-box:Projects')).toBeTruthy();
    expect(screen.queryByTestId('view-folders-fold-v1')).toBeNull();
  });

  it('the open view is one row, its chevron inside: the whole row is marked, as a group row is', () => {
    useViewStoreMock.setState({ activeFolderKey: null });
    render(<SidebarViews />);
    const line = screen.getByTestId('view-row-v1').parentElement;
    expect(line.classList.contains('sidebar-view-line')).toBe(true);
    expect(line.contains(screen.getByTestId('view-folders-fold-v1'))).toBe(true);
    expect(line.classList.contains('is-active')).toBe(true);
  });

  it('the row is not marked while one of its folders is the selection', () => {
    useSettingsStoreMock.setState({ viewFoldersOpen: { v1: true } });
    useViewStoreMock.setState({ activeFolderKey: 'box:Projects' });
    render(<SidebarViews />);
    expect(screen.getByTestId('view-row-v1').parentElement.classList.contains('is-active')).toBe(false);
  });

  it('a view with no Inbox keeps its chevron so its folders stay reachable', () => {
    useViewStoreMock.setState({ viewFolders: FOLDERS.slice(1) });
    render(<SidebarViews />);
    expect(screen.queryByTestId('view-folder-sent')).toBeNull();
    expect(screen.getByTestId('view-folders-fold-v1')).toBeTruthy();
  });
});
