// @vitest-environment jsdom

// Task 10 added a second destructive action (Delete everywhere) alongside
// the existing Delete (server-only). Both share one confirmation popover —
// these tests cover that the popover shows different copy and fires a
// different store action depending on which button was clicked, tracked via
// `deleteMode` rather than the old boolean `showDeleteConfirm`.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { create } from 'zustand';
import { t as tr } from '../../i18n/index.js';

vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  // Every icon resolves. A hand-listed set breaks the moment a shared
  // primitive (ui/Button pulls in Loader, ui/Dialog pulls in X) imports one
  // more glyph — vitest then fails the whole file with "No export defined".
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});

vi.mock('framer-motion', () => ({
  // forwardRef, like the real motion.div: ui/Dialog puts its focus-trap ref on
  // the panel, and a plain function component swallows it — the trap and the
  // Escape handler then never arm, silently.
  //
  // What this double does NOT cover: it also spreads `initial`/`animate`/`exit`
  // onto a plain div, so they become DOM attributes. A spec asserting a visual
  // state under this mock is asserting an attribute and believing it is the
  // animation — jsdom runs no CSS and framer's transforms never happen. Assert
  // attributes and structure here; anything about how it MOVES belongs in a
  // spec that does not mock framer-motion at all.
  motion: new Proxy({}, {
    get: () => React.forwardRef(({ children, ...props }, ref) =>
      React.createElement('div', { ...props, ref }, children)),
  }),
  AnimatePresence: ({ children }) => children,
}));

vi.mock('../MoveToFolderDropdown', () => ({
  MoveToFolderDropdown: () => React.createElement('div', { 'data-testid': 'move-dropdown' }),
}));

// Selection keys of the open folder's rows: account, folder and uid.
const K = (mailbox, ...uids) => uids.map(uid => `acct-1:${mailbox}:${uid}`);
const selectionFixtureRows = [1, 2].map(uid => ({
  uid, _accountId: 'acct-1', _mailbox: 'INBOX', source: 'server', flags: [], isArchived: false,
}));
const useMailStoreMock = create(() => ({
  activeAccountId: 'acct-1', activeMailbox: 'INBOX', accounts: [{ id: 'acct-1' }], mailboxes: [],
  emails: selectionFixtureRows, sortedEmails: selectionFixtureRows, localEmails: [], sentEmails: [],
  getChatEmails: () => useMailStoreMock.getState().sortedEmails,
  selectedEmailIds: new Set(K('INBOX', 1, 2)),
  archivedEmailIds: new Set(),
  clearSelection: vi.fn(),
  saveSelectedLocally: vi.fn(),
  markSelectedAsRead: vi.fn(),
  markSelectedAsUnread: vi.fn(),
  deleteSelectedFromServer: vi.fn().mockResolvedValue(),
  purgeSelectedEverywhere: vi.fn().mockResolvedValue({ deleted: 2, failed: 0, queuedBackup: 0, needsResync: 0 }),
  removeLocalEmail: vi.fn(),
  getSelectionSummary: vi.fn(() => ({ threads: 2, emails: 2 })),
}));

// getState as well as the hook: the Export button resolves selection keys back
// to rows imperatively, and a double that is only callable as a hook throws the
// moment someone clicks it — while every render-only test stays green.
// setState too: the bar writes its own refusal toast into `error`, and a
// double without it turns "the toast is missing" into "the click threw".
vi.mock('../../stores/mailStore', () => ({
  useMailStore: Object.assign(
    (selector) => useMailStoreMock(selector),
    {
      getState: () => useMailStoreMock.getState(),
      setState: (patch) => useMailStoreMock.setState(patch),
    },
  ),
}));

const openExport = vi.fn();
vi.mock('../../stores/exportStore', () => ({
  useExportStore: { getState: () => ({ openExport }) },
}));

// Search results are their own row pool: a hit can name a message no loaded
// list holds, and the bar resolves selection keys back to rows before it
// decides which buttons are live.
let searchResultRows = [];
const searchState = () => ({ searchResults: searchResultRows, searchActive: searchResultRows.length > 0 });
vi.mock('../../stores/searchStore', () => ({
  useSearchStore: Object.assign((selector) => selector(searchState()), { getState: () => searchState() }),
}));

import { SelectionActionBar } from '../SelectionActionBar';
import { useSettingsStore } from '../../stores/settingsStore';
import { useTagStore } from '../../stores/tagStore';
import { DEFAULT_QUICK_ACTIONS } from '../../utils/quickActions';

function quickAction(title) {
  const visible = screen.queryByTitle(title);
  if (visible) return visible;
  const more = screen.getByRole('button', { name: 'Quick actions' });
  if (more.getAttribute('aria-expanded') !== 'true') fireEvent.click(more);
  return screen.getByTitle(title);
}

describe('SelectionActionBar delete confirmation', () => {
  beforeEach(() => {
    useMailStoreMock.setState({
      activeAccountId: 'acct-1', activeMailbox: 'INBOX', accounts: [{ id: 'acct-1' }], mailboxes: [],
      emails: selectionFixtureRows, sortedEmails: selectionFixtureRows, localEmails: [], sentEmails: [],
      selectedEmailIds: new Set(K('INBOX', 1, 2)),
      archivedEmailIds: new Set(),
      clearSelection: vi.fn(),
      saveSelectedLocally: vi.fn(),
      markSelectedAsRead: vi.fn(),
      markSelectedAsUnread: vi.fn(),
      deleteSelectedFromServer: vi.fn().mockResolvedValue(),
      purgeSelectedEverywhere: vi.fn().mockResolvedValue({ deleted: 2, failed: 0, queuedBackup: 0, needsResync: 0 }),
      removeLocalEmail: vi.fn(),
      getSelectionSummary: vi.fn(() => ({ threads: 2, emails: 2 })),
      // Both on the backup drive, so Delete everywhere reaches past the server.
      backedUpKeys: new Set(['acct-1:INBOX:1', 'acct-1:INBOX:2']),
    });
  });
  afterEach(() => cleanup());

  it('renders both a server-only Delete and a Delete everywhere trigger', () => {
    render(<SelectionActionBar />);
    expect(quickAction('Delete from server')).toBeTruthy();
    expect(quickAction('Delete everywhere')).toBeTruthy();
  });

  it('Delete shows server-only confirmation copy, no backup/vault-destroying mention', () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Delete from server'));

    const copy = screen.getByText(/Delete 2 emails from the server\?/);
    expect(copy).toBeTruthy();
    expect(copy.textContent).not.toMatch(/backup/i);
  });

  // The delete rule (owner decision 1): outside Trash a server delete moves the
  // mail to Trash, so the confirmation must not call it permanent there.
  it('says an INBOX delete moves the mail to Trash, never that it cannot be undone', () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Delete from server'));
    const copy = screen.getByText(/Delete 2 emails from the server\?/);
    expect(copy.textContent).toMatch(/Deleted mail goes to Trash on the server/);
    expect(copy.textContent).not.toMatch(/cannot be undone|gone for good/i);
  });

  // Inside Trash the delete is permanent: the custody clause applies.
  const inTrash = (archived) => {
    const rows = selectionFixtureRows.map(row => ({ ...row, _mailbox: 'Trash', isArchived: archived }));
    useMailStoreMock.setState({
      activeMailbox: 'Trash',
      selectedEmailIds: new Set(K('Trash', 1, 2)),
      mailboxes: [{ path: 'INBOX' }, { path: 'Trash', specialUse: '\\Trash' }],
      emails: rows, sortedEmails: rows,
      archivedEmailIds: new Set(archived ? ['acct-1:Trash:1', 'acct-1:Trash:2'] : []),
      backedUpKeys: new Set(['acct-1:Trash:1', 'acct-1:Trash:2']),
    });
  };

  // The fixture's two selected uids are not in archivedEmailIds, so the vault
  // clause must be the permanent one. The bug this guards: the bar used to say
  // "This cannot be undone" for every server delete, archived or not.
  it('says a delete in Trash is permanent only when the vault has no copy', () => {
    inTrash(false);
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Delete from server'));
    expect(screen.getByText(/No copy is in your vault\. "Deleted emails" keeps one/)).toBeTruthy();
  });

  it('promises the vault copy survives when every selected message in Trash is archived', () => {
    inTrash(true);
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Delete from server'));

    const copy = screen.getByText(/Delete 2 emails from the server\?/);
    expect(copy.textContent).toMatch(/Your vault keeps the copies/);
    expect(copy.textContent).not.toMatch(/cannot be undone/i);
  });

  // An archive landing in the open folder writes new archived ids and
  // re-derives the rows from them; the bar follows the rows.
  it('offers Unarchive once an archive lands on a selected row of the open folder', () => {
    render(<SelectionActionBar />);
    // Nothing ticked is archived: the menu does not list Unarchive at all.
    expect(quickAction('Archive selected').disabled).toBe(false);
    expect(screen.queryByTitle('Remove selected from vault')).toBeNull();
    const archivedRows = selectionFixtureRows.map(row => ({ ...row, isArchived: row.uid === 1 }));
    act(() => {
      useMailStoreMock.setState({ archivedEmailIds: new Set(['acct-1:INBOX:1']) });
      useMailStoreMock.setState({ emails: archivedRows, sortedEmails: archivedRows });
    });
    expect(quickAction('Remove selected from vault').disabled).toBe(false);
  });

  // Server view writes isArchived false on every row it lists; the open
  // folder's archived uids still name what the vault holds, so the bar offers
  // Unarchive and the run must reach those rows too.
  it('unarchives a Server view row of the open folder the folder\'s archived uids hold', async () => {
    const removeLocalEmails = vi.fn().mockResolvedValue();
    useMailStoreMock.setState({ archivedEmailIds: new Set(['acct-1:INBOX:1']), removeLocalEmails });
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Remove selected from vault'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove from vault' }));
    await waitFor(() => expect(removeLocalEmails).toHaveBeenCalledWith([
      { uid: 1, location: { accountId: 'acct-1', mailbox: 'INBOX' } },
    ]));
  });

  // As on a row: Delete everywhere is offered only where it reaches more
  // than the server. With no vault or backup copy it is Delete from server
  // under a scarier name.
  it('disables Delete everywhere while the server holds the only copy', () => {
    useMailStoreMock.setState({ backedUpKeys: new Set() });
    render(<SelectionActionBar />);
    expect(quickAction('Delete from server').disabled).toBe(false);
    expect(quickAction('Delete everywhere').disabled).toBe(true);
  });

  it('Delete everywhere shows the everywhere confirmation copy', () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Delete everywhere'));

    const copy = screen.getByText(/Every copy that can be proved goes too/);
    expect(copy.textContent).toMatch(/server, your vault, and your backup drive/);
  });

  // The reported defect, at the moment it matters: two ticked conversation
  // rows, and the confirmation offered to delete "11 emails" — a number the
  // user had never seen. When the two units differ, both go in the sentence.
  it('names conversations as well as messages when a selection spans threads', () => {
    useMailStoreMock.setState({ getSelectionSummary: vi.fn(() => ({ threads: 2, emails: 11 })) });
    render(<SelectionActionBar />);

    fireEvent.click(quickAction('Delete everywhere'));

    expect(screen.getByText(/Delete 11 emails in 2 conversations from the server/)).toBeTruthy();
  });

  it('confirming after Delete everywhere calls purgeSelectedEverywhere, not deleteSelectedFromServer', async () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Delete everywhere'));

    const confirmButtons = screen.getAllByRole('button', { name: 'Delete everywhere' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => expect(useMailStoreMock.getState().purgeSelectedEverywhere).toHaveBeenCalledTimes(1));
    expect(useMailStoreMock.getState().deleteSelectedFromServer).not.toHaveBeenCalled();
  });

  it('confirming after Delete (server-only) calls deleteSelectedFromServer, not purgeSelectedEverywhere', async () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Delete from server'));

    const confirmButtons = screen.getAllByRole('button', { name: 'Delete from server' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => expect(useMailStoreMock.getState().deleteSelectedFromServer).toHaveBeenCalledTimes(1));
    expect(useMailStoreMock.getState().purgeSelectedEverywhere).not.toHaveBeenCalled();
  });

  // Settings > Deleting. The key follows it like the button does, for mail only the server holds too.
  it.each([['everywhere', 'purgeSelectedEverywhere', 'deleteSelectedFromServer'], ['trash', 'deleteSelectedFromServer', 'purgeSelectedEverywhere']])('the Delete key with Delete set to %s calls %s', async (deleteAction, called, other) => {
    useMailStoreMock.setState({ backedUpKeys: new Set() });
    useSettingsStore.setState({ deleteAction });
    try {
      render(<SelectionActionBar />);
      const onCancel = vi.fn();
      act(() => { window.dispatchEvent(new CustomEvent('mail:delete-selection', { cancelable: true, detail: { onCancel } })); });
      const dialog = screen.getByRole('alertdialog');
      fireEvent.click([...dialog.querySelectorAll('button')].at(-1));
      await waitFor(() => expect(useMailStoreMock.getState()[called]).toHaveBeenCalledTimes(1));
      expect(useMailStoreMock.getState()[other]).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();
    } finally { useSettingsStore.setState({ deleteAction: 'trash' }); }
  });

  // Cancel deletes nothing. (Focus return is not checked here: this file's
  // motion double mints a new component per render, so the bar remounts and
  // the trigger it noted is gone.)
  it.each([['Delete from server'], ['Delete everywhere']])('Cancel after %s closes the confirm and deletes nothing', async (title) => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction(title));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => { await new Promise(r => requestAnimationFrame(() => r())); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(useMailStoreMock.getState().deleteSelectedFromServer).not.toHaveBeenCalled();
    expect(useMailStoreMock.getState().purgeSelectedEverywhere).not.toHaveBeenCalled();
  });
});

// W6. The destroying actions refuse a row they cannot place — which account,
// which folder — and the whole selection stays put. That refusal used to reach
// the console only, so pressing Delete looked like pressing nothing: the rows
// sat there, the bar sat there, no message anywhere.
describe('SelectionActionBar refusal reporting', () => {
  const REFUSAL = 'Cannot tell which account and folder hold message acct-1:INBOX:7.';
  let consoleError;

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    useMailStoreMock.setState({
      activeAccountId: 'acct-1', activeMailbox: 'INBOX', accounts: [{ id: 'acct-1' }], mailboxes: [],
      emails: selectionFixtureRows, sortedEmails: selectionFixtureRows, localEmails: [], sentEmails: [],
      selectedEmailIds: new Set(K('INBOX', 1, 2)),
      archivedEmailIds: new Set(),
      error: null,
      clearSelection: vi.fn(),
      saveSelectedLocally: vi.fn(),
      markSelectedAsRead: vi.fn().mockRejectedValue(new Error(REFUSAL)),
      markSelectedAsUnread: vi.fn(),
      deleteSelectedFromServer: vi.fn().mockRejectedValue(new Error(REFUSAL)),
      purgeSelectedEverywhere: vi.fn().mockRejectedValue(new Error(REFUSAL)),
      removeLocalEmail: vi.fn(),
      getSelectionSummary: vi.fn(() => ({ threads: 2, emails: 2 })),
      backedUpKeys: new Set(['acct-1:INBOX:1', 'acct-1:INBOX:2']),
    });
  });
  const savedQuickActions = useSettingsStore.getState().quickActions;
  afterEach(() => { consoleError.mockRestore(); cleanup(); useSettingsStore.setState({ quickActions: savedQuickActions }); });

  const confirmVia = (trigger, confirmLabel) => {
    fireEvent.click(quickAction(trigger));
    const buttons = screen.getAllByRole('button', { name: confirmLabel });
    fireEvent.click(buttons[buttons.length - 1]);
  };

  it('puts a refused server delete on screen', async () => {
    render(<SelectionActionBar />);
    confirmVia('Delete from server', 'Delete from server');

    await waitFor(() =>
      expect(useMailStoreMock.getState().error).toBe(tr('list.deleteFailed', { err: REFUSAL })));
  });

  // Unarchive removes the vault's copy, the only one for a local-only row: a
  // refusal is reported like a delete's, and the selection stays put.
  it('puts a refused unarchive on screen and keeps the selection', async () => {
    const removeLocalEmails = vi.fn().mockRejectedValue(new Error(REFUSAL));
    useMailStoreMock.setState({ archivedEmailIds: new Set(['acct-1:INBOX:1']), removeLocalEmails });
    render(<SelectionActionBar />);
    confirmVia('Remove selected from vault', 'Remove from vault');

    await waitFor(() =>
      expect(useMailStoreMock.getState().error).toBe(tr('list.unarchiveFailed', { err: REFUSAL })));
    expect(removeLocalEmails).toHaveBeenCalledTimes(1);
    expect(useMailStoreMock.getState().clearSelection).not.toHaveBeenCalled();
  });

  it('puts a refused purge on screen too', async () => {
    render(<SelectionActionBar />);
    confirmVia('Delete everywhere', 'Delete everywhere');

    await waitFor(() =>
      expect(useMailStoreMock.getState().error).toBe(tr('list.deleteFailed', { err: REFUSAL })));
  });

  // A refused move says so, not "Delete failed". Spam and a saved Move
  // target are not on the default bar: put them there for these two.
  const withMoveActions = () => {
    const { defaults } = DEFAULT_QUICK_ACTIONS;
    const entries = [...defaults.selection.entries,
      { id: 'spam', action: 'spam' }, { id: 'move:Archive', action: 'move', params: { mailbox: 'Archive' } }];
    useSettingsStore.setState({ quickActions: { ...DEFAULT_QUICK_ACTIONS, defaults: { ...defaults, selection: { ...defaults.selection, entries } } } });
    const moveEmails = vi.fn().mockRejectedValue(new Error(REFUSAL));
    useMailStoreMock.setState({ mailboxes: [{ path: 'Junk', specialUse: '\\Junk' }, { path: 'Archive' }], moveEmails });
    return moveEmails;
  };

  it('names a refused move to Junk as such', async () => {
    const moveEmails = withMoveActions();
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Move to Junk'));

    await waitFor(() =>
      expect(useMailStoreMock.getState().error).toBe(tr('list.spamFailed', { err: REFUSAL })));
    expect(moveEmails).toHaveBeenCalledWith(K('INBOX', 1, 2), 'Junk');
  });

  it('names a refused move to a saved folder as such', async () => {
    const moveEmails = withMoveActions();
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Move: Archive'));

    await waitFor(() =>
      expect(useMailStoreMock.getState().error).toBe(tr('list.moveFailed', { err: REFUSAL })));
    expect(moveEmails).toHaveBeenCalledWith(K('INBOX', 1, 2), 'Archive');
  });

  // Mark and save SKIP a row they cannot place and carry on with the rest, so
  // there is nothing to report: a toast over a partial success would be the
  // wrong message, and the log line is the record.
  it('says nothing when a mark action fails', async () => {
    render(<SelectionActionBar />);
    fireEvent.click(screen.getByTitle('Mark as read'));

    await waitFor(() => expect(consoleError).toHaveBeenCalled());
    expect(useMailStoreMock.getState().error).toBe(null);
  });
});

// The bar and the bulk modal read the same selection and must not disagree
// about it on screen. The modal says "65 emails selected"; the bar led with
// the conversation count, so the pair read "52 selected (65 emails)" over an
// archive that processed 65.
describe('SelectionActionBar selection count', () => {
  beforeEach(() => {
    useMailStoreMock.setState({
      selectedEmailIds: new Set(K('INBOX', ...Array.from({ length: 65 }, (_, i) => i + 1))),
      archivedEmailIds: new Set(),
      getSelectionSummary: vi.fn(() => ({ threads: 52, emails: 65 })),
    });
  });
  afterEach(() => cleanup());

  it('leads with the message count the actions operate on', () => {
    render(<SelectionActionBar />);
    expect(screen.getByText('65 selected (52 conversations)')).toBeTruthy();
  });

  it('drops the parenthetical when no messages share a conversation', () => {
    useMailStoreMock.setState({ getSelectionSummary: vi.fn(() => ({ threads: 65, emails: 65 })) });
    render(<SelectionActionBar />);
    expect(screen.getByText('65 selected')).toBeTruthy();
  });
});

// The bar's inner div scrolls horizontally on a narrow window
// (`max-w-[calc(100vw-1.5rem)] overflow-x-auto`), and an auto overflow-x makes
// overflow-y compute to auto as well, so a popover placed above the bar from
// INSIDE that div is clipped away. It still mounts and still measures non-zero,
// which is why every wait in the e2e suite stayed green while the button did
// nothing on screen. The dropdown must hang off the fixed wrapper, like the
// delete confirmation already does.
describe('SelectionActionBar move dropdown', () => {
  beforeEach(() => {
    useMailStoreMock.setState({
      selectedEmailIds: new Set(K('INBOX', 1, 2)),
      archivedEmailIds: new Set(),
      getSelectionSummary: vi.fn(() => ({ threads: 2, emails: 2 })),
      clearSelection: vi.fn(),
    });
  });
  afterEach(() => cleanup());

  it('opens the dropdown outside the bar\'s horizontal scroller', () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Move to folder'));

    const dropdown = screen.getByTestId('move-dropdown');
    expect(dropdown.closest('[class*="overflow-x"]')).toBe(null);
  });

  it('closes again on a second click', () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Move to folder'));
    expect(screen.queryByTestId('move-dropdown')).not.toBe(null);

    fireEvent.click(quickAction('Move to folder'));
    expect(screen.queryByTestId('move-dropdown')).toBe(null);
  });
});

describe('SelectionActionBar export', () => {
  const row = (uid, accountId, mailbox = 'INBOX') => ({ uid, subject: `m${uid}`, _accountId: accountId, _mailbox: mailbox });

  beforeEach(() => {
    openExport.mockClear();
    useMailStoreMock.setState({
      selectedEmailIds: new Set(K('INBOX', 1, 2)),
      archivedEmailIds: new Set(),
      activeMailbox: 'INBOX',
      sortedEmails: [row(1), row(2), row(3)],
      clearSelection: vi.fn(),
      saveSelectedLocally: vi.fn(),
      markSelectedAsRead: vi.fn(),
      markSelectedAsUnread: vi.fn(),
      deleteSelectedFromServer: vi.fn().mockResolvedValue(),
      purgeSelectedEverywhere: vi.fn().mockResolvedValue({ deleted: 0, failed: 0, queuedBackup: 0, needsResync: 0 }),
      removeLocalEmail: vi.fn(),
      getSelectionSummary: vi.fn(() => ({ threads: 2, emails: 2 })),
    });
  });
  afterEach(() => cleanup());

  it('offers an export button while a selection is live', () => {
    render(<SelectionActionBar />);
    expect(quickAction('Export selected')).toBeTruthy();
  });

  it('hands over only the selected rows', () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Export selected'));
    expect(openExport).toHaveBeenCalledTimes(1);
    expect(openExport.mock.calls[0][0].messages.map(m => m.uid)).toEqual([1, 2]);
  });

  // A unified selection key is accountId:uid. Resolving on the bare uid would
  // sweep in the other account's message 1 — the row that merges folders,
  // acting across them.
  it('does not pull another account\'s message with the same uid into a unified selection', () => {
    useMailStoreMock.setState({
      activeMailbox: 'UNIFIED',
      selectedEmailIds: new Set(['acct-1:INBOX:1']),
      // Three rows share uid 1: another account, and the same account's Sent
      // folder — which the unified list puts on screen beside the INBOX one.
      sortedEmails: [row(1, 'acct-1'), row(1, 'acct-2'), row(1, 'acct-1', 'Sent')],
    });
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Export selected'));
    const sent = openExport.mock.calls[0][0].messages;
    expect(sent).toHaveLength(1);
    expect(sent[0]._accountId).toBe('acct-1');
    expect(sent[0]._mailbox).toBe('INBOX');
  });

  // A button that does nothing reads as broken: the bar says why.
  it('opens nothing and says so when no selected key resolves to a loaded row', () => {
    useMailStoreMock.setState({ selectedEmailIds: new Set(K('INBOX', 99)), sortedEmails: [row(1), row(2)], error: null });
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Export selected'));
    expect(openExport).not.toHaveBeenCalled();
    expect(useMailStoreMock.getState().error).toBe(tr('selection.exportNothing'));
  });

  // A saved view's rows live in the search pool, not the folder's list: the
  // export filtered `sortedEmails` alone and found none of them.
  it('exports the rows of a saved view, which no folder list holds', () => {
    searchResultRows = [row(7, 'acct-1', 'Archive'), row(8, 'acct-1', 'Archive')];
    useMailStoreMock.setState({ sortedEmails: [row(1), row(2)], selectedEmailIds: new Set(['acct-1:Archive:7', 'acct-1:Archive:8']) });
    try {
      render(<SelectionActionBar />);
      fireEvent.click(quickAction('Export selected'));
      expect(openExport).toHaveBeenCalledTimes(1);
      expect(openExport.mock.calls[0][0].messages.map(m => m.uid)).toEqual([7, 8]);
    } finally {
      searchResultRows = [];
    }
  });
});

// Tagging a selection tags every selected message, the ones no loaded list
// holds as well (the bulk modal's range, a view selected past what it
// renders), and a refused tag says so.
describe('SelectionActionBar tag', () => {
  const TAG = { id: 't1', name: 'Receipts', color: '' };
  const loaded = { uid: 1, _accountId: 'acct-1', _mailbox: 'INBOX', source: 'server', flags: [], messageId: '<1@x>' };
  const savedQuickActions = useSettingsStore.getState().quickActions;
  const savedTags = useTagStore.getState();
  let applyTagToRows;

  beforeEach(() => {
    const { defaults } = DEFAULT_QUICK_ACTIONS;
    const entries = [{ id: 'tag:t1', action: 'tag', params: { tagId: 't1' } }, ...defaults.selection.entries];
    useSettingsStore.setState({ quickActions: { ...DEFAULT_QUICK_ACTIONS, defaults: { ...defaults, selection: { ...defaults.selection, entries } } } });
    applyTagToRows = vi.fn().mockResolvedValue(true);
    useTagStore.setState({ tags: [TAG], applyTagToRows });
    useMailStoreMock.setState({
      activeAccountId: 'acct-1', activeMailbox: 'INBOX', accounts: [{ id: 'acct-1' }], mailboxes: [],
      emails: [loaded], sortedEmails: [loaded], localEmails: [], sentEmails: [],
      selectedEmailIds: new Set(K('INBOX', 1, 2, 3)),
      // Keys 2 and 3 were never rendered: only their snapshots name them.
      selectedEmailSnapshots: new Map([
        [K('INBOX', 2)[0], { accountId: 'acct-1', mailbox: 'INBOX', uid: 2, messageId: '<2@x>' }],
        [K('INBOX', 3)[0], { accountId: 'acct-1', mailbox: 'INBOX', uid: 3, messageId: '<3@x>' }],
      ]),
      archivedEmailIds: new Set(),
      error: null,
      getSelectionSummary: vi.fn(() => ({ threads: 3, emails: 3 })),
    });
  });
  afterEach(() => {
    cleanup();
    useSettingsStore.setState({ quickActions: savedQuickActions });
    useTagStore.setState({ tags: savedTags.tags, applyTagToRows: savedTags.applyTagToRows });
    useMailStoreMock.setState({ selectedEmailSnapshots: undefined });
  });

  it('tags every selected key, loaded or not', async () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Receipts'));
    await waitFor(() => expect(applyTagToRows).toHaveBeenCalledTimes(1));
    const [rows, tagId] = applyTagToRows.mock.calls[0];
    expect(tagId).toBe('t1');
    expect(rows.map(r => [r.location.accountId, r.location.mailbox, r.email.uid])).toEqual([
      ['acct-1', 'INBOX', 1], ['acct-1', 'INBOX', 2], ['acct-1', 'INBOX', 3],
    ]);
    expect(rows[1].email.messageId).toBe('<2@x>');
    expect(rows.map(r => r.offScreen)).toEqual([undefined, true, true]);
  });

  // A key with no row and no snapshot is no evidence of what it names: the
  // bar keeps treating the selection as unresolved there.
  it('keeps the tag off for a key nothing else names', () => {
    useMailStoreMock.setState({ selectedEmailIds: new Set(K('INBOX', 1, 4)) });
    render(<SelectionActionBar />);
    expect(quickAction('Receipts').disabled).toBe(true);
  });

  it('says so when the tag is refused', async () => {
    applyTagToRows.mockResolvedValue(false);
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Receipts'));
    await waitFor(() => expect(useMailStoreMock.getState().error).toBe(tr('selection.tagFailed')));
  });
});


// A search hit lives only in `searchResults` — no loaded list holds it. The
// bar could not resolve its selection key back to a row, so
// `selectionIsFullyResolved` stayed false and Mark read / Mark unread /
// Delete from server / Delete everywhere were all greyed out over a selection
// the user had just made.
describe('SelectionActionBar over search results', () => {
  const searchRow = {
    uid: 5, _accountId: 'acct-1', _mailbox: 'Archive', source: 'server',
    flags: [], isArchived: false,
  };
  const KEY = 'acct-1:Archive:5';

  beforeEach(() => {
    searchResultRows = [searchRow];
    useMailStoreMock.setState({
      activeAccountId: 'acct-1', activeMailbox: 'INBOX', accounts: [{ id: 'acct-1' }], mailboxes: [],
      emails: [], sortedEmails: [], localEmails: [], sentEmails: [],
      selectedEmailIds: new Set([KEY]),
      archivedEmailIds: new Set(),
      clearSelection: vi.fn(),
      saveSelectedLocally: vi.fn(),
      markSelectedAsRead: vi.fn(),
      markSelectedAsUnread: vi.fn(),
      deleteSelectedFromServer: vi.fn().mockResolvedValue(),
      purgeSelectedEverywhere: vi.fn().mockResolvedValue({ deleted: 1, failed: 0, queuedBackup: 0, needsResync: 0 }),
      removeLocalEmail: vi.fn(),
      getSelectionSummary: vi.fn(() => ({ threads: 1, emails: 1 })),
    });
  });
  afterEach(() => { cleanup(); searchResultRows = []; });

  it('leaves the destructive actions live for a row only the search holds', () => {
    // A vault copy too, so Delete everywhere reaches past the server.
    searchResultRows = [{ ...searchRow, isArchived: true }];
    render(<SelectionActionBar />);
    expect(quickAction('Delete from server').disabled).toBe(false);
    expect(quickAction('Delete everywhere').disabled).toBe(false);
  });

  it('deletes a search hit from the server', async () => {
    render(<SelectionActionBar />);
    fireEvent.click(quickAction('Delete from server'));

    const confirmButtons = screen.getAllByRole('button', { name: 'Delete from server' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => expect(useMailStoreMock.getState().deleteSelectedFromServer).toHaveBeenCalledTimes(1));
  });
});

// A selection in a vault-only folder (MBOX import mode 3). No server holds
// that folder: move and snooze need one, delete everywhere and unarchive would
// remove the only copies with no bin copy kept. Delete stays, as a plain
// delete into the deleted bin, and says so.
describe('SelectionActionBar in a folder kept on this computer', () => {
  const LOCAL = 'MBOX import 2026-09-29';
  const rows = [1, 2].map(uid => ({
    uid, _accountId: 'acct-1', _mailbox: LOCAL, source: 'local', flags: ['\\Seen'], isArchived: true,
    messageId: `<imported-${uid}@example.test>`,
  }));

  beforeEach(() => {
    useMailStoreMock.setState({
      activeAccountId: 'acct-1', activeMailbox: LOCAL, accounts: [{ id: 'acct-1' }], mailboxes: [],
      localFolders: { 'acct-1': [{ name: LOCAL, dir: 'MBOX_import_2026-09-29', kind: 'import' }] },
      emails: [], sortedEmails: rows, localEmails: rows, sentEmails: [],
      selectedEmailIds: new Set(K(LOCAL, 1, 2)),
      archivedEmailIds: new Set([`acct-1:${LOCAL}:1`, `acct-1:${LOCAL}:2`]),
      clearSelection: vi.fn(),
      saveSelectedLocally: vi.fn(),
      markSelectedAsRead: vi.fn(),
      markSelectedAsUnread: vi.fn(),
      deleteSelectedFromServer: vi.fn().mockResolvedValue(),
      purgeSelectedEverywhere: vi.fn().mockResolvedValue({ deleted: 2, failed: 0, queuedBackup: 0, needsResync: 0 }),
      removeLocalEmail: vi.fn(),
      getSelectionSummary: vi.fn(() => ({ threads: 2, emails: 2 })),
    });
  });
  afterEach(() => cleanup());

  it('disables move, snooze and delete everywhere, and lists no unarchive', () => {
    render(<SelectionActionBar />);
    for (const title of ['Move to folder', 'Snooze', 'Delete everywhere']) {
      expect(quickAction(title).disabled).toBe(true);
    }
    expect(screen.queryByTitle('Remove selected from vault')).toBeNull();
  });

  it('deletes into the deleted bin, and says so rather than "from the server"', async () => {
    render(<SelectionActionBar />);
    expect(screen.queryByTitle('Delete from server')).toBeNull();
    const del = quickAction('Delete');
    expect(del.disabled).toBe(false);
    fireEvent.click(del);

    expect(screen.getByText(/Deleted emails/)).toBeTruthy();
    expect(screen.queryByText(/from the server/)).toBeNull();
    const confirmButtons = screen.getAllByRole('button', { name: 'Delete' });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    await waitFor(() => expect(useMailStoreMock.getState().deleteSelectedFromServer).toHaveBeenCalledTimes(1));
    expect(useMailStoreMock.getState().purgeSelectedEverywhere).not.toHaveBeenCalled();
  });
});
