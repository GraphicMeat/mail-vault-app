// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { create } from 'zustand';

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

// Store window holds 2 of 5 — the paginated render window. A loaded row
// carries its folder's archived state, as updateSortedEmails derives it.
const windowRow = (uid, date) => ({ uid, date, get isArchived() { return archivedEmailIds.has(`acct-1:INBOX:${uid}`); } });
const WINDOW = [
  windowRow(5, '2026-03-01T10:00:00Z'),
  windowRow(4, '2026-02-01T10:00:00Z'),
];
// Sidecar cache holds the whole mailbox.
// uid 2 was deleted locally (tombstoned), uid 3 is server-flagged \Deleted —
// both are hidden from the list and must stay out of a bulk run.
const CACHED_UIDS = [1, 2, 3, 4, 5];
const CACHED_ROWS = CACHED_UIDS.map(uid => ({
  uid,
  _nativeIdentity: { accountId: 'acct-1', mailbox: 'INBOX', uidValidity: 1, originHash: 'original-origin', jmapMailboxId: 'original-label' },
  _jmapId: `provider-${uid}`,
  messageId: `<m${uid}>`,
  date: `2026-0${uid}-01T10:00:00Z`,
  flags: uid === 3 ? ['\\Seen', '\\Deleted'] : ['\\Seen'],
}));

const tombstones = new Set(['acct-1|INBOX|2']);
// Selection keys of the open folder's rows: account, folder and uid.
const K = (...uids) => uids.map(uid => `acct-1:INBOX:${uid}`);
const archivedEmailIds = new Set();

// What the real openBulkModal() produces for acct-1/INBOX/'all' — the modal
// only ever renders with isOpen after that ran, so tests start from here
// rather than from a bare `null`, matching how the accountId/mailbox/
// viewMode-bound session actually comes into being.
const boundSession = () => ({ active: true, step: 1, range: null, action: null, accountId: 'acct-1', mailbox: 'INBOX', viewMode: 'all' });

// Task 5 moved step/range/action/selection into the store. The modal now
// reads and writes them live, so the mock has to actually be reactive —
// a real zustand store (already a project dep) beats hand-rolling a pub-sub.
const useMessageListStoreMock = create((set) => ({
  sortedEmails: WINDOW,
  totalEmails: 5,
  archivedEmailIds,
  activeAccountId: 'acct-1',
  activeMailbox: 'INBOX',
  viewMode: 'all',
  unifiedInbox: false,
  mailboxScope: null,
  bulkSession: null,
  selectedEmailIds: new Set(),
  setBulkSession: (patch) => set(state => ({
    bulkSession: { ...(state.bulkSession || { active: true, step: 1, range: null, action: null }), ...patch },
  })),
  setSelection: (keys, rows) => set({ selectedEmailIds: new Set(keys), selectionRows: rows }),
  // Mirrors selectionSlice's real toggleEmailSelection (non-unified path) —
  // stands in for a row checkbox click while the modal is minimized.
  toggleEmailSelection: (uid) => set(state => {
    const next = new Set(state.selectedEmailIds);
    next.has(uid) ? next.delete(uid) : next.add(uid);
    return { selectedEmailIds: next };
  }),
  minimizeBulkModal: vi.fn(), // isOpen is driven by the `isOpen` prop in this test, not by store state
  endBulkSession: () => set({ bulkSession: null, selectedEmailIds: new Set() }),
}));

vi.mock('../../stores/messageListStore', () => ({
  useMessageListStore: (selector) => useMessageListStoreMock(selector),
}));

vi.mock('../../stores/mailStore', () => ({
  useMailStore: {
    getState: () => ({ ...useMessageListStoreMock.getState(), deleteTombstones: tombstones, archivedEmailIds }),
  },
}));

// Search hits are rows a ticked key can name, as the selection bar reads them.
const useSearchStoreMock = create(() => ({ searchResults: [], searchActive: false }));
vi.mock('../../stores/searchStore', () => ({
  useSearchStore: Object.assign((selector) => useSearchStoreMock(selector), { getState: () => useSearchStoreMock.getState() }),
}));

vi.mock('../../services/db', () => ({
  listCachedUids: vi.fn(async () => ({ uids: CACHED_UIDS, changed: [] })),
  getEmailHeadersByUids: vi.fn(async (_a, _m, uids) => CACHED_ROWS.filter(r => uids.includes(r.uid))),
}));

// Backup-configured flag the legend reads. A plain mutable object, same
// pattern as `archivedEmailIds`/`tombstones` above — mutate it per-test,
// reset in beforeEach.
const backupState = { externalBackupLocation: null, billingProfile: null, hideViewMail: false };
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: Object.assign((selector) => selector(backupState), { getState: () => backupState }),
  // The real rule lives in the store; the modal only asks it.
  hasPremiumAccess: (profile) => !!profile?.premiumAccess,
}));

// The auto-tag rules, row tags and local snoozes the list hides rows by. The
// daemon is the only thing behind them: one double answers their calls.
const mockDaemonCall = vi.fn();
vi.mock('../../services/daemonClient', () => ({
  daemonCall: (...args) => mockDaemonCall(...args),
  DaemonError: class DaemonError extends Error {},
}));

import { BulkOperationsModal } from '../BulkOperationsModal';
import { useAutoTagStore } from '../../stores/autoTagStore';
import { useSnoozeStore } from '../../stores/snoozeStore';
import { useTagStore } from '../../stores/tagStore';
import { useViewHideStore } from '../../stores/viewHideStore';
import { useViewStore } from '../../stores/viewStore';

describe('BulkOperationsModal', () => {
  beforeEach(() => {
    useMessageListStoreMock.setState({
      bulkSession: boundSession(),
      selectedEmailIds: new Set(),
      sortedEmails: WINDOW,
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      viewMode: 'all',
      unifiedInbox: false,
      unifiedGroup: null,
      mailboxScope: null,
    });
    useSearchStoreMock.setState({ searchResults: [], searchActive: false });
    useViewHideStore.setState({ keys: null, unreadByMailbox: null, hiddenByMailbox: null });
    useViewStore.setState({ activeViewId: null });
    backupState.hideViewMail = false;
    archivedEmailIds.clear();
    mockDaemonCall.mockReset();
    useAutoTagStore.setState({ rules: [] });
    useSnoozeStore.setState({ rows: [] });
    useTagStore.setState({ byRow: {} });
    backupState.externalBackupLocation = null;
    backupState.billingProfile = null;
  });
  afterEach(() => cleanup());

  it('selects the whole cached mailbox minus deleted messages, not just the loaded window', async () => {
    const onConfirm = vi.fn();
    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);

    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('3 emails selected')).toBeTruthy();
    expect(useMessageListStoreMock.getState().selectionRows.find(row => row.uid === 1)).toMatchObject({ _nativeIdentity: { jmapMailboxId: 'original-label', originHash: 'original-origin' }, _jmapId: 'provider-1', messageId: '<m1>' });

    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Archive'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));

    // 5 and 4 from the window, 1 only from the cache; 2 tombstoned, 3 \Deleted.
    expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: K(5, 4, 1) });
  });

  // A range pick writes the list's own selection keys. A bare uid names one
  // message only in a single folder's list: in All Inboxes or a folder subtree
  // the same number is a different message in every account and folder, and a
  // Sent copy merged into INBOX shares its number with an INBOX message.
  describe('range pick keys', () => {
    const pickAllAndArchive = async (onConfirm) => {
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      fireEvent.click(screen.getByText('Next'));
      fireEvent.click(screen.getByText('Archive'));
      fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    };

    it('in All Inboxes, two accounts\' uid 5 stay two messages, each under its full key', async () => {
      useMessageListStoreMock.setState({
        activeMailbox: 'UNIFIED',
        unifiedInbox: true,
        bulkSession: { ...boundSession(), mailbox: 'UNIFIED' },
        sortedEmails: [
          { uid: 5, date: '2026-03-01T10:00:00Z', _accountId: 'acct-1', _mailbox: 'INBOX' },
          { uid: 5, date: '2026-02-01T10:00:00Z', _accountId: 'acct-2', _mailbox: 'INBOX' },
        ],
      });
      const onConfirm = vi.fn();
      await pickAllAndArchive(onConfirm);

      expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: ['acct-1:INBOX:5', 'acct-2:INBOX:5'] });
    });

    it('in a folder subtree, picks the rows on screen from every folder, not the root folder\'s cache', async () => {
      useMessageListStoreMock.setState({
        activeMailbox: 'Work',
        mailboxScope: { root: 'Work', paths: ['Work', 'Work/Sub'] },
        bulkSession: { ...boundSession(), mailbox: 'Work' },
        sortedEmails: [
          { uid: 5, date: '2026-03-01T10:00:00Z', _accountId: 'acct-1', _mailbox: 'Work' },
          { uid: 5, date: '2026-02-01T10:00:00Z', _accountId: 'acct-1', _mailbox: 'Work/Sub' },
        ],
      });
      const onConfirm = vi.fn();
      await pickAllAndArchive(onConfirm);

      expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: ['acct-1:Work:5', 'acct-1:Work/Sub:5'] });
    });

    it('in INBOX, a merged Sent copy is picked under its own key beside the INBOX message with its number', async () => {
      useMessageListStoreMock.setState({
        sortedEmails: [...WINDOW, { uid: 4, date: '2026-02-02T10:00:00Z', _accountId: 'acct-1', _mailbox: 'Sent' }],
      });
      const onConfirm = vi.fn();
      await pickAllAndArchive(onConfirm);

      expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: [...K(5, 4, 1), 'acct-1:Sent:4'] });
    });
  });

  // The pool is read from the cache, which outlives the list's own filtering:
  // every rule the list hides a row by has to apply to it too, or a bulk run
  // archives and deletes messages the person cannot see.
  it('leaves out a message an auto-tag "hide from Inbox" rule keeps off the list', async () => {
    useAutoTagStore.setState({ rules: [{ id: 'r', tagId: 't-hide', enabled: true, inboxAction: 'hide' }] });
    mockDaemonCall.mockImplementation(async (method, params) => (
      method === 'tags.for_messages' ? { tags: params.items.map(i => (i.uid === 4 ? ['t-hide'] : [])) } : undefined
    ));
    // The list's own window already leaves the hidden message out.
    useMessageListStoreMock.setState({ sortedEmails: [WINDOW[0]] });
    const onConfirm = vi.fn();
    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('2 emails selected')).toBeTruthy();
    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Archive'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));

    expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: K(5, 1) });
  });

  it('leaves out a message a local snooze holds out of the folder', async () => {
    useSnoozeStore.setState({ rows: [{
      accountId: 'acct-1', fromMailbox: 'INBOX', messageId: '<m1>', snoozedMailbox: '', state: 'snoozed',
    }] });
    const onConfirm = vi.fn();
    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('2 emails selected')).toBeTruthy();
    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Archive'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));

    expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: K(5, 4) });
  });

  describe('mail a saved view holds', () => {
    beforeEach(() => {
      backupState.hideViewMail = true;
      useViewHideStore.setState({ keys: new Set(['acct-1|INBOX|4']) });
      // The list's own window already leaves the held message out.
      useMessageListStoreMock.setState({ sortedEmails: [WINDOW[0]] });
    });

    it('leaves it out of the pool while the setting is on', async () => {
      const onConfirm = vi.fn();
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

      fireEvent.click(screen.getByText('All'));
      expect(screen.getByText('2 emails selected')).toBeTruthy();
      fireEvent.click(screen.getByText('Next'));
      fireEvent.click(screen.getByText('Archive'));
      fireEvent.click(screen.getByRole('button', { name: 'Archive' }));

      expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: K(5, 1) });
    });

    it('keeps it with the setting off', async () => {
      backupState.hideViewMail = false;
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      expect(screen.getByText('3 emails selected')).toBeTruthy();
    });

    // The pool is always the folder's, whatever the list shows above it.
    it('leaves it out even while a saved view or a search is open', async () => {
      useViewStore.setState({ activeViewId: 'v1' });
      useSearchStoreMock.setState({ searchActive: true });
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      expect(screen.getByText('2 emails selected')).toBeTruthy();
    });
  });

  it('a tombstone names the message by its own folder', async () => {
    tombstones.add('acct-1|INBOX/Sub|4'); // another folder's uid 4
    try {
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      expect(screen.getByText('3 emails selected')).toBeTruthy();
    } finally {
      tombstones.delete('acct-1|INBOX/Sub|4');
    }
  });

  // Backdrop, header X, and Escape all delegate to the `onClose` prop, which
  // the real app wires to minimizeBulkModal (EmailList.jsx) — the session and
  // the selection must survive, so none of these three may call
  // endBulkSession (which wipes both). Asserted on observable store state
  // rather than spying on an action reference, matching bulkSession.test.js.
  it('backdrop click minimizes (calls onClose) without ending the session', async () => {
    const onClose = vi.fn();
    render(<BulkOperationsModal isOpen onClose={onClose} onConfirm={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
    fireEvent.click(screen.getByText('All'));

    fireEvent.click(document.querySelector('.bg-black\\/50'));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useMessageListStoreMock.getState().bulkSession).not.toBeNull();
    expect(useMessageListStoreMock.getState().selectedEmailIds.size).toBe(3);
  });

  it('header X minimizes (calls onClose) without ending the session', async () => {
    const onClose = vi.fn();
    render(<BulkOperationsModal isOpen onClose={onClose} onConfirm={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
    fireEvent.click(screen.getByText('All'));

    // The header X has no accessible name — find it by its lucide icon mock.
    fireEvent.click(document.querySelector('[data-icon="X"]').closest('button'));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useMessageListStoreMock.getState().bulkSession).not.toBeNull();
    expect(useMessageListStoreMock.getState().selectedEmailIds.size).toBe(3);
  });

  it('Escape minimizes (calls onClose) without ending the session', async () => {
    const onClose = vi.fn();
    render(<BulkOperationsModal isOpen onClose={onClose} onConfirm={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
    fireEvent.click(screen.getByText('All'));

    // Dispatch on `document`, not `window`: the dialog's Escape listener is a
    // document capture handler (useDialogA11y) so a dialog's Escape cannot
    // reach App's global shortcut and clear the selection behind it. A real
    // key press targets an element inside the document and passes through
    // that capture; a window-dispatched synthetic event never does.
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useMessageListStoreMock.getState().bulkSession).not.toBeNull();
    expect(useMessageListStoreMock.getState().selectedEmailIds.size).toBe(3);
  });

  // Closing with nothing selected must not leave a "0 selected" bubble behind:
  // a minimize only makes sense when there is a selection to keep.
  it.each([
    ['header X', () => fireEvent.click(document.querySelector('[data-icon="X"]').closest('button'))],
    ['backdrop', () => fireEvent.click(document.querySelector('.bg-black\\/50'))],
    ['Escape', () => fireEvent.keyDown(document, { key: 'Escape' })],
  ])('%s with nothing selected ends the session instead of minimizing', async (_name, close) => {
    const onClose = vi.fn();
    render(<BulkOperationsModal isOpen onClose={onClose} onConfirm={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    close();

    expect(useMessageListStoreMock.getState().bulkSession).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a range that matches nothing says so, and closing it ends the session', async () => {
    const onClose = vi.fn();
    render(<BulkOperationsModal isOpen onClose={onClose} onConfirm={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    fireEvent.click(screen.getByText('Custom Range'));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2000-01-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2000-01-31' } });

    expect(await screen.findByText('Nothing found for this range')).toBeTruthy();
    expect(screen.queryByText('Select a date range')).toBeNull();

    fireEvent.click(document.querySelector('[data-icon="X"]').closest('button'));
    expect(useMessageListStoreMock.getState().bulkSession).toBeNull();
  });

  it('step-1 Cancel ends the session (endBulkSession), not just a minimize', async () => {
    const onClose = vi.fn();
    render(<BulkOperationsModal isOpen onClose={onClose} onConfirm={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
    fireEvent.click(screen.getByText('All'));

    fireEvent.click(screen.getByText('Cancel'));

    expect(useMessageListStoreMock.getState().bulkSession).toBeNull();
    expect(useMessageListStoreMock.getState().selectedEmailIds.size).toBe(0);
  });

  // Regression test for the reopen-wipes-hand-edit bug: the sync effect used
  // to list `isOpen` as a dependency, so reopening after a minimize re-ran it
  // and silently overwrote a checkbox the user had toggled by hand.
  it('a hand-toggled checkbox survives a minimize/reopen cycle and is what confirm sends', async () => {
    const onConfirm = vi.fn();
    const { rerender } = render(
      <BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />
    );
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('3 emails selected')).toBeTruthy(); // uids 5, 4, 1

    // Minimize.
    rerender(<BulkOperationsModal isOpen={false} onClose={vi.fn()} onConfirm={onConfirm} />);

    // Hand-toggle a row checkbox while minimized — same store action a real
    // EmailRow checkbox calls, mutating selectedEmailIds directly.
    useMessageListStoreMock.getState().toggleEmailSelection(K(4)[0]);
    expect(useMessageListStoreMock.getState().selectedEmailIds.size).toBe(2);

    // Reopen — same session, same range, same pool.
    rerender(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    // The hand edit must have survived the reopen, not been reset to 3.
    expect(screen.getByText('2 emails selected')).toBeTruthy();

    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Archive'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));

    expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: K(5, 1) });
  });

  // The sidecar cache read is async — a range picked before it lands must
  // still widen from the paginated window to the full mailbox once it does.
  it('widens the selection once the sidecar cache lands, for a range picked while it was still loading', async () => {
    const onConfirm = vi.fn();
    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);

    // Pick "All" synchronously, before the mocked async cache read resolves —
    // the pool is still just the 2-item paginated window at this point.
    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('2 emails selected')).toBeTruthy();

    // Cache lands — pool grows to the full (filtered) mailbox.
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
    expect(screen.getByText('3 emails selected')).toBeTruthy();

    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Archive'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: K(5, 4, 1) });
  });

  // Regression test for the second wipe route the reviewer found: once the
  // sidecar cache has landed (the pool has "settled"), later pool-size
  // churn in the SAME mailbox — new mail arriving, a flag change — must not
  // re-derive the selection and overwrite a hand edit. Only a genuine range
  // or custom-date edit may do that from this point on.
  it('a same-mailbox pool-size change after the pool has settled does not overwrite a hand-edited selection', async () => {
    const onConfirm = vi.fn();
    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull()); // settled

    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('3 emails selected')).toBeTruthy(); // 5, 4, 1

    // Hand edit: drop uid 4.
    act(() => { useMessageListStoreMock.getState().toggleEmailSelection(K(4)[0]); });
    expect(screen.getByText('2 emails selected')).toBeTruthy();

    // New mail arrives in the same mailbox — sortedEmails (the window) grows.
    act(() => {
      useMessageListStoreMock.setState({ sortedEmails: [...WINDOW, { uid: 6, date: '2026-04-01T10:00:00Z' }] });
    });

    // The pool already settled before the hand edit — this churn must not
    // re-derive the selection back from the range.
    expect(screen.getByText('2 emails selected')).toBeTruthy();

    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Archive'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: K(5, 1) });
  });

  // The defect: an action bar workflow can clear selectedEmailIds out from
  // under a live bulk session (optimistic update on a row action) without
  // ending the session itself — bulkSession/range survive, only the
  // selection is wiped. Re-picking the identical range must still
  // re-populate it; same signature must not be a reason to bail once the
  // live selection has gone empty.
  it('re-picking the same range after something external empties the selection re-populates it', async () => {
    const onConfirm = vi.fn();
    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('3 emails selected')).toBeTruthy(); // 5, 4, 1

    // Something external (a selection-bar row workflow's optimistic update)
    // empties selectedEmailIds while the range/session stay live — this is
    // exactly what clearSelection() does, without touching bulkSession.
    act(() => { useMessageListStoreMock.getState().setSelection([]); });
    expect(screen.getByText('Select a date range')).toBeTruthy();

    // Re-pick the identical range.
    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('3 emails selected')).toBeTruthy();

    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Archive'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: K(5, 4, 1) });
  });

  // Regression pin for the review finding on the fix above: a plain
  // `selectedEmailIds.size === 0` bypass reopens the class of bug the
  // stale-signature guard exists to prevent, because reaching empty-while-
  // range-active is one click away (SelectionActionBar's "Clear", live
  // throughout a minimized session) and the effect already re-runs on any
  // `sortedEmails`/`emailPool` churn — routine background sync in a
  // live-syncing mail client. A deliberate Clear must survive ordinary sync
  // churn with no user action; only an explicit re-pick may resurrect it.
  it('a deliberate Clear stays cleared through background pool churn — only a re-pick resyncs', async () => {
    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull()); // settled

    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('3 emails selected')).toBeTruthy(); // 5, 4, 1

    // Deliberate Clear (what SelectionActionBar's "X" does) — session/range
    // stay live, only the selection empties.
    act(() => { useMessageListStoreMock.getState().setSelection([]); });
    expect(screen.getByText('Select a date range')).toBeTruthy();

    const setSelectionSpy = vi.spyOn(useMessageListStoreMock.getState(), 'setSelection');

    // Background sync churn, no user interaction: new mail changes the
    // window, which changes `emailPool`/`selectedEmails` and re-runs the
    // sync effect — but nobody clicked a range control.
    act(() => {
      useMessageListStoreMock.setState({ sortedEmails: [...WINDOW, { uid: 6, date: '2026-04-01T10:00:00Z' }] });
    });

    expect(setSelectionSpy).not.toHaveBeenCalled();
    expect(useMessageListStoreMock.getState().selectedEmailIds.size).toBe(0);
    expect(screen.getByText('Select a date range')).toBeTruthy();

    setSelectionSpy.mockRestore();
  });

  // Pins the ruling from the second re-review: a re-click on an
  // ALREADY-active range control still re-derives, even over a hand-narrowed
  // selection. The reviewer's alternative — skip the click-counter bump when
  // the new range value equals the current one — was rejected: that value
  // equality is exactly the gesture the e2e defect needs fixed (pick "All",
  // get emptied externally, re-click "All"), so skipping it there would
  // silently reopen `Expected: 3, Received: 0`. A redundant click meaning
  // "re-derive" is the accepted trade-off, not an oversight.
  it('re-clicking an already-active range control re-derives even over a hand-narrowed selection', async () => {
    const onConfirm = vi.fn();
    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull()); // settled

    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('3 emails selected')).toBeTruthy(); // 5, 4, 1

    // Hand-narrow the selection while "All" is still the active range.
    act(() => { useMessageListStoreMock.getState().toggleEmailSelection(K(4)[0]); });
    expect(screen.getByText('2 emails selected')).toBeTruthy(); // 5, 1

    // Re-click the SAME, still-active control — not a different range.
    fireEvent.click(screen.getByText('All'));
    expect(screen.getByText('3 emails selected')).toBeTruthy(); // re-derived, hand edit superseded

    fireEvent.click(screen.getByText('Next'));
    fireEvent.click(screen.getByText('Archive'));
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect(onConfirm).toHaveBeenCalledWith({ action: 'archive', uids: K(5, 4, 1) });
  });

  // Explicit guard, driven directly: correctness here must not rest on
  // EmailList's sibling teardown effect winning a child-before-parent
  // ordering race. A session bound to a mailbox other than the live one
  // must never reach setSelection, regardless of whether or when anything
  // outside this component ends the stale session.
  it('the sync effect does not write a selection when the session is bound to a stale mailbox', async () => {
    useMessageListStoreMock.setState({
      bulkSession: { active: true, step: 1, range: { type: 'all' }, action: null, accountId: 'acct-1', mailbox: 'INBOX', viewMode: 'all' },
      activeMailbox: 'Sent', // live store has already moved on — the session's binding is stale
      selectedEmailIds: new Set(),
    });

    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    // A range is already picked (range: { type: 'all' }) and the pool has
    // settled — everything needed to trigger a resync is present except a
    // matching mailbox. The guard must have bailed before ever calling
    // setSelection.
    expect(useMessageListStoreMock.getState().selectedEmailIds.size).toBe(0);

    useMessageListStoreMock.setState({ activeMailbox: 'INBOX' });
  });

  it('the sync effect ignores a range from another unified group', async () => {
    useMessageListStoreMock.setState({
      activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedGroup: 'Personal',
      bulkSession: { ...boundSession(), mailbox: 'UNIFIED', unifiedGroup: 'Work', range: { type: 'all' } },
      sortedEmails: [{ uid: 5, date: '2026-03-01T10:00:00Z', _accountId: 'acct-1', _mailbox: 'INBOX' }],
      selectedEmailIds: new Set(),
    });

    render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());

    expect(useMessageListStoreMock.getState().selectedEmailIds.size).toBe(0);
  });

  // Task 9: storage legend + Delete Everywhere action and its own confirm.
  describe('storage legend and Delete Everywhere', () => {
    it('legend shows server and local-archive counts and omits any backup count, even when backup is configured', async () => {
      archivedEmailIds.add('acct-1:INBOX:1'); // uid 1 is in the "All" selection (5, 4, 1)
      backupState.externalBackupLocation = { displayPath: '/Volumes/Backup', status: 'ready' };

      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      fireEvent.click(screen.getByText('Next'));

      expect(screen.getByText('3 on server')).toBeTruthy();
      expect(screen.getByText('1 archived here')).toBeTruthy();
      // Configured backup is called out, but never with a count attached.
      expect(screen.getByText('backup configured')).toBeTruthy();
      expect(screen.queryByText(/\d+\s*(in|on)?\s*backup/i)).toBeNull();
    });

    // The open folder's archived uids name only its own messages. A message
    // ticked from another account's row is keyed account:mailbox:uid, and its
    // row says whether the vault holds it, as the selection bar reads it.
    it('counts a ticked message of another account as archived when its row says so', async () => {
      useSearchStoreMock.setState({
        searchResults: [{ uid: 9, date: '2026-03-02T10:00:00Z', _accountId: 'acct-2', _mailbox: 'INBOX', isArchived: true }],
      });

      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      act(() => useMessageListStoreMock.getState().toggleEmailSelection('acct-2:INBOX:9'));
      expect(screen.getByText('4 emails selected')).toBeTruthy();
      fireEvent.click(screen.getByText('Next'));

      expect(screen.getByText('1 archived here')).toBeTruthy();
    });

    it('legend omits the backup note entirely when no backup is configured', async () => {
      backupState.externalBackupLocation = null;

      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      fireEvent.click(screen.getByText('Next'));

      expect(screen.getByText('3 on server')).toBeTruthy();
      expect(screen.queryByText('backup configured')).toBeNull();
    });

    it('Delete Everywhere renders as an action and produces the delete_everywhere id, with its own red confirmation distinct from plain delete', async () => {
      const onConfirm = vi.fn();
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      fireEvent.click(screen.getByText('Next'));

      // Select it — at this point the footer still says "Start", so the row
      // label is the only element with this exact text.
      fireEvent.click(screen.getByText('Delete Everywhere'));

      // The footer confirm button now shares the row's label text; its
      // accessible name is the exact string (no description appended),
      // unlike the row button's, so this resolves it unambiguously.
      fireEvent.click(screen.getByRole('button', { name: 'Delete everywhere' }));

      // Its own confirmation — distinct header and body from the plain delete confirm.
      expect(screen.getByText('Delete everywhere?')).toBeTruthy();
      expect(screen.queryByText('Delete from server?')).toBeNull();
      expect(screen.getByText(/Remove 3 emails from the server, your vault, and your backup drive\./)).toBeTruthy();
      expect(screen.getByText('Every copy that can be proved goes too. This cannot be undone.')).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Delete everywhere' }));
      expect(onConfirm).toHaveBeenCalledWith({ action: 'delete_everywhere', uids: K(5, 4, 1) });
    });

    it('plain Delete from Server confirmation copy is unchanged by the new delete_everywhere branch', async () => {
      const onConfirm = vi.fn();
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      fireEvent.click(screen.getByText('Next'));
      fireEvent.click(screen.getByText('Delete from Server'));
      fireEvent.click(screen.getByRole('button', { name: 'Delete from server' }));

      expect(screen.getByText('Delete from server?', { selector: 'h2' })).toBeTruthy();
      expect(screen.getByText(/Remove 3 emails from the server\./)).toBeTruthy();
      // None of the three fixtures is archived, so the vault clause is the permanent one.
      expect(screen.getByText('No copy is in your vault. "Deleted emails" keeps one for a short time, then it is gone for good.')).toBeTruthy();
      expect(screen.queryByText(/every copy that can be proved/i)).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Delete from server' }));
      expect(onConfirm).toHaveBeenCalledWith({ action: 'delete', uids: K(5, 4, 1) });
    });
  });

  // Fix round 1: "Delete from Server" used to unconditionally claim a local
  // and backup copy survive. That's the same class of error the whole
  // feature exists to fix, just pointed the other way — must be conditional
  // on the live archived state, matching the legend above it.
  //
  // Fix round 2: round 1's "all archived" wording still hedged on
  // hasBackupConfigured ("...and in backup are kept") — but a configured
  // backup location is a settings/intent flag, not proof these specific
  // uids were actually mirrored (backup is an async dual-write; an
  // archived-but-not-yet-backed-up email is a real queued state). The
  // description now makes no backup claim in any state — "Remove from
  // server only" already covers it, and the legend states configured/not
  // without claiming contents.
  describe('Delete from Server description reflects live archived state (no backup claim)', () => {
    // "All" selects uids 5, 4, 1 (3 emails) — see WINDOW/CACHED_ROWS at top.
    const openToStep2 = async () => {
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      fireEvent.click(screen.getByText('Next'));
    };

    it('none archived: warns the deletion is permanent, does not say "kept"', async () => {
      // archivedEmailIds is empty by default (cleared in beforeEach).
      await openToStep2();
      expect(screen.getByText('Remove from the server. No copy is in your vault; "Deleted emails" keeps one for a short time.')).toBeTruthy();
      expect(screen.queryByText(/kept/)).toBeNull();
    });

    it('some but not all archived: only says copies survive for the already-archived ones', async () => {
      archivedEmailIds.add('acct-1:INBOX:1'); // 1 of 3 selected
      backupState.externalBackupLocation = { displayPath: '/Volumes/Backup', status: 'ready' }; // must not change this branch's wording
      await openToStep2();
      // Exact-string match — a stray "...and in backup" tail would make this
      // fail to find a match at all, since the two would no longer be equal.
      expect(screen.getByText('Remove from the server only. Only the emails already in your vault keep a copy.')).toBeTruthy();
      expect(screen.queryByText(/permanent/)).toBeNull();
    });

    it('all archived, no backup configured: the local copy is named as kept', async () => {
      archivedEmailIds.add('acct-1:INBOX:5'); archivedEmailIds.add('acct-1:INBOX:4'); archivedEmailIds.add('acct-1:INBOX:1');
      backupState.externalBackupLocation = null;
      await openToStep2();
      expect(screen.getByText('Remove from the server only. Your vault keeps its copy.')).toBeTruthy();
      expect(screen.queryByText(/permanent/)).toBeNull();
    });

    it('all archived, backup configured: renders the identical string — configuring a backup does not claim these uids are mirrored', async () => {
      archivedEmailIds.add('acct-1:INBOX:5'); archivedEmailIds.add('acct-1:INBOX:4'); archivedEmailIds.add('acct-1:INBOX:1');
      backupState.externalBackupLocation = { displayPath: '/Volumes/Backup', status: 'ready' };
      await openToStep2();
      // Exact-string match — same description as the no-backup case above,
      // even though the legend elsewhere on this screen does say "backup
      // configured". The description itself makes no claim either way.
      expect(screen.getByText('Remove from the server only. Your vault keeps its copy.')).toBeTruthy();
    });
  });

  // The two options that remove mail from the server after archiving it are
  // Premium. The new one also needs somewhere to back up to.
  describe('Archive & Delete and Archive, Back up & Delete', () => {
    const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active', clientAccessGranted: true };
    const openToStep2 = async (props = {}) => {
      const onConfirm = props.onConfirm || vi.fn();
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={onConfirm} onUpgrade={props.onUpgrade} />);
      await waitFor(() => expect(screen.queryByText(/Reading all/)).toBeNull());
      fireEvent.click(screen.getByText('All'));
      fireEvent.click(screen.getByText('Next'));
      return onConfirm;
    };
    const backUpOption = () => screen.getByTestId('bulk-action-archive_backup_delete');
    const archiveDeleteOption = () => screen.getByTestId('bulk-action-archive_and_delete');

    it('lists the new option after Archive & Delete, with its subtitle', async () => {
      backupState.billingProfile = PREMIUM;
      backupState.externalBackupLocation = { status: 'ready' };
      await openToStep2();
      const ids = screen.getAllByTestId(/^bulk-action-/).map(el => el.getAttribute('data-testid'));
      expect(ids.indexOf('bulk-action-archive_backup_delete')).toBe(ids.indexOf('bulk-action-archive_and_delete') + 1);
      expect(backUpOption().textContent).toContain('Archive, Back up & Delete');
      expect(backUpOption().textContent).toContain(
        'Copy into your vault and your backup drive, check both copies, then remove from the server.',
      );
    });

    it('marks both server-delete options Premium without Premium, and neither is marked with it', async () => {
      backupState.externalBackupLocation = { status: 'ready' };
      await openToStep2();
      expect(archiveDeleteOption().textContent).toContain('Premium');
      expect(backUpOption().textContent).toContain('Premium');
      // The plain options never carry the badge.
      expect(screen.getByTestId('bulk-action-archive').textContent).not.toContain('Premium');
      expect(screen.getByTestId('bulk-action-delete').textContent).not.toContain('Premium');
      cleanup();

      // A fresh session: the store still holds step 2 from the first half.
      useMessageListStoreMock.setState({ bulkSession: boundSession(), selectedEmailIds: new Set() });
      backupState.billingProfile = PREMIUM;
      await openToStep2();
      expect(archiveDeleteOption().textContent).not.toContain('Premium');
      expect(backUpOption().textContent).not.toContain('Premium');
    });

    it.each(['archive_and_delete', 'archive_backup_delete'])(
      'opens the upsell instead of selecting %s without Premium, and Upgrade calls onUpgrade',
      async (id) => {
        backupState.externalBackupLocation = { status: 'ready' };
        const onUpgrade = vi.fn();
        await openToStep2({ onUpgrade });
        expect(screen.queryByTestId('bulk-upsell')).toBeNull();

        fireEvent.click(screen.getByTestId(`bulk-action-${id}`));

        expect(screen.getByTestId('bulk-upsell')).toBeTruthy();
        expect(screen.getByTestId('bulk-step2-confirm').disabled).toBe(true);
        fireEvent.click(screen.getByTestId('bulk-upsell-upgrade'));
        expect(onUpgrade).toHaveBeenCalledTimes(1);
      },
    );

    it('a non-Premium person can still choose Archive and Delete from Server, and the upsell closes', async () => {
      backupState.externalBackupLocation = { status: 'ready' };
      await openToStep2({ onUpgrade: vi.fn() });
      fireEvent.click(backUpOption());
      expect(screen.getByTestId('bulk-upsell')).toBeTruthy();

      fireEvent.click(screen.getByTestId('bulk-action-delete'));

      expect(screen.queryByTestId('bulk-upsell')).toBeNull();
      expect(screen.getByTestId('bulk-step2-confirm').disabled).toBe(false);
    });

    it('is disabled with "Choose a backup folder first" when no backup folder is set', async () => {
      backupState.billingProfile = PREMIUM;
      backupState.externalBackupLocation = null;
      await openToStep2();
      expect(backUpOption().disabled).toBe(true);
      expect(backUpOption().textContent).toContain('Choose a backup folder first');

      fireEvent.click(backUpOption());
      expect(screen.getByTestId('bulk-step2-confirm').disabled).toBe(true);
      // Archive & Delete does not need a drive.
      expect(archiveDeleteOption().disabled).toBe(false);
    });

    it('is enabled with Premium and a backup folder, and confirms as archive_backup_delete', async () => {
      backupState.billingProfile = PREMIUM;
      backupState.externalBackupLocation = { status: 'ready' };
      const onConfirm = await openToStep2();
      expect(backUpOption().disabled).toBe(false);
      expect(backUpOption().textContent).not.toContain('Choose a backup folder first');

      fireEvent.click(backUpOption());
      fireEvent.click(screen.getByTestId('bulk-step2-confirm'));

      // Its own confirmation names both places and the check.
      expect(screen.getByText('Archive, back up, then delete from server?', { selector: 'h2' })).toBeTruthy();
      expect(screen.getByText(/Copy 3 emails into your vault and your backup drive, then remove them from the server\./)).toBeTruthy();
      expect(screen.getByText(/checked in your vault and on your backup drive before it leaves the server/)).toBeTruthy();

      fireEvent.click(screen.getByTestId('bulk-delete-confirm'));
      expect(onConfirm).toHaveBeenCalledWith({ action: 'archive_backup_delete', uids: K(5, 4, 1) });
    });

    it('disables Confirm with "Choose a backup folder first" when the backup folder went away while minimized', async () => {
      backupState.billingProfile = PREMIUM;
      backupState.externalBackupLocation = { status: 'ready' };
      const onConfirm = await openToStep2();
      fireEvent.click(backUpOption());
      expect(screen.getByTestId('bulk-step2-confirm').disabled).toBe(false);
      // The folder is removed in Settings while the modal is minimized (the action is kept in the session).
      cleanup();
      backupState.externalBackupLocation = null;
      const again = vi.fn();
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={again} />);
      await waitFor(() => expect(screen.getByTestId('bulk-step2-confirm')).toBeTruthy());

      expect(screen.getByTestId('bulk-step2-confirm').disabled).toBe(true);
      expect(screen.getByTestId('bulk-action-needs-backup').textContent).toBe('Choose a backup folder first');
      fireEvent.click(screen.getByTestId('bulk-step2-confirm'));
      expect(screen.queryByTestId('bulk-delete-confirm')).toBeNull();
      expect(again).not.toHaveBeenCalled();
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('Premium Archive & Delete still confirms as archive_and_delete', async () => {
      backupState.billingProfile = PREMIUM;
      const onConfirm = await openToStep2();
      fireEvent.click(archiveDeleteOption());
      fireEvent.click(screen.getByTestId('bulk-step2-confirm'));
      fireEvent.click(screen.getByTestId('bulk-delete-confirm'));
      expect(onConfirm).toHaveBeenCalledWith({ action: 'archive_and_delete', uids: K(5, 4, 1) });
    });

    it('does not start a Premium action from a session that outlived the subscription', async () => {
      backupState.billingProfile = PREMIUM;
      backupState.externalBackupLocation = { status: 'ready' };
      const onConfirm = await openToStep2({ onUpgrade: vi.fn() });
      fireEvent.click(archiveDeleteOption());
      // The subscription lapses while the modal is minimized (the action is kept in the session).
      cleanup();
      backupState.billingProfile = null;
      const again = vi.fn();
      render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={again} onUpgrade={vi.fn()} />);
      await waitFor(() => expect(screen.getByTestId('bulk-step2-confirm')).toBeTruthy());
      fireEvent.click(screen.getByTestId('bulk-step2-confirm'));

      expect(screen.getByTestId('bulk-upsell')).toBeTruthy();
      expect(screen.queryByTestId('bulk-delete-confirm')).toBeNull();
      expect(again).not.toHaveBeenCalled();
      expect(onConfirm).not.toHaveBeenCalled();
    });
  });
});

it('a custom range starts at local midnight of its From day', async () => {
  const zone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  onTestFinished(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  const rows = [
    { uid: 11, _accountId: 'acct-1', _mailbox: 'INBOX', date: '2025-12-31T21:00:00-05:00' }, // the evening before
    { uid: 12, _accountId: 'acct-1', _mailbox: 'INBOX', date: '2026-01-01T09:00:00-05:00' },
  ];
  useMessageListStoreMock.setState({ activeMailbox: 'UNIFIED', unifiedInbox: true, sortedEmails: rows,
    bulkSession: { ...boundSession(), mailbox: 'UNIFIED' } });
  render(<BulkOperationsModal isOpen onClose={vi.fn()} onConfirm={vi.fn()} />);
  fireEvent.click(screen.getByText('Custom Range'));
  const [from, to] = [...document.querySelectorAll('input[type=date]')];
  fireEvent.change(from, { target: { value: '2026-01-01' } });
  fireEvent.change(to, { target: { value: '2026-01-31' } });
  await waitFor(() => expect([...useMessageListStoreMock.getState().selectedEmailIds]).toEqual(['acct-1:INBOX:12']));
});
