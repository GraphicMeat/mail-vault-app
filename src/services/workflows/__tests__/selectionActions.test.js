// Selection-bar actions (mark read/unread, delete, move) — every one of them
// has to leave the *rendered* list correct, not just `emails`.
//
// The list renders `sortedEmails` and thread objects, both memoized behind
// fingerprints that ignore flags unless the flag counter is bumped. Marking a
// selection as read used to update `emails` alone, so the rows kept showing the
// old unread state until something else forced a re-derive.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fakeDeleteQueueSubmit } from './fakeDeleteQueue.js';
import { guardViewCounts } from '../../../test/viewCountsGuard';

guardViewCounts();
import { serverUids } from '../../../stores/slices/serverUids';
import { _selKey, selectionKey } from '../../../stores/slices/unifiedHelpers';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}

const mockUpdateEmailFlags = vi.fn().mockResolvedValue(undefined);
const mockUpdateEmailFlagsBatch = vi.fn(async (_a, uids) => ({ success: true, written: [], done: uids, skipped: [] }));
const mockGraphSetRead = vi.fn().mockResolvedValue(undefined);
const mockDeleteEmail = vi.fn().mockResolvedValue(undefined);
// The daemon's delete queue, answering through the per-message mock above.
const mockDeleteQueueSubmit = vi.fn((...a) => fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a));
const mockDeleteLocalEmail = vi.fn().mockResolvedValue(undefined);
const mockMoveEmails = vi.fn().mockResolvedValue(undefined);
const mockSaveEmailHeaders = vi.fn().mockResolvedValue(undefined);
const mockQueueOp = vi.fn().mockResolvedValue(undefined);
const mockNoteOpFailure = vi.fn();
const mockClearOps = vi.fn().mockResolvedValue(undefined);
const mockSetUnreadForAccount = vi.fn();
const unreadProjection = {};
vi.mock('../../daemonClient', async importOriginal => ({
  ...(await importOriginal()),
  daemonCall: async (method, p) => {
    if (method !== 'counts.unread') return {};
    const counts = { ...p.baseline };
    let wrote = false;
    if (p.op === 'recountRows' && Array.isArray(p.cache?.emails)
      && !(p.cache.totalEmails > p.cache.emails.length)) {
      counts[p.accountId] = p.cache.emails.filter(row => !row.flags?.includes('\\Seen')).length;
      wrote = true;
    }
    if (p.op === 'shift') for (const entry of p.entries) {
      if (entry.mailbox !== 'INBOX' || p.mode === 'unreadOnly' && entry.row.flags?.includes('\\Seen')) continue;
      counts[entry.accountId] = Math.max(0, (counts[entry.accountId] || 0) + p.sign);
      wrote = true;
    }
    return { counts, rows: [], total: 0, wrote };
  },
}));
const mockGetGraphMessageId = vi.fn().mockReturnValue(null);
const mockIsGraphAccount = vi.fn().mockReturnValue(false);
const mockGraphDeleteMessage = vi.fn().mockResolvedValue(undefined);
const mockGraphDeleteMessages = vi.fn();
const mockGetArchivedEmailIds = vi.fn().mockResolvedValue(new Set());
const mockGetSavedEmailIds = vi.fn().mockResolvedValue(new Set());
const mockGetLocalEmails = vi.fn().mockResolvedValue([]);
const mockRemoveFromLocalIndex = vi.fn().mockResolvedValue(undefined);
// The vault's index entry for the message being deleted, and the write that
// stamps it. Absent from this file's mocks, `stampVaultEntry` threw on
// `db.getLocalIndexEntry is not a function`, its own catch swallowed that, and
// the custody stamp every delete here is supposed to write was never exercised.
const mockGetLocalIndexEntry = vi.fn();
const mockAppendLocalIndex = vi.fn().mockResolvedValue(undefined);

// The connectivity verdict the delete reads. Offline is not a failure — the
// journal entry stays and replayOps sends it when the link is back.
let netOnline = true;

// The setting under test, read through the settings mock below on every call.
let afterDeleteSelect = 'none';
let afterDeleteSameAccount = false;

vi.mock('../../../stores/connectivityStore', () => ({
  useConnectivityStore: { getState: () => ({ online: netOnline }) },
}));

vi.mock('../../db', () => ({
  getLocalEmailLight: vi.fn().mockResolvedValue(null),
  getEmailHeadersMeta: vi.fn().mockResolvedValue(null),
  getEmailHeadersPartial: vi.fn().mockResolvedValue({ emails: [], totalEmails: 0 }),
  // The registry read the callers use now, derived from the two getters
  // above so every test's per-case values still drive it (null archived =
  // the whole read unknown).
  getVaultUidSets: async (...a) => {
    const archived = await mockGetArchivedEmailIds(...a);
    if (archived == null) return null;
    return { saved: (await mockGetSavedEmailIds(...a)) ?? new Set(), archived };
  },
  getCachedMailboxEntry: vi.fn().mockResolvedValue(null),
  getLocalEmails: (...a) => mockGetLocalEmails(...a),
  readLocalEmailIndex: vi.fn().mockResolvedValue(null),
  getArchivedEmails: vi.fn().mockResolvedValue([]),
  deleteLocalEmail: (...a) => mockDeleteLocalEmail(...a),
  saveEmailHeaders: (...a) => mockSaveEmailHeaders(...a),
  getLocalIndexEntry: (...a) => mockGetLocalIndexEntry(...a),
  queueOp: (...a) => mockQueueOp(...a),
  clearOps: (...a) => mockClearOps(...a),
  noteOpFailure: (...a) => mockNoteOpFailure(...a),
  initDB: vi.fn().mockResolvedValue(undefined),
  getAccounts: vi.fn().mockResolvedValue([]),
  ensureAccountsInFile: vi.fn().mockResolvedValue(undefined),
  saveMailboxes: vi.fn().mockResolvedValue(undefined),
}));

// maildir_delete/local_index_remove now route through transport.js (Task
// 2.1); each test below still supplies its own mockSend implementation.
const mockSend = vi.fn().mockResolvedValue(undefined);
vi.mock('../../transport', () => ({ send: (...a) => mockSend(...a) }));

const mockVaultApplyFlags = vi.fn().mockResolvedValue({ renamed: 0, mirrored: 0, index_patched: 0, sidecars_patched: 0 });
vi.mock('../../api', () => ({
  vaultApplyFlags: (...a) => mockVaultApplyFlags(...a),
  fetchEmailLight: vi.fn().mockResolvedValue(null),
  updateEmailFlags: (...a) => mockUpdateEmailFlags(...a),
  updateEmailFlagsBatch: (...a) => mockUpdateEmailFlagsBatch(...a),
  graphSetRead: (...a) => mockGraphSetRead(...a),
  deleteQueueSubmit: (...a) => mockDeleteQueueSubmit(...a),
  deleteQueueList: async () => [],
  graphDeleteMessage: (...a) => mockGraphDeleteMessage(...a),
  graphDeleteMessages: (...a) => mockGraphDeleteMessages(...a),
  moveEmails: (...a) => mockMoveEmails(...a),
  appendLocalIndex: (...a) => mockAppendLocalIndex(...a),
  removeFromLocalIndex: (...a) => mockRemoveFromLocalIndex(...a),
}));

vi.mock('../../authUtils', () => ({
  hasValidCredentials: () => true,
  ensureFreshToken: (a) => Promise.resolve(a),
  resolveServerAccount: (id, account) => Promise.resolve({ ok: true, account }),
}));

vi.mock('../../attachmentUtils', () => ({ hasRealAttachments: () => false }));

vi.mock('../../graphConfig', () => ({
  isGraphAccount: (...a) => mockIsGraphAccount(...a),
  graphMessageToEmail: (m) => m,
}));

vi.mock('../../cacheManager', () => ({
  getRestoreDescriptor: vi.fn().mockReturnValue(null),
  saveRestoreDescriptor: vi.fn(),
  invalidateRestoreDescriptors: () => {},
  getAccountCacheMailboxes: () => null,
  listGraphMessages: vi.fn().mockResolvedValue({ headers: [], graphMessageIds: [] }),
  getGraphMessageId: (...a) => mockGetGraphMessageId(...a),
  resolveGraphMessageId: async (acct, mb, uid, opts) => opts?.row?._graphId || mockGetGraphMessageId(acct, mb, uid),
  clearGraphIdMap: () => {},
}));

vi.mock('../../../stores/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({
      cacheLimitMB: 128,
      hiddenAccounts: {},
      getLastMailbox: () => 'INBOX',
      emailListStyle: 'default',
      linkAlerts: {},
      linkSafetyEnabled: false,
      afterDeleteSelect,
      afterDeleteSameAccount,
      unreadPerAccount: unreadProjection,
      setUnreadPerAccount: counts => {
        for (const id of Object.keys(unreadProjection)) delete unreadProjection[id];
        Object.assign(unreadProjection, counts);
        if (Object.hasOwn(counts, 'acct1')) mockSetUnreadForAccount('acct1', counts.acct1);
      },
      setUnreadForAccount: (...a) => mockSetUnreadForAccount(...a),
    }),
  },
}));

vi.mock('../../safeStorage', () => ({
  safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

const { useMailStore } = await import('../../../stores/mailStore');
await import('../bindStoreActions');
const { whenUnreadIdle } = await import('../../unreadCountsClient');
const { removeLocalEmail: removeLocalEmailWorkflow, removeLocalEmails: removeLocalEmailsWorkflow, flagTailsSettled } = await import('../messageMutations');
const { loadEmails: realLoadEmails } = await import('../loadEmails');
const { viewId } = await import('../../../stores/slices/unifiedHelpers');
const { invalidateChatAndThreadCaches, _resetArchivedGroupsForTest, setArchivedGroup, getArchivedGroup } = await import('../../../stores/slices/messageListSlice');

const ACCOUNT = { id: 'acct1', email: 'me@mock.test' };
const OTHER_ACCOUNT = { id: 'acct2', email: 'other@mock.test' };
// The selection key of a row of the open folder: account, folder and uid.
const k = (uid, mailbox = 'INBOX') => `${ACCOUNT.id}:${mailbox}:${uid}`;

// Two messages in one RFC thread, both unread.
function seedThread(flags = { 1: [], 2: [] }) {
  return [
    {
      uid: 1, messageId: 'a@mock', subject: 'General', flags: flags[1],
      from: { address: 'them@mock.test' }, date: '2026-08-01T10:00:00Z',
    },
    {
      uid: 2, messageId: 'b@mock', inReplyTo: 'a@mock', subject: 'Re: General', flags: flags[2],
      from: { address: 'me@mock.test' }, date: '2026-08-02T10:00:00Z',
    },
  ];
}

function primeStore(emails, selected) {
  useMailStore.setState({
    accounts: [ACCOUNT],
    activeAccountId: ACCOUNT.id,
    activeMailbox: 'INBOX',
    // A case that spans folders (a subtree scope, a folder list) must not
    // leak into the next one — the store keeps both across cases.
    mailboxScope: null,
    mailboxes: [],
    viewMode: 'all',
    emails,
    sentEmails: [],
    localEmails: [],
    savedEmailIds: new Set(),
    archivedEmailIds: new Set(),
    serverUids: serverUids(emails.map(e => e.uid), { complete: false }),
    deleteTombstones: new Set(),
    totalEmails: emails.length,
    // A bare uid in a case's seed names a row of this folder.
    selectedEmailIds: new Set(selected.map(key => (typeof key === 'number' ? k(key) : key))),
    selectedEmail: null,
    selectedEmailId: null,
    // The move toast is store state that outlives a case by design (it stays
    // 4s after the run finishes), so every case starts from nothing.
    moveProgress: null,
    // The real one is a server round-trip; these workflows only use it to reconcile.
    loadEmails: vi.fn(),
    // Every case seeds the same uids in the same mailbox, so the memo
    // fingerprints match across cases and would hand back the previous case's
    // rows. Clear them so each case starts from its own seed.
    _sortedEmailsFingerprint: '',
  });
  invalidateChatAndThreadCaches();
  useMailStore.getState().updateSortedEmails();
}

const seenOf = (uid) =>
  useMailStore.getState().sortedEmails.find(e => e.uid === uid)?.flags?.includes('\\Seen');

beforeEach(() => {
  vi.clearAllMocks();
  for (const id of Object.keys(unreadProjection)) delete unreadProjection[id];
  _resetArchivedGroupsForTest();
  netOnline = true;
  afterDeleteSelect = 'none';
  afterDeleteSameAccount = false;
  // uid 1 is the message every delete case here removes; the vault holds it.
  mockGetLocalIndexEntry.mockResolvedValue({ uid: 1, subject: 'General', flags: ['archived'], source: 'local' });
  mockAppendLocalIndex.mockResolvedValue(undefined);
  mockDeleteEmail.mockResolvedValue(undefined);
  mockDeleteLocalEmail.mockResolvedValue(undefined);
  mockIsGraphAccount.mockReturnValue(false);
  mockGetGraphMessageId.mockReturnValue(null);
  mockGraphDeleteMessage.mockResolvedValue(undefined);
  mockGraphDeleteMessages.mockImplementation(async (_a, { items }) => ({ done: items.map(i => i.uid), failed: [], binIds: {} }));
  mockGetArchivedEmailIds.mockResolvedValue(new Set());
  mockGetSavedEmailIds.mockResolvedValue(new Set());
  mockGetLocalEmails.mockResolvedValue([]);
  mockRemoveFromLocalIndex.mockResolvedValue(undefined);
});

describe('markSelectedAsRead', () => {
  it('flips \\Seen in the rendered list, not just in emails', async () => {
    primeStore(seedThread(), [1, 2]);
    expect(seenOf(1)).toBe(false);

    await useMailStore.getState().markSelectedAsRead();

    expect(seenOf(1)).toBe(true);
    expect(seenOf(2)).toBe(true);
  });

  it('rebuilds threads so the row unread count drops to zero', async () => {
    primeStore(seedThread(), [1, 2]);
    const before = [...useMailStore.getState().getThreads().values()][0];
    expect(before.unreadCount).toBe(2);

    await useMailStore.getState().markSelectedAsRead();

    const after = [...useMailStore.getState().getThreads().values()][0];
    expect(after.unreadCount).toBe(0);
  });

  it('bumps _flagSeq so EmailList recomputes its threads', async () => {
    primeStore(seedThread(), [1]);
    const before = useMailStore.getState()._flagSeq;

    await useMailStore.getState().markSelectedAsRead();

    expect(useMailStore.getState()._flagSeq).toBeGreaterThan(before);
  });

  it('leaves unselected rows alone and clears the selection', async () => {
    primeStore(seedThread(), [1]);

    await useMailStore.getState().markSelectedAsRead();

    expect(seenOf(1)).toBe(true);
    expect(seenOf(2)).toBe(false);
    expect(useMailStore.getState().selectedEmailIds.size).toBe(0);
  });

  it('updates the open viewer copy of a selected email', async () => {
    primeStore(seedThread(), [2]);
    useMailStore.setState({ selectedEmailId: 2, selectedEmail: { uid: 2, flags: [] } });

    await useMailStore.getState().markSelectedAsRead();

    expect(useMailStore.getState().selectedEmail.flags).toContain('\\Seen');
  });

  it('adds \\Seen on the server for every selected uid, in one batch', async () => {
    primeStore(seedThread(), [1, 2]);

    await useMailStore.getState().markSelectedAsRead();
    await flagTailsSettled();

    expect(mockUpdateEmailFlagsBatch.mock.calls.map(c => [c[1], c[3]]))
      .toEqual([[[1, 2], 'add']]);
  });

  it('refreshes the sidebar unread badge', async () => {
    primeStore(seedThread(), [1]);

    await useMailStore.getState().markSelectedAsRead();

    await whenUnreadIdle();

    expect(mockSetUnreadForAccount).toHaveBeenCalledWith('acct1', 1);
  });

  it('uses the Graph API for Graph accounts instead of IMAP flags', async () => {
    mockIsGraphAccount.mockReturnValue(true);
    mockGetGraphMessageId.mockImplementation((_a, _m, uid) => `graph-${uid}`);
    primeStore(seedThread(), [1]);

    await useMailStore.getState().markSelectedAsRead();

    expect(mockGraphSetRead).toHaveBeenCalledWith(expect.objectContaining({ id: 'acct1' }), 'graph-1', true);
    expect(mockUpdateEmailFlags).not.toHaveBeenCalled();
    expect(seenOf(1)).toBe(true);
  });

  it('still updates the list when the server call fails', async () => {
    mockUpdateEmailFlags.mockRejectedValueOnce(new Error('IMAP down'));
    primeStore(seedThread(), [1]);

    await useMailStore.getState().markSelectedAsRead();

    expect(seenOf(1)).toBe(true);
  });
});

describe('markSelectedAsUnread', () => {
  it('clears \\Seen in the rendered list', async () => {
    primeStore(seedThread({ 1: ['\\Seen'], 2: ['\\Seen'] }), [1, 2]);
    expect(seenOf(1)).toBe(true);

    await useMailStore.getState().markSelectedAsUnread();

    expect(seenOf(1)).toBe(false);
    expect(seenOf(2)).toBe(false);
  });

  it('raises the thread unread count back to the message count', async () => {
    primeStore(seedThread({ 1: ['\\Seen'], 2: ['\\Seen'] }), [1, 2]);
    expect([...useMailStore.getState().getThreads().values()][0].unreadCount).toBe(0);

    await useMailStore.getState().markSelectedAsUnread();

    expect([...useMailStore.getState().getThreads().values()][0].unreadCount).toBe(2);
  });

  it('removes \\Seen on the server for every selected uid', async () => {
    primeStore(seedThread({ 1: ['\\Seen'], 2: ['\\Seen'] }), [1, 2]);

    await useMailStore.getState().markSelectedAsUnread();
    await flagTailsSettled();

    expect(mockUpdateEmailFlagsBatch.mock.calls.map(c => [c[1], c[3]]))
      .toEqual([[[1, 2], 'remove']]);
  });
});

describe('deleteSelectedFromServer', () => {
  it('drops the selected rows from the rendered list immediately', async () => {
    primeStore(seedThread(), [1]);

    await useMailStore.getState().deleteSelectedFromServer();

    expect(useMailStore.getState().sortedEmails.map(e => e.uid)).toEqual([2]);
    expect(mockDeleteEmail).toHaveBeenCalledWith(ACCOUNT, 1, 'INBOX');
    expect(useMailStore.getState().selectedEmailIds.size).toBe(0);
  });

  // The badge used to be written only by the loads and by a \Seen change, so a
  // deleted unread message left it on the old number until the reconcile came
  // back — an empty inbox under a badge that said 1. `loadEmails` is a stub
  // here (as it is a round trip away in the app), so nothing but the
  // optimistic removal can move this count.
  it('drops the sidebar unread badge with the row, before any reload', async () => {
    primeStore(seedThread(), [1]);
    await whenUnreadIdle();
    expect(mockSetUnreadForAccount).toHaveBeenLastCalledWith('acct1', 2);

    await useMailStore.getState().deleteSelectedFromServer();
    await whenUnreadIdle();

    expect(mockSetUnreadForAccount).toHaveBeenLastCalledWith('acct1', 1);
  });

  // The INBOX list merges the account's Sent copies in, and a uid names a
  // message only inside one folder. The map the delete resolved its rows
  // through was keyed by bare uid and let the LAST entry win — the Sent copy —
  // so deleting the folder's own message under that number deleted the Sent
  // message instead, and the row it took off the list came back at the next
  // sync (while the merged copy vanished from its thread).
  it('deletes the folder\'s own message when a merged Sent copy shares its uid', async () => {
    primeStore(seedThread(), [1]);
    useMailStore.setState({
      mailboxes: [
        { name: 'INBOX', path: 'INBOX', children: [] },
        { name: 'Sent', path: 'Sent', specialUse: '\\Sent', children: [] },
      ],
      sentEmails: [{
        uid: 1, messageId: 's@mock', subject: 'Sent copy', flags: ['\\Seen'],
        from: { address: 'me@mock.test' }, date: '2026-08-03T10:00:00Z',
        _accountId: ACCOUNT.id, _fromSentFolder: true, _mailbox: 'Sent',
      }],
    });

    await useMailStore.getState().deleteSelectedFromServer();

    expect(mockDeleteEmail).toHaveBeenCalledTimes(1);
    expect(mockDeleteEmail).toHaveBeenCalledWith(ACCOUNT, 1, 'INBOX');
    expect(useMailStore.getState().sortedEmails.map(e => e.uid)).toEqual([2]);
    // The Sent copy is a different message: it stays, on the server and in the list.
    expect(useMailStore.getState().sentEmails.map(e => e.uid)).toEqual([1]);
  });

  // A refused delete is not an undone one: the journal entry is still on disk,
  // so this behaves exactly like a delete made offline — the row stays gone and
  // replayOps re-sends it. Restoring the row instead threw a confirmed delete
  // away over a dead socket.
  it('keeps the row evicted and the entry queued when the server delete fails', async () => {
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    primeStore(seedThread(), [1]);

    await useMailStore.getState().deleteSelectedFromServer();

    expect(useMailStore.getState().deleteTombstones.size).toBe(1);
    expect(mockClearOps).not.toHaveBeenCalled();
  });

  // Custody's gold claim — "the vault copy is the only one left because WE
  // removed the server copy" — has to survive a reload, so it is written onto
  // the vault's index entry, not held in memory. Derivation used to infer it
  // from "uid missing from the active mailbox's set", which is a mailbox fact
  // wearing a server fact's clothes.
  it('stamps the vault entry serverDeleted once the server confirms', async () => {
    primeStore(seedThread(), [1]);

    await useMailStore.getState().deleteSelectedFromServer();

    expect(mockGetLocalIndexEntry).toHaveBeenCalledWith(ACCOUNT.id, 'INBOX', 1);
    expect(mockAppendLocalIndex).toHaveBeenCalledWith(
      ACCOUNT.id, 'INBOX',
      [expect.objectContaining({ uid: 1, serverDeleted: true })],
    );
    // The entry is re-appended, not replaced: local_index_append upserts by
    // uid, so anything the vault already knew has to ride along.
    expect(mockAppendLocalIndex.mock.calls[0][2][0].source).toBe('local');
  });

  it('writes no such stamp when the server delete failed', async () => {
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    primeStore(seedThread(), [1]);

    await useMailStore.getState().deleteSelectedFromServer();

    expect(mockAppendLocalIndex).not.toHaveBeenCalled();
  });

  // A Graph "uid" is the message's POSITION in the folder listing, so the
  // uid → Graph id map is only right while the folder has not changed since it
  // was written. An unresolvable id used to be logged as "skipping" and then
  // fall straight through to the success bookkeeping: the row disappeared, the
  // sidecar was pruned, and the message stayed on the server until the next
  // reload put it back. That is a delete that reports success and does nothing.
  it('treats an unresolvable Graph id as a failed delete, not a silent success', async () => {
    mockIsGraphAccount.mockReturnValue(true);
    mockGetGraphMessageId.mockReturnValue(null);
    primeStore(seedThread(), [1]);

    await useMailStore.getState().deleteSelectedFromServer();

    expect(mockGraphDeleteMessage).not.toHaveBeenCalled();
    // Tombstone lifted, sidecar unpruned — the reconcile puts the row back.
    expect(useMailStore.getState().deleteTombstones.size).toBe(0);
    expect(mockSaveEmailHeaders.mock.calls.some(c => c[4]?.removedUids?.includes(1))).toBe(false);
  });

  it('deletes the Graph message the row itself names, not the one the stale map names', async () => {
    mockIsGraphAccount.mockReturnValue(true);
    mockGetGraphMessageId.mockReturnValue('id-from-stale-map');
    const emails = seedThread();
    emails[0]._graphId = 'id-on-the-row';
    primeStore(emails, [1]);

    await useMailStore.getState().deleteSelectedFromServer();

    // A selection's Graph delete is one batched call per folder.
    expect(mockGraphDeleteMessages).toHaveBeenCalledTimes(1);
    expect(mockGraphDeleteMessages.mock.calls[0][1].items).toEqual([{ uid: 1, messageId: 'id-on-the-row' }]);
  });

  // The tombstone that hides a deleted row is store state, so a reload wipes it.
  // If the header sidecar still lists the uid, the row repaints as though it was
  // never deleted. loadEmails() cannot prune it either — it diffs the emails it
  // had against the server's, and the optimistic update already removed this uid
  // from both sides. The single-row deleteEmailFromServer has always pruned;
  // the bulk path did not, which is what an e2e reload assertion caught.
  it('prunes the deleted uid from the header sidecar so a reload cannot resurrect it', async () => {
    primeStore(seedThread(), [1]);

    await useMailStore.getState().deleteSelectedFromServer();

    const prune = mockSaveEmailHeaders.mock.calls.find(c => c[4]?.removedUids?.includes(1));
    expect(prune).toBeTruthy();
    expect(prune[0]).toBe(ACCOUNT.id);
    expect(prune[1]).toBe('INBOX');
    // The prune and the view's count, never the rows: re-sending the list
    // serialised the whole mailbox for every delete.
    expect(prune[2]).toEqual([]);
    expect(prune[3]).toBe(1);
  });

  // Mirror of the move case: a branch root is a real folder ('INBOX' itself on
  // bson73's INBOX-prefixed server, discussion #1), so the per-mailbox sidecar
  // must not be handed a list drawn from every folder in the scope.
  it('writes no header cache for the root of a branch listing', async () => {
    primeStore([{
      uid: 1, messageId: 'k1@mock', subject: 'Nested one', flags: [], from: { address: 'a@mock.test' },
      date: '2026-08-01T10:00:00Z', _accountId: ACCOUNT.id, _mailbox: 'Kunden.Company XY',
    }], []);
    useMailStore.setState({
      activeMailbox: 'Kunden',
      mailboxScope: { root: 'Kunden', paths: ['Kunden', 'Kunden.Company XY'] },
    });
    const state = useMailStore.getState();
    useMailStore.setState({ selectedEmailIds: new Set([selectionKey(state.emails[0], state)]) });

    await useMailStore.getState().deleteSelectedFromServer();

    expect(mockDeleteEmail).toHaveBeenCalledWith(ACCOUNT, 1, 'Kunden.Company XY');
    // The child folder the message lived in is pruned — rows only, no count:
    // the listing's total is the branch's, not the child's. The root gets
    // nothing at all.
    expect(mockSaveEmailHeaders).toHaveBeenCalledWith(ACCOUNT.id, 'Kunden.Company XY', [], null, { removedUids: [1] });
    expect(mockSaveEmailHeaders.mock.calls.some(c => c[1] === 'Kunden')).toBe(false);
  });

  // All Inboxes is a merge of each account's header cache. Skipping the
  // prune there left the row on disk, hidden only by a session tombstone — so
  // the next loadUnifiedInbox after an undo (which lifted it) repainted it.
  it('prunes the header cache of the folder a row came from in All Inboxes', async () => {
    const rows = seedThread().map(e => ({ ...e, _accountId: ACCOUNT.id, _mailbox: 'INBOX' }));
    primeStore(rows, [_selKey(rows[0])]);
    useMailStore.setState({ activeMailbox: 'UNIFIED', _sortedEmailsFingerprint: '' });
    useMailStore.getState().updateSortedEmails();

    await useMailStore.getState().deleteSelectedFromServer();

    expect(mockSaveEmailHeaders).toHaveBeenCalledWith(ACCOUNT.id, 'INBOX', [], null, { removedUids: [1] });
  });

  // The reader in All Inboxes is named by a full key. The batch compared it
  // with bare uids, so a deleted message stayed open in the reader.
  it('closes the reader showing a deleted row in All Inboxes', async () => {
    const rows = seedThread().map(e => ({ ...e, _accountId: ACCOUNT.id, _mailbox: 'INBOX' }));
    primeStore(rows, [_selKey(rows[0])]);
    useMailStore.setState({
      activeMailbox: 'UNIFIED', _sortedEmailsFingerprint: '',
      selectedEmailId: _selKey(rows[0]), selectedEmail: rows[0], selectedEmailSource: 'server',
    });
    useMailStore.getState().updateSortedEmails();

    await useMailStore.getState().deleteSelectedFromServer();

    const s = useMailStore.getState();
    expect(s.selectedEmailId).toBeNull();
    expect(s.selectedEmail).toBeNull();
    expect(s.selectedEmailSource).toBeNull();
    expect(s.sortedEmails.map(e => e.uid)).toEqual([2]);
  });

  // The reader draws an open thread from `selectedThread`, not from the id.
  it('closes an open thread whose only message the batch deleted', async () => {
    const rows = seedThread();
    primeStore(rows, [1]);
    useMailStore.setState({
      selectedEmailId: 1, selectedEmail: rows[0],
      selectedThread: { threadId: 'a@mock', subject: 'General', emails: [rows[0]], lastEmail: rows[0], messageCount: 1 },
    });

    await useMailStore.getState().deleteSelectedFromServer();

    expect(useMailStore.getState().selectedThread).toBeNull();
    expect(useMailStore.getState().selectedEmailId).toBeNull();
  });

  // The rows are hidden at the click, so the user is shown a finished delete
  // whatever happens next. The daemon's queue journals the delete before it
  // sends anything, so the submit goes out BEFORE the rows leave: from then on
  // a reload or a quit cannot lose it. The app keeps no journal of its own.
  it('submits the uids to the daemon queue before the rows go, and keeps no journal itself', async () => {
    const order = [];
    mockDeleteQueueSubmit.mockImplementation(async (group, opts) => {
      order.push(['submit', group, opts, useMailStore.getState().sortedEmails.length]);
      return fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), group);
    });
    mockDeleteEmail.mockImplementation(async () => { order.push(['delete']); });
    primeStore(seedThread(), [1, 2]);

    await useMailStore.getState().deleteSelectedFromServer();

    // Both messages named once, for Settings, in the one submit.
    const arg = { total: 2, messages: [expect.objectContaining({ uid: 1 }), expect.objectContaining({ uid: 2 })] };
    expect(order[0]).toEqual(['submit', { accountId: ACCOUNT.id, mailbox: 'INBOX', uids: [1, 2] }, { mode: 'auto', bin: true, arg }, 2]);
    expect(order.filter(o => o[0] === 'delete')).toHaveLength(2);
    expect(mockQueueOp).not.toHaveBeenCalled();
    expect(mockClearOps).not.toHaveBeenCalled();
    mockDeleteQueueSubmit.mockImplementation((...a) => fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a));
  });

  // The entry IS the delete once the server has refused it: the row is already
  // gone from the list, so clearing it would leave the message on the server
  // with nothing anywhere to finish the job. Settings lists what is still owed.
  it('keeps the journal entry when the server delete failed', async () => {
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    primeStore(seedThread(), [1]);

    await useMailStore.getState().deleteSelectedFromServer();

    expect(mockClearOps).not.toHaveBeenCalled();
  });

  // Same fact the single-row delete brings back, once per message: where each
  // one went, so a caller can offer an undo instead of a SEARCH per uid.
  it('reports the trash folder and uid for every message it deleted', async () => {
    mockDeleteEmail.mockResolvedValue({ success: true, trash: 'Trash', trashUid: 5 });
    primeStore(seedThread(), [1, 2]);

    const out = await useMailStore.getState().deleteSelectedFromServer();

    expect(out.deleted).toHaveLength(2);
    expect(out.deleted[0]).toMatchObject({ accountId: ACCOUNT.id, mailbox: 'INBOX', uid: 1, trash: 'Trash', trashUid: 5 });
    expect(out.deleted.map(d => d.uid)).toEqual([1, 2]);
  });

  it('offline: the rows go, the daemon queue keeps the delete, the server is not called', async () => {
    netOnline = false;
    // The daemon's own gate holds the send: it answers every uid owed.
    mockDeleteQueueSubmit.mockImplementationOnce(async ({ uids }) => ({ landed: [], queued: uids, dropped: [] }));
    primeStore(seedThread(), [1]);

    const out = await useMailStore.getState().deleteSelectedFromServer();

    expect(mockDeleteQueueSubmit).toHaveBeenCalledWith({ accountId: ACCOUNT.id, mailbox: 'INBOX', uids: [1] }, { mode: 'auto', bin: true, arg: {} });
    expect(mockDeleteEmail).not.toHaveBeenCalled();
    // Nothing was deleted, so nothing may be pruned — the daemon's replay
    // finishes the job, and the tombstone keeps the row off the list meanwhile.
    expect(mockQueueOp).not.toHaveBeenCalled();
    expect(mockSaveEmailHeaders.mock.calls.some(c => c[4]?.removedUids?.includes(1))).toBe(false);
    expect(useMailStore.getState().deleteTombstones.size).toBe(1);
    expect(useMailStore.getState().sortedEmails.map(e => e.uid)).toEqual([2]);
    expect(out.deleted).toEqual([]);
  });

  it('does not prune a uid whose server delete failed', async () => {
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    primeStore(seedThread(), [1]);

    await useMailStore.getState().deleteSelectedFromServer();

    expect(mockSaveEmailHeaders.mock.calls.some(c => c[4]?.removedUids?.includes(1))).toBe(false);
  });

  // "Delete from Server" promises the local copy survives. It does — the
  // .eml stays in Maildir — but nothing ever cleared the optimistic
  // tombstone, so the row stayed hidden for the rest of the session instead
  // of re-rendering as "Local only".
  it('re-renders a message with a surviving local copy as local-only after a successful server delete', async () => {
    const localCopy = seedThread()[0]; // uid 1, archived locally

    // A regression here previously threw inside the try block and got
    // silently absorbed by the pre-existing failure-path catch (plus a false
    // failure log). Guard it: no error logged. The folder is not reloaded: the
    // delete itself took uid 1 out of the uid set, which is what lifts the row.
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    useMailStore.setState({
      accounts: [ACCOUNT],
      activeAccountId: ACCOUNT.id,
      activeMailbox: 'INBOX',
      viewMode: 'all',
      emails: seedThread(),
      sentEmails: [],
      localEmails: [localCopy],
      savedEmailIds: new Set([`${ACCOUNT.id}:INBOX:1`]),
      archivedEmailIds: new Set([`${ACCOUNT.id}:INBOX:1`]),
      // Proven complete BEFORE the delete, and still holding uid 1 — so the
      // only thing that can make this row read local-only is the delete
      // itself taking uid 1 out of the set.
      serverUids: serverUids(new Set([1, 2]), { complete: true }),
      deleteTombstones: new Set(),
      totalEmails: 2,
      selectedEmailIds: new Set([1]),
      selectedEmail: null,
      selectedEmailId: null,
      loadEmails: vi.fn(),
      _sortedEmailsFingerprint: '',
    });
    invalidateChatAndThreadCaches();
    useMailStore.getState().updateSortedEmails();

    await useMailStore.getState().deleteSelectedFromServer();

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(useMailStore.getState().loadEmails).not.toHaveBeenCalled();
    expect(useMailStore.getState().deleteTombstones.size).toBe(0);
    expect([...useMailStore.getState().serverUids.uids]).toEqual([2]);
    expect(useMailStore.getState().serverUids.complete).toBe(true);
    const row = useMailStore.getState().sortedEmails.find(e => e.uid === 1);
    expect(row).toBeDefined();
    expect(row.source).toBe('local-only');

    consoleErrorSpy.mockRestore();
  });

  // The same tombstone is load-bearing for a message with NO local copy —
  // without it, a stale header-cache hydration on account/folder switch
  // could resurrect a row the server delete just removed.
  it('leaves the tombstone in place and the row absent for a message with no local copy', async () => {
    primeStore(seedThread(), [1]); // uid 1 not archived — primeStore seeds archivedEmailIds empty

    await useMailStore.getState().deleteSelectedFromServer();

    expect(useMailStore.getState().deleteTombstones.size).toBe(1);
    expect(useMailStore.getState().sortedEmails.find(e => e.uid === 1)).toBeUndefined();
  });
});

// The single-row delete behind the row menu, the viewer's delete button and the
// `#` shortcut. It used to hold the row on screen (and a modal over a backdrop)
// for the whole server round trip; the bulk paths never did.
describe('deleteEmailFromServer', () => {
  it('keeps a newly opened reader when the queue answers', async () => {
    let releaseQueue;
    let releaseDelete;
    mockDeleteQueueSubmit.mockImplementationOnce((...a) => new Promise(resolve => {
      releaseQueue = () => resolve(fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a));
    }));
    mockDeleteEmail.mockImplementationOnce(() => new Promise(resolve => { releaseDelete = resolve; }));
    primeStore(seedThread(), []);
    useMailStore.setState({ selectedEmailId: 1, selectedEmail: { uid: 1 } });

    const pending = useMailStore.getState().deleteEmailFromServer(1);
    await vi.waitFor(() => expect(releaseQueue).toBeTypeOf('function'));

    // The user can open another row while the daemon is still answering. The
    // delete must only clear the reader it started with, not this fresh
    // selection.
    useMailStore.setState({ selectedEmailId: 2, selectedEmail: { uid: 2 } });
    releaseQueue();
    await vi.waitFor(() => expect(releaseDelete).toBeTypeOf('function'));

    expect(useMailStore.getState().selectedEmailId).toBe(2);
    expect(useMailStore.getState().selectedEmail).toEqual({ uid: 2 });
    releaseDelete();
    await pending;

    expect(useMailStore.getState().selectedEmailId).toBe(2);
    expect(useMailStore.getState().selectedEmail).toEqual({ uid: 2 });
  });

  it('does not alter a same-UID reader after switching account while the queue answers', async () => {
    let releaseQueue;
    let releaseDelete;
    mockDeleteQueueSubmit.mockImplementationOnce((...a) => new Promise(resolve => {
      releaseQueue = () => resolve(fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a));
    }));
    mockDeleteEmail.mockImplementationOnce(() => new Promise(resolve => { releaseDelete = resolve; }));
    primeStore(seedThread(), []);
    useMailStore.setState({ selectedEmailId: 1, selectedEmail: { uid: 1 } });

    const pending = useMailStore.getState().deleteEmailFromServer(1);
    await vi.waitFor(() => expect(releaseQueue).toBeTypeOf('function'));

    // UID 1 is a different message in another account. The delete must keep
    // the switched-to view intact through both optimistic and confirmed work.
    const other = { ...seedThread()[0], subject: 'Other account message' };
    useMailStore.setState({
      accounts: [ACCOUNT, OTHER_ACCOUNT], activeAccountId: OTHER_ACCOUNT.id,
      activeMailbox: 'INBOX', emails: [other], sentEmails: [], totalEmails: 1,
      selectedEmailId: 1, selectedEmail: { uid: 1, subject: other.subject },
      _sortedEmailsFingerprint: '',
    });
    useMailStore.getState().updateSortedEmails();
    releaseQueue();
    await vi.waitFor(() => expect(releaseDelete).toBeTypeOf('function'));

    expect(useMailStore.getState().activeAccountId).toBe(OTHER_ACCOUNT.id);
    expect(useMailStore.getState().emails).toEqual([other]);
    expect(useMailStore.getState().selectedEmail).toEqual({ uid: 1, subject: other.subject });
    releaseDelete();
    await pending;

    expect(useMailStore.getState().activeAccountId).toBe(OTHER_ACCOUNT.id);
    expect(useMailStore.getState().emails).toEqual([other]);
    expect(useMailStore.getState().selectedEmail).toEqual({ uid: 1, subject: other.subject });
  });

  it('preserves another account when switching during archive lookup', async () => {
    let release;
    mockGetArchivedEmailIds.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    primeStore(seedThread(), []);
    useMailStore.setState({ selectedEmailId: 1, selectedEmail: { uid: 1 } });

    const pending = useMailStore.getState().deleteEmailFromServer(1);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const other = { ...seedThread()[0], subject: 'other-account' };
    useMailStore.setState({
      accounts: [ACCOUNT, OTHER_ACCOUNT], activeAccountId: OTHER_ACCOUNT.id,
      emails: [other], totalEmails: 1, selectedEmailId: 1, selectedEmail: other,
    });
    release(new Set());
    await pending;

    expect(useMailStore.getState().emails).toEqual([other]);
    expect(mockSaveEmailHeaders).toHaveBeenCalledWith(
      ACCOUNT.id, 'INBOX', [], null, { removedUids: [1] },
    );
  });

  it('does not persist a spanning view into the deleted mailbox cache', async () => {
    let release;
    mockGetArchivedEmailIds.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    primeStore(seedThread(), []);
    useMailStore.setState({ selectedEmailId: 1, selectedEmail: { uid: 1 } });

    const pending = useMailStore.getState().deleteEmailFromServer(1);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const other = {
      ...seedThread()[0], subject: 'other-account',
      _accountId: OTHER_ACCOUNT.id, _mailbox: 'INBOX',
    };
    useMailStore.setState({
      accounts: [ACCOUNT, OTHER_ACCOUNT], activeAccountId: OTHER_ACCOUNT.id,
      activeMailbox: 'UNIFIED', emails: [other], totalEmails: 1,
      selectedEmailId: _selKey(other), selectedEmail: other,
    });
    release(new Set());
    await pending;

    expect(useMailStore.getState().emails).toEqual([other]);
    expect(useMailStore.getState().totalEmails).toBe(1);
    expect(mockSaveEmailHeaders).toHaveBeenCalledWith(
      ACCOUNT.id, 'INBOX', [], null, { removedUids: [1] },
    );
  });

  it.each(['UNIFIED', 'subtree'])('decrements the count after an ordinary %s delete', async view => {
    const rows = seedThread().map(email => ({
      ...email, _accountId: ACCOUNT.id, _mailbox: view === 'UNIFIED' ? 'INBOX' : 'Kunden.Child',
    }));
    primeStore(rows, []);
    useMailStore.setState({
      activeMailbox: view === 'UNIFIED' ? 'UNIFIED' : 'Kunden',
      mailboxScope: view === 'UNIFIED' ? null : { root: 'Kunden', paths: ['Kunden', 'Kunden.Child'] },
      selectedThread: null, selectedEmailId: _selKey(rows[0]), selectedEmail: rows[0],
    });

    await useMailStore.getState().deleteEmailFromServer(_selKey(rows[0]));

    expect(useMailStore.getState().totalEmails).toBe(1);
  });

  it('does not persist subtree rows into the root mailbox cache', async () => {
    let release;
    mockDeleteEmail.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    primeStore(seedThread(), []);
    useMailStore.setState({ selectedThread: null, selectedEmailId: 1, selectedEmail: { uid: 1 } });

    const pending = useMailStore.getState().deleteEmailFromServer(1);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const child = {
      ...seedThread()[1], _accountId: ACCOUNT.id, _mailbox: 'INBOX.Child',
    };
    useMailStore.setState({
      mailboxScope: { root: 'INBOX', paths: ['INBOX', 'INBOX.Child'] },
      emails: [child], totalEmails: 1,
      selectedEmailId: _selKey(child), selectedEmail: child,
    });
    release();
    await pending;

    expect(mockSaveEmailHeaders).toHaveBeenCalledWith(
      ACCOUNT.id, 'INBOX', [], null, { removedUids: [1] },
    );
  });

  it('preserves bare folder rows after leaving unified during delete', async () => {
    let release;
    mockDeleteEmail.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const own = { ...seedThread()[0], _accountId: ACCOUNT.id, _mailbox: 'INBOX' };
    primeStore([own], []);
    useMailStore.setState({ activeMailbox: 'UNIFIED', selectedEmailId: _selKey(own), selectedEmail: own });

    const pending = useMailStore.getState().deleteEmailFromServer(_selKey(own));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const other = { ...seedThread()[0], subject: 'other-account' };
    useMailStore.setState({
      accounts: [ACCOUNT, OTHER_ACCOUNT], activeAccountId: OTHER_ACCOUNT.id,
      activeMailbox: 'INBOX', emails: [other], totalEmails: 1,
      selectedEmailId: 1, selectedEmail: other,
    });
    release();
    await pending;

    expect(useMailStore.getState().emails).toEqual([other]);
  });

  // A thread open at the click loses the message in the optimistic paint —
  // and a refusal no longer puts it back: the delete is still owed, so the
  // message stays gone until the daemon's replay says otherwise. What must NOT
  // happen is the reader jumping to another message.
  it('leaves the open thread pruned when the server refuses', async () => {
    let release;
    mockDeleteQueueSubmit.mockImplementationOnce((...a) => new Promise(resolve => {
      release = () => resolve(fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a));
    }));
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    const rows = seedThread();
    primeStore(rows, []);
    const thread = {
      threadId: 'a@mock', subject: 'General', emails: rows,
      lastEmail: rows[1], messageCount: 2,
    };
    useMailStore.setState({ selectedThread: thread, selectedEmailId: k(2), selectedEmail: null });

    const pending = useMailStore.getState().deleteEmailFromServer(k(1));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    await pending;

    expect(useMailStore.getState().selectedThread.emails.map(e => e.uid)).toEqual([2]);
    expect(useMailStore.getState().selectedEmailId).toBe(k(2));
  });

  // The count is part of the same paint as the row. It used to drop only once
  // the server answered — and never for an offline or queued delete.
  it('takes the row off the count before the server answers, and only once', async () => {
    let release;
    mockDeleteEmail.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    primeStore(seedThread(), []);

    const pending = useMailStore.getState().deleteEmailFromServer(1);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(useMailStore.getState().totalEmails).toBe(1);

    release();
    await pending;
    expect(useMailStore.getState().totalEmails).toBe(1);
  });

  it('offline: the count drops with the row', async () => {
    netOnline = false;
    primeStore(seedThread(), []);

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(useMailStore.getState().totalEmails).toBe(1);
  });

  it('pulls the row out of the list before the server answers', async () => {
    let release;
    mockDeleteEmail.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    primeStore(seedThread(), []);

    const pending = useMailStore.getState().deleteEmailFromServer(1);
    // Enough ticks for the workflow's dynamic store import and the optimistic
    // write, nowhere near enough for a server delete that has not been released.
    await new Promise(r => setTimeout(r, 0));

    expect(useMailStore.getState().sortedEmails.map(e => e.uid)).toEqual([2]);
    expect(mockDeleteEmail).toHaveBeenCalledWith(ACCOUNT, 1, 'INBOX');
    release();
    await pending;
  });

  // Only where nothing was journalled. A Graph delete is addressed by a
  // per-session message id, so there is no entry a later launch could finish —
  // keeping the row hidden there would lose the message from the list while it
  // sat on the server. IMAP keeps the row gone instead (see below).
  it('puts the row back when a Graph delete is refused', async () => {
    mockIsGraphAccount.mockReturnValue(true);
    mockGetGraphMessageId.mockReturnValue('graph-1');
    mockGraphDeleteMessage.mockRejectedValue(new Error('nope'));
    primeStore(seedThread(), []);

    await expect(useMailStore.getState().deleteEmailFromServer(1)).rejects.toThrow('nope');

    expect(useMailStore.getState().deleteTombstones.size).toBe(0);
    expect(useMailStore.getState().loadEmails).toHaveBeenCalled();
    expect(mockQueueOp).not.toHaveBeenCalled();
  });

  it('keeps the row evicted and queued when an IMAP delete is refused', async () => {
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    primeStore(seedThread(), []);

    await expect(useMailStore.getState().deleteEmailFromServer(1)).resolves.toBeUndefined();

    expect(useMailStore.getState().deleteTombstones.size).toBe(1);
    expect(useMailStore.getState().sortedEmails.map(e => e.uid)).toEqual([2]);
  });

  // The row vanishes before the server answers, so a reload in that window has
  // to leave something that finishes the job: the daemon's queue, which
  // journals the delete before it sends it, and clears it once it lands.
  it('submits the uid to the daemon queue before the row goes, and keeps no journal itself', async () => {
    primeStore(seedThread(), []);
    let onScreen = null;
    mockDeleteQueueSubmit.mockImplementationOnce(async (...a) => {
      onScreen = useMailStore.getState().sortedEmails.length;
      return fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a);
    });

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(mockDeleteQueueSubmit).toHaveBeenCalledWith({ accountId: 'acct1', mailbox: 'INBOX', uids: [1] }, { mode: 'auto', bin: true, arg: {} });
    expect(onScreen).toBe(2);
    expect(mockQueueOp).not.toHaveBeenCalled();
    expect(mockClearOps).not.toHaveBeenCalled();
  });

  it('keeps the journal when the delete fails, so the replay can finish it', async () => {
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    primeStore(seedThread(), []);

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(mockClearOps).not.toHaveBeenCalled();
  });

  // The bulk path stamps at its own call site; this one goes through
  // applyServerRemoval's `deletedByUs`. Two call sites, so two assertions —
  // commenting either one out has to turn something red.
  it('stamps the vault entry serverDeleted through applyServerRemoval', async () => {
    primeStore(seedThread(), []);

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(mockAppendLocalIndex).toHaveBeenCalledWith(
      ACCOUNT.id, 'INBOX',
      [expect.objectContaining({ uid: 1, serverDeleted: true })],
    );
  });

  it('leaves the vault entry unstamped when the server refuses', async () => {
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    primeStore(seedThread(), []);

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(mockAppendLocalIndex).not.toHaveBeenCalled();
  });

  it('lifts only the exact tombstone after a durable vault check confirms the local copy', async () => {
    mockGetArchivedEmailIds.mockResolvedValue(new Set([1]));
    const localCopy = { ...seedThread()[0], _accountId: ACCOUNT.id, _mailbox: 'INBOX', source: 'local', serverDeleted: false };
    primeStore(seedThread(), []);
    useMailStore.setState({ localEmails: [localCopy], archivedEmailIds: new Set([`${ACCOUNT.id}:INBOX:1`]), deleteTombstones: new Set(['other-account|INBOX|1']) });

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(useMailStore.getState().deleteTombstones.has('acct1|INBOX|1')).toBe(false);
    expect(useMailStore.getState().deleteTombstones.has('other-account|INBOX|1')).toBe(true);
    expect(useMailStore.getState().sortedEmails.find(row => row.uid === 1)?.source).toBe('local-only');
  });

  it('keeps the tombstone for a local-only row when its physical file is gone', async () => {
    mockGetArchivedEmailIds.mockResolvedValue(new Set());
    const staleLocal = { ...seedThread()[0], _accountId: ACCOUNT.id, _mailbox: 'INBOX', source: 'local-only', _localStaged: true, serverDeleted: false };
    primeStore(seedThread(), []);
    useMailStore.setState({ emails: [staleLocal, ...seedThread().slice(1)], localEmails: [staleLocal], archivedEmailIds: new Set() });
    const oldTauri = window.__TAURI__;
    // messageMutations.js still gates the local-only delete on the presence
    // of window.__TAURI__.core.invoke, even though the call itself now goes
    // through the mocked transport.js send() above.
    window.__TAURI__ = { core: { invoke: () => {} } };
    mockSend.mockResolvedValue({ success: true });

    await useMailStore.getState().deleteEmailFromServer(1, { skipRefresh: true });

    expect(mockSend).toHaveBeenCalledWith('maildir_delete', expect.objectContaining({ uid: 1 }));
    expect(useMailStore.getState().deleteTombstones.has('acct1|INBOX|1')).toBe(true);
    expect(useMailStore.getState().sortedEmails.find(row => row.uid === 1)).toBeUndefined();
    window.__TAURI__ = oldTauri;
  });

  it('clears the viewer when the deleted row was the open email', async () => {
    primeStore(seedThread(), []);
    useMailStore.setState({ selectedEmailId: 1, selectedEmail: { uid: 1 } });

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(useMailStore.getState().selectedEmailId).toBeNull();
    expect(useMailStore.getState().selectedEmail).toBeNull();
  });

  it('uses an explicit foreign search-result location without mutating the active row with the same uid', async () => {
    const activeRow = { ...seedThread()[0], _accountId: ACCOUNT.id, _mailbox: 'INBOX' };
    primeStore([activeRow], []);
    useMailStore.setState({
      accounts: [ACCOUNT, OTHER_ACCOUNT],
      selectedEmailId: 1,
      selectedEmail: activeRow,
    });

    await useMailStore.getState().deleteEmailFromServer(1, {
      accountId: OTHER_ACCOUNT.id,
      mailboxOverride: 'Sent',
      skipRefresh: true,
    });

    expect(mockDeleteQueueSubmit).toHaveBeenCalledWith({ accountId: OTHER_ACCOUNT.id, mailbox: 'Sent', uids: [1] }, expect.objectContaining({ mode: 'auto' }));
    expect(mockDeleteEmail).toHaveBeenCalledWith(OTHER_ACCOUNT, 1, 'Sent');
    expect(useMailStore.getState().emails).toEqual([activeRow]);
    expect(useMailStore.getState().selectedEmailId).toBe(1);
    expect(useMailStore.getState().selectedEmail).toBe(activeRow);
  });

  it('keeps another UID open when an explicit delete targets the same account and folder', async () => {
    const target = { ...seedThread()[0], _accountId: OTHER_ACCOUNT.id, _mailbox: 'Sent' };
    const open = { ...seedThread()[1], _accountId: OTHER_ACCOUNT.id, _mailbox: 'Sent' };
    primeStore([target, open], []);
    useMailStore.setState({
      accounts: [ACCOUNT, OTHER_ACCOUNT], activeAccountId: OTHER_ACCOUNT.id, activeMailbox: 'Sent',
      selectedEmailId: 2, selectedEmail: open,
    });

    await useMailStore.getState().deleteEmailFromServer(1, {
      accountId: OTHER_ACCOUNT.id,
      mailboxOverride: 'Sent',
      skipRefresh: true,
    });

    expect(useMailStore.getState().selectedEmailId).toBe(2);
    expect(useMailStore.getState().selectedEmail).toBe(open);
  });
});

// settings.behavior.afterDeleting. The default ('none') is the case above:
// the reader closes. These are the opt-in half.
describe('deleteEmailFromServer with "select the next email" on', () => {
  const order = () => useMailStore.getState().sortedEmails.map(e => e.uid);

  it('opens the row below the deleted one', async () => {
    afterDeleteSelect = 'next';
    primeStore(seedThread(), []);
    const [open, below] = order();
    useMailStore.setState({ selectedEmailId: k(open), selectedEmail: { uid: open } });

    await useMailStore.getState().deleteEmailFromServer(k(open));

    expect(useMailStore.getState().selectedEmailId).toBe(k(below));
  });

  // Nothing below the last row, and closing the reader there would punish the
  // user for deleting from the bottom of the list.
  it('falls back to the row above when the deleted one was last', async () => {
    afterDeleteSelect = 'next';
    primeStore(seedThread(), []);
    const [above, open] = order();
    useMailStore.setState({ selectedEmailId: k(open), selectedEmail: { uid: open } });

    await useMailStore.getState().deleteEmailFromServer(k(open));

    expect(useMailStore.getState().selectedEmailId).toBe(k(above));
  });

  it('leaves the reader alone when the deleted row was not the open one', async () => {
    afterDeleteSelect = 'next';
    primeStore(seedThread(), []);
    const [open, other] = order();
    useMailStore.setState({ selectedEmailId: k(open), selectedEmail: { uid: open } });

    await useMailStore.getState().deleteEmailFromServer(k(other));

    expect(useMailStore.getState().selectedEmailId).toBe(k(open));
  });

  // The checkbox path clears the reader the same way, so it answers to the
  // same setting — and it has to skip every row the batch is taking, not just
  // the open one.
  it('applies to the selection bar\'s delete too', async () => {
    afterDeleteSelect = 'next';
    primeStore(seedThread(), []);
    const [open, below] = order();
    useMailStore.setState({
      selectedEmailIds: new Set([k(open)]),
      selectedEmailId: k(open),
      selectedEmail: { uid: open },
    });

    await useMailStore.getState().deleteSelectedFromServer();

    expect(useMailStore.getState().selectedEmailId).toBe(k(below));
  });

  it('closes the reader when the batch takes every row', async () => {
    afterDeleteSelect = 'next';
    primeStore(seedThread(), []);
    const [open, other] = order();
    useMailStore.setState({
      selectedEmailIds: new Set([k(open), k(other)]),
      selectedEmailId: k(open),
      selectedEmail: { uid: open },
    });

    await useMailStore.getState().deleteSelectedFromServer();

    expect(useMailStore.getState().selectedEmailId).toBeNull();
  });
});

// The other answers to settings.behavior.afterDeleting: a direction, and
// "unread only".
describe('deleteEmailFromServer with the other "after deleting" choices', () => {
  const three = () => [
    { uid: 1, messageId: 'a@mock', subject: 'One', flags: [], from: { address: 'a@mock.test' }, date: '2026-08-01T10:00:00Z' },
    { uid: 2, messageId: 'b@mock', subject: 'Two', flags: ['\\Seen'], from: { address: 'b@mock.test' }, date: '2026-08-02T10:00:00Z' },
    { uid: 3, messageId: 'c@mock', subject: 'Three', flags: [], from: { address: 'c@mock.test' }, date: '2026-08-03T10:00:00Z' },
  ];
  const order = () => useMailStore.getState().sortedEmails.map(e => e.uid);
  const openAndDelete = async (uid) => {
    useMailStore.setState({ selectedEmailId: k(uid), selectedEmail: { uid } });
    await useMailStore.getState().deleteEmailFromServer(k(uid));
    return useMailStore.getState().selectedEmailId;
  };

  it('"previous" opens the row above the deleted one', async () => {
    afterDeleteSelect = 'previous';
    primeStore(three(), []);
    const [above, open] = order();
    expect(await openAndDelete(open)).toBe(k(above));
  });

  it('"next unread" passes over a read row', async () => {
    afterDeleteSelect = 'nextUnread';
    primeStore(three(), []);
    // Newest first: 3, 2 (read), 1.
    expect(order()).toEqual([3, 2, 1]);
    expect(await openAndDelete(3)).toBe(k(1));
  });

  it('"previous unread" passes over a read row', async () => {
    afterDeleteSelect = 'previousUnread';
    primeStore(three(), []);
    expect(await openAndDelete(1)).toBe(k(3));
  });
});

// With nothing opened, j/k used to start again from the top of the list. The
// deleted message keeps the place instead (useAppShortcuts reads it).
describe('the place a delete leaves in the list', () => {
  it('is the deleted open message, in the view it was deleted from', async () => {
    primeStore(seedThread(), []);
    const [open] = useMailStore.getState().sortedEmails.map(e => e.uid);
    const opened = useMailStore.getState().sortedEmails.find(e => e.uid === open);
    useMailStore.setState({ selectedEmailId: k(open), selectedEmail: opened });

    await useMailStore.getState().deleteEmailFromServer(k(open));

    const { readerAnchor } = useMailStore.getState();
    expect(readerAnchor?.email?.uid).toBe(open);
    expect(readerAnchor?.view).toBe(viewId(useMailStore.getState()));
  });

  it('is not kept when the delete opened another message', async () => {
    afterDeleteSelect = 'next';
    primeStore(seedThread(), []);
    const [open] = useMailStore.getState().sortedEmails.map(e => e.uid);
    useMailStore.setState({ selectedEmailId: k(open), selectedEmail: { uid: open }, readerAnchor: { view: 'stale', email: {} } });

    await useMailStore.getState().deleteEmailFromServer(k(open));

    expect(useMailStore.getState().readerAnchor).toBeNull();
  });
});

describe('moveEmails', () => {
  it('drops the moved rows from the rendered list without waiting for a reload', async () => {
    primeStore(seedThread(), [1]);

    await useMailStore.getState().moveEmails([k(1)], 'Archive');

    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [1], 'INBOX', 'Archive', expect.any(Array));
    expect(useMailStore.getState().sortedEmails.map(e => e.uid)).toEqual([2]);
    expect(useMailStore.getState().selectedEmailIds.size).toBe(0);
    // The prune and the count, never the remaining rows.
    expect(mockSaveEmailHeaders).toHaveBeenCalledWith(ACCOUNT.id, 'INBOX', [], 1, { removedUids: [1] });
  });

  // The row menu, the bulk bar and the M shortcut hand this workflow SELECTION
  // KEYS — what the checkbox writes (selectionKey): the full
  // `account:folder:uid`. A merged-in row's key once went
  // straight through to `imap_move_emails`, whose `uids` is a Vec<u32>:
  //
  //   invalid args `uids` for command `imap_move_emails`: invalid type:
  //   string "e7ce0440-…:INBOX:34363", expected u32
  //
  // (bson73, discussion #1, 2026-09-03.) A key names a message; the wire wants
  // the uid, under the folder the key names.
  const MAILBOXES = [
    { name: 'INBOX', path: 'INBOX', children: [] },
    { name: 'Sent', path: 'Sent', specialUse: '\\Sent', children: [] },
  ];
  const onlyNumbersReachedTheWire = () => {
    for (const [, uids] of mockMoveEmails.mock.calls) {
      for (const u of uids) expect(typeof u).toBe('number');
    }
  };

  it('moves a merged Sent copy under Sent and the folder\'s own message under INBOX, never a key', async () => {
    primeStore(seedThread(), []);
    useMailStore.setState({
      mailboxes: MAILBOXES,
      sentEmails: [{
        uid: 1, messageId: 's@mock', subject: 'Sent copy', flags: ['\\Seen'],
        from: { address: 'me@mock.test' }, date: '2026-08-03T10:00:00Z',
        _accountId: ACCOUNT.id, _fromSentFolder: true, _mailbox: 'Sent',
      }],
    });
    const state = useMailStore.getState();
    // What a thread row's menu hands over: each message by its full key, the
    // INBOX message under INBOX and the merged Sent copy under Sent.
    const keys = [state.emails[0], state.sentEmails[0]].map(e => selectionKey(e, state));
    expect(keys).toEqual([k(1), `${ACCOUNT.id}:Sent:1`]);

    await state.moveEmails(keys, 'Archive');

    expect(mockMoveEmails).toHaveBeenCalledTimes(2);
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [1], 'INBOX', 'Archive', expect.any(Array));
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [1], 'Sent', 'Archive', expect.any(Array));
    onlyNumbersReachedTheWire();
    // Both rows leave the list; INBOX's uid 2 is untouched.
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([2]);
    expect(useMailStore.getState().sentEmails).toEqual([]);
  });

  it('moves a row from another folder under that folder, not the one on screen', async () => {
    // A search hit: the list shows INBOX.Technik, the row came from INBOX.
    primeStore([{
      uid: 34363, messageId: 'h@mock', subject: 'Hetzner status', flags: [],
      from: { address: 'status@hetzner.test' }, date: '2026-09-01T10:00:00Z', _mailbox: 'INBOX',
    }], []);
    useMailStore.setState({ activeMailbox: 'INBOX.Technik', mailboxes: MAILBOXES });
    const state = useMailStore.getState();
    const key = selectionKey(state.emails[0], state);
    expect(key).toBe(`${ACCOUNT.id}:INBOX:34363`);

    await state.moveEmails([key], 'INBOX.Technik.Hetzner Server');

    expect(mockMoveEmails).toHaveBeenCalledTimes(1);
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [34363], 'INBOX', 'INBOX.Technik.Hetzner Server', expect.any(Array));
    onlyNumbersReachedTheWire();
    expect(useMailStore.getState().emails).toEqual([]);
  });

  it('moves a branch listing folder by folder', async () => {
    // A subtree list spans folders; the same uid can name a message in each.
    primeStore([
      { uid: 1, messageId: 'k1@mock', subject: 'Nested one', flags: [], from: { address: 'a@mock.test' },
        date: '2026-08-01T10:00:00Z', _accountId: ACCOUNT.id, _mailbox: 'Kunden' },
      { uid: 1, messageId: 'k2@mock', subject: 'Nested two', flags: [], from: { address: 'b@mock.test' },
        date: '2026-08-02T10:00:00Z', _accountId: ACCOUNT.id, _mailbox: 'Kunden.Company XY' },
    ], []);
    useMailStore.setState({
      activeMailbox: 'Kunden',
      mailboxScope: { root: 'Kunden', paths: ['Kunden', 'Kunden.Company XY'] },
    });
    const state = useMailStore.getState();
    const keys = state.emails.map(e => selectionKey(e, state));
    expect(keys).toEqual([`${ACCOUNT.id}:Kunden:1`, `${ACCOUNT.id}:Kunden.Company XY:1`]);

    await state.moveEmails(keys, 'Archive');

    expect(mockMoveEmails).toHaveBeenCalledTimes(2);
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [1], 'Kunden', 'Archive', expect.any(Array));
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [1], 'Kunden.Company XY', 'Archive', expect.any(Array));
    onlyNumbersReachedTheWire();
    expect(useMailStore.getState().emails).toEqual([]);
  });

  it('does not write a branch listing into the root folder\'s header cache', async () => {
    // The branch root is a REAL folder — 'Kunden' here, plain 'INBOX' on
    // bson73's INBOX-prefixed server (discussion #1) — and the sidecar is per
    // (account, mailbox). Writing the merged multi-folder rows and the branch
    // total into it is what the next single-folder load paints cache-first,
    // which is the "the moved mail is still in the inbox" half of that report.
    primeStore([
      { uid: 1, messageId: 'k1@mock', subject: 'Nested one', flags: [], from: { address: 'a@mock.test' },
        date: '2026-08-01T10:00:00Z', _accountId: ACCOUNT.id, _mailbox: 'Kunden' },
      { uid: 1, messageId: 'k2@mock', subject: 'Nested two', flags: [], from: { address: 'b@mock.test' },
        date: '2026-08-02T10:00:00Z', _accountId: ACCOUNT.id, _mailbox: 'Kunden.Company XY' },
    ], []);
    useMailStore.setState({
      activeMailbox: 'Kunden',
      mailboxScope: { root: 'Kunden', paths: ['Kunden', 'Kunden.Company XY'] },
    });
    const state = useMailStore.getState();

    await state.moveEmails(state.emails.map(e => selectionKey(e, state)), 'Archive');

    // Only the moved uids, each cut from the folder it is filed in: no listing
    // rows, no total, and nothing under the branch root's name for another folder's row.
    expect(mockSaveEmailHeaders.mock.calls).toEqual([
      ['acct1', 'Kunden', [], null, { removedUids: [1] }],
      ['acct1', 'Kunden.Company XY', [], null, { removedUids: [1] }],
    ]);
  });

  it('re-lists the branch after the move instead of collapsing to its root', async () => {
    // loadEmails() is single-mailbox by construction, so the reload after a
    // move silently replaced the branch listing with the root folder alone —
    // while the heading still said "across N folders". bson73 moved one mail
    // out of a Kunden subfolder and watched the other subfolders vanish.
    // The real workflow, not primeStore's stub: the delegation is the point.
    const loadSubtree = vi.fn().mockResolvedValue(undefined);
    primeStore([
      { uid: 1, messageId: 'k1@mock', subject: 'Nested one', flags: [], from: { address: 'a@mock.test' },
        date: '2026-08-01T10:00:00Z', _accountId: ACCOUNT.id, _mailbox: 'Kunden.Company XY' },
    ], []);
    useMailStore.setState({
      activeMailbox: 'Kunden',
      mailboxScope: { root: 'Kunden', paths: ['Kunden', 'Kunden.Company XY'] },
      loadEmails: realLoadEmails,
      loadSubtree,
    });
    const state = useMailStore.getState();

    await state.moveEmails([selectionKey(state.emails[0], state)], 'Archive');

    // The reload is fire-and-forget — moveEmails does not await it.
    await vi.waitFor(() => expect(loadSubtree).toHaveBeenCalledWith(ACCOUNT.id, 'Kunden'));
    expect(useMailStore.getState().mailboxScope?.root).toBe('Kunden');
  });

  it('drops a moved search hit from the results list', async () => {
    // The reporter's path: an all-folders search from Sent lists INBOX hits,
    // each under the folder it came from.
    const hit = {
      uid: 42, messageId: 'x@mock', subject: 'Cross folder thread check', flags: [],
      from: { address: 'partner@example.com' }, date: '2026-09-01T10:00:00Z',
      _accountId: ACCOUNT.id, _mailbox: 'INBOX', source: 'server-search',
    };
    primeStore([], []);
    useMailStore.setState({ activeMailbox: 'Sent', mailboxes: MAILBOXES });
    const { useSearchStore } = await import('../../../stores/searchStore');
    useSearchStore.getState().clearSearch();
    useSearchStore.setState({ searchActive: true, searchResults: [hit] });
    const state = useMailStore.getState();
    const key = selectionKey(hit, state);
    expect(key).toBe(`${ACCOUNT.id}:INBOX:42`);

    await state.moveEmails([key], 'Archive');

    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [42], 'INBOX', 'Archive', expect.any(Array));
    expect(useSearchStore.getState().searchResults).toEqual([]);
    useSearchStore.setState({ searchActive: false, searchResults: [] });
  });

  it('keeps a moved indexed search copy gone across later progress frames', async () => {
    primeStore([], []);
    useMailStore.setState({ activeMailbox: 'Sent', mailboxes: MAILBOXES });
    const { useSearchStore } = await import('../../../stores/searchStore');
    useSearchStore.getState().clearSearch();
    const indexedHit = {
      uid: 42, messageId: 'moved@mock', subject: 'Moved indexed copy', flags: [],
      from: { address: 'partner@example.com' }, date: '2026-09-03T10:00:00Z',
      _accountId: ACCOUNT.id, _mailbox: 'INBOX', source: 'local',
    };
    const otherIndexedHit = {
      uid: 43, messageId: 'other@mock', subject: 'Other indexed copy', flags: [],
      from: { address: 'partner@example.com' }, date: '2026-09-02T10:00:00Z',
      _accountId: ACCOUNT.id, _mailbox: 'INBOX', source: 'local',
    };
    const scanHit = {
      uid: 44, messageId: 'scan@mock', subject: 'Fallback copy', flags: [],
      from: { address: 'partner@example.com' }, date: '2026-09-01T10:00:00Z',
      _accountId: ACCOUNT.id, _mailbox: 'Archive', source: 'local',
    };
    const serverHit = {
      uid: 45, messageId: 'server@mock', subject: 'Server copy', flags: [],
      from: { address: 'partner@example.com' }, date: '2026-08-31T10:00:00Z',
      _accountId: ACCOUNT.id, _mailbox: 'INBOX', source: 'server-search',
    };
    useSearchStore.setState({
      searchActive: true, activeSearchId: 'move-search', isSearching: true, searchSnapshot: {},
    });
    const send = (sequence, extra = {}) => useSearchStore.getState().handleSearchProgress({
      searchId: 'move-search', sequence, rows: [], lane: 'local', completed: sequence,
      total: 4, localMode: null, fallbackReason: null, coverage: null, failures: [],
      terminal: null, errorKey: null, ...extra,
    });
    send(1, {
      rows: [indexedHit, otherIndexedHit], localMode: 'index', replaceIndexAccountId: ACCOUNT.id,
    });
    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toContain('Moved indexed copy');
    send(2, { rows: [scanHit], localMode: 'scan' });
    send(3, { rows: [serverHit], lane: 'server' });

    const state = useMailStore.getState();
    const key = selectionKey(indexedHit, state);
    expect(key).toBe(`${ACCOUNT.id}:INBOX:42`);
    await state.moveEmails([key], 'Archive');
    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toEqual([
      'Other indexed copy', 'Fallback copy', 'Server copy',
    ]);

    send(4, { terminal: 'complete' });
    send(5, {
      rows: [indexedHit, otherIndexedHit], localMode: 'index', replaceIndexAccountId: ACCOUNT.id,
    });

    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toEqual([
      'Other indexed copy', 'Fallback copy', 'Server copy',
    ]);
    useSearchStore.getState().clearSearch();
  });

  it('uses the move-time mailbox when the active scope changes before the move resolves', async () => {
    primeStore([], []);
    useMailStore.setState({ activeMailbox: 'Sent', mailboxes: MAILBOXES });
    const { useSearchStore } = await import('../../../stores/searchStore');
    useSearchStore.getState().clearSearch();
    const inboxCopy = {
      uid: 42, messageId: 'inbox-copy@mock', subject: 'Inbox copy', flags: [],
      from: { address: 'partner@example.com' }, date: '2026-09-02T10:00:00Z',
      _accountId: ACCOUNT.id, _mailbox: 'INBOX', source: 'local',
    };
    const archiveCopy = {
      uid: 42, messageId: 'archive-copy@mock', subject: 'Archive copy', flags: [],
      from: { address: 'partner@example.com' }, date: '2026-09-01T10:00:00Z',
      _accountId: ACCOUNT.id, _mailbox: 'Archive', source: 'local',
    };
    useSearchStore.setState({
      searchActive: true, activeSearchId: 'moving-scope', isSearching: true, searchSnapshot: {},
    });
    useSearchStore.getState().handleSearchProgress({
      searchId: 'moving-scope', sequence: 1, lane: 'local', localMode: 'index',
      replaceIndexAccountId: ACCOUNT.id, rows: [inboxCopy, archiveCopy],
    });

    let finishMove;
    mockMoveEmails.mockImplementationOnce(() => new Promise(resolve => { finishMove = resolve; }));
    const moveKey = selectionKey(archiveCopy, useMailStore.getState());
    expect(moveKey).toBe(`${ACCOUNT.id}:Archive:42`);
    const pendingMove = useMailStore.getState().moveEmails([moveKey], 'Filed');
    await vi.waitFor(() => expect(mockMoveEmails).toHaveBeenCalledOnce());
    useMailStore.setState({ activeMailbox: 'Archive' });
    finishMove({ newUids: [84] });
    await pendingMove;

    const cumulative = useSearchStore.getState().handleSearchProgress;
    cumulative({
      searchId: 'moving-scope', sequence: 2, lane: 'local', localMode: 'index',
      replaceIndexAccountId: ACCOUNT.id, rows: [inboxCopy, archiveCopy],
    });
    expect(useSearchStore.getState().searchResults.map(row => row._mailbox)).toEqual(['INBOX']);
    useSearchStore.getState().clearSearch();
  });

  it('skips a key that names no row it can place, and moves the rest', async () => {
    primeStore(seedThread(), []);
    const state = useMailStore.getState();

    await state.moveEmails([k(1), 'no-such-account:INBOX:9'], 'Archive');

    expect(mockMoveEmails).toHaveBeenCalledTimes(1);
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [1], 'INBOX', 'Archive', expect.any(Array));
    onlyNumbersReachedTheWire();
  });

  // A move is several server round trips with nothing on screen: the rows
  // vanish from the list at once and the run itself is invisible. Same tally
  // shape as an archive, painted into the same bottom-right toast.
  it('reports progress per group and replaces the final count with one undo confirmation', async () => {
    primeStore(seedThread(), []);
    useMailStore.setState({
      mailboxes: MAILBOXES,
      sentEmails: [{
        uid: 1, messageId: 's@mock', subject: 'Sent copy', flags: ['\\Seen'],
        from: { address: 'me@mock.test' }, date: '2026-08-03T10:00:00Z',
        _accountId: ACCOUNT.id, _fromSentFolder: true, _mailbox: 'Sent',
      }],
    });
    const state = useMailStore.getState();
    const keys = [state.emails[0], state.sentEmails[0]].map(e => selectionKey(e, state));

    let midRun;
    mockMoveEmails.mockImplementationOnce(() => {
      midRun = useMailStore.getState().moveProgress;
    });

    await state.moveEmails(keys, 'Archive');

    expect(midRun).toEqual({ total: 2, completed: 0, errors: 0, active: true, folder: 'Archive' });
    expect(useMailStore.getState().moveProgress).toBeNull();
    expect(useMailStore.getState().undo).toMatchObject({
      labelKey: 'undo.moved',
      labelParams: { count: 2, folder: 'Archive' },
    });
  });

  it('clears the progress toast when a group fails, and still throws', async () => {
    primeStore(seedThread(), []);
    mockMoveEmails.mockRejectedValueOnce(new Error('MOVE refused'));

    await expect(useMailStore.getState().moveEmails([k(1)], 'Archive')).rejects.toThrow('MOVE refused');

    expect(useMailStore.getState().moveProgress).toBe(null);
  });

  it('shows no progress toast for a selection that resolves to no group', async () => {
    primeStore(seedThread(), []);

    await useMailStore.getState().moveEmails(['no-such-account:INBOX:9'], 'Archive');

    expect(mockMoveEmails).not.toHaveBeenCalled();
    expect(useMailStore.getState().moveProgress).toBe(null);
  });
});

// The reader's thread is a snapshot from buildThreads that nothing re-derives.
// Deleting one of its messages used to leave that message in the open thread
// as a ghost row — or, when it was the newest one (the one selectedEmailId
// names), close the whole thread over a single message.
describe('deleteEmailFromServer with a thread open', () => {
  const openThread = (emails) => {
    const lastEmail = emails[emails.length - 1];
    useMailStore.setState({
      selectedThread: { threadId: 'a@mock', subject: 'General', emails, lastEmail, messageCount: emails.length },
      selectedEmailId: selectionKey(lastEmail, useMailStore.getState()),
    });
  };

  it('takes the deleted message out of the open thread and keeps the rest open', async () => {
    const emails = seedThread();
    primeStore(emails, []);
    openThread(emails);

    await useMailStore.getState().deleteEmailFromServer(k(2));

    const thread = useMailStore.getState().selectedThread;
    expect(thread.emails.map(e => e.uid)).toEqual([1]);
    expect(thread.messageCount).toBe(1);
    expect(thread.lastEmail.uid).toBe(1);
    // The list row stays open: the key now names a surviving message.
    expect(useMailStore.getState().selectedEmailId).toBe(k(1));
  });

  it('closes the reader only when the thread has no message left', async () => {
    const emails = seedThread();
    primeStore(emails, []);
    openThread([emails[0]]);

    await useMailStore.getState().deleteEmailFromServer(k(1));

    expect(useMailStore.getState().selectedThread).toBeNull();
    expect(useMailStore.getState().selectedEmailId).toBeNull();
  });

  it('leaves an open thread alone when the deleted message is not in it', async () => {
    const emails = seedThread();
    primeStore(emails, []);
    openThread([emails[1]]);
    const before = useMailStore.getState().selectedThread;

    await useMailStore.getState().deleteEmailFromServer(k(1));

    expect(useMailStore.getState().selectedThread).toBe(before);
  });

  it('matches the message by folder: a merged Sent copy sharing the uid stays in the thread', async () => {
    const emails = seedThread();
    const sentCopy = {
      uid: 1, messageId: 's@mock', subject: 'Re: General', flags: ['\\Seen'],
      from: { address: 'me@mock.test' }, date: '2026-08-03T10:00:00Z',
      _accountId: ACCOUNT.id, _fromSentFolder: true, _mailbox: 'Sent',
    };
    primeStore(emails, []);
    useMailStore.setState({
      mailboxes: [
        { name: 'INBOX', path: 'INBOX', children: [] },
        { name: 'Sent', path: 'Sent', specialUse: '\\Sent', children: [] },
      ],
      sentEmails: [sentCopy],
    });
    openThread([emails[0], sentCopy]);
    useMailStore.setState({ selectedEmailId: k(1) });

    await useMailStore.getState().deleteEmailFromServer(k(1));

    const thread = useMailStore.getState().selectedThread;
    expect(thread.emails).toEqual([sentCopy]);
    expect(useMailStore.getState().selectedEmailId).toBe(_selKey(sentCopy));
  });

  // The optimistic prune stands: the entry is queued, so the message is gone
  // as far as the user is concerned until the replay says otherwise.
  it('leaves the message out of the open thread when the server refuses', async () => {
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    const emails = seedThread();
    primeStore(emails, []);
    openThread(emails);

    await useMailStore.getState().deleteEmailFromServer(k(2));

    expect(useMailStore.getState().selectedThread.emails.map(e => e.uid)).toEqual([1]);
    expect(mockClearOps).not.toHaveBeenCalled();
  });

  it('does not reopen a thread the user has already left when the server refuses', async () => {
    let reject;
    // Once: the workflow re-sends a refused delete, and a second hanging
    // promise would never settle. The retry fails outright.
    mockDeleteEmail.mockImplementationOnce(() => new Promise((_, r) => { reject = r; }));
    mockDeleteEmail.mockRejectedValue(new Error('nope'));
    const emails = seedThread();
    primeStore(emails, []);
    openThread(emails);

    const pending = useMailStore.getState().deleteEmailFromServer(k(2));
    await vi.waitFor(() => expect(reject).toBeTypeOf('function'));
    useMailStore.getState().closeEmail();
    reject(new Error('nope'));
    await pending;

    expect(useMailStore.getState().selectedThread).toBeNull();
    expect(useMailStore.getState().selectedEmailId).toBeNull();
  });
});

// ── the reader across an in-flight mutation ──
//
// Every one of these workflows decides the reader's fate from a snapshot taken
// BEFORE its round trip. Delete a message, open another one while the server is
// still answering, and the answer closed the one the user is reading. Nothing
// covered that window, which is how all four paths drifted into the same bug.
//
// The race is deterministic without timers: the user's click is fired from
// inside the mocked server call, so it always lands after the workflow's
// snapshot and always before the workflow writes the reader.
describe('a finished mutation does not close a message opened while it ran', () => {
  const openFirst = () => useMailStore.setState({
    selectedEmailId: 1, selectedEmail: { uid: 1 }, selectedThread: null,
  });
  const clickSecond = () => useMailStore.setState({ selectedEmailId: 2, selectedEmail: { uid: 2 } });
  const stillOnSecond = () => {
    expect(useMailStore.getState().selectedEmailId).toBe(2);
    expect(useMailStore.getState().selectedEmail).toEqual({ uid: 2 });
  };

  it('the single delete', async () => {
    primeStore(seedThread(), []);
    openFirst();
    mockDeleteEmail.mockImplementationOnce(async () => { clickSecond(); });

    await useMailStore.getState().deleteEmailFromServer(1);

    stillOnSecond();
  });

  // The bulk delete's window is the submit to the daemon's queue, which goes
  // out before the rows (and the reader) are cleared optimistically.
  it('the selection bar\'s delete', async () => {
    primeStore(seedThread(), [1]);
    openFirst();
    mockDeleteQueueSubmit.mockImplementationOnce(async (...a) => {
      clickSecond();
      return fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a);
    });

    await useMailStore.getState().deleteSelectedFromServer();

    stillOnSecond();
  });

  it('the move', async () => {
    primeStore(seedThread(), []);
    openFirst();
    mockMoveEmails.mockImplementationOnce(async () => { clickSecond(); });

    await useMailStore.getState().moveEmails([1], 'Archive');

    stillOnSecond();
  });

  it('the vault removal', async () => {
    primeStore(seedThread(), []);
    openFirst();
    mockDeleteLocalEmail.mockImplementationOnce(async () => { clickSecond(); });

    await useMailStore.getState().removeLocalEmail(1);

    stillOnSecond();
  });
});

// Final fix wave I-5: `db.getArchivedEmailIds` returns `null`, not an empty
// Set, when the read fails (the daemon not up yet on cold start, or mid
// vault-move) — a caller that adopted the empty Set anyway used to wipe the
// store's `archivedEmailIds`, and `stampVaultEntry` reads exactly that Set to
// decide whether a message may carry the durable serverDeleted/serverAbsent
// stamp. `removeLocalEmail` is one of the callers that refreshes it.
describe('removeLocalEmail keeps the known archived set on a failed read (I-5)', () => {
  it('RED on the old code: a null read must not wipe archivedEmailIds to empty', async () => {
    primeStore(seedThread(), []);
    useMailStore.setState({ archivedEmailIds: new Set([`${ACCOUNT.id}:INBOX:1`, `${ACCOUNT.id}:INBOX:2`]) });
    mockGetArchivedEmailIds.mockResolvedValueOnce(null);

    await useMailStore.getState().removeLocalEmail(1);

    expect(useMailStore.getState().archivedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:1`, `${ACCOUNT.id}:INBOX:2`]));
  });

  it('control: a successful read still replaces the set', async () => {
    primeStore(seedThread(), []);
    useMailStore.setState({ archivedEmailIds: new Set([`${ACCOUNT.id}:INBOX:1`, `${ACCOUNT.id}:INBOX:2`]) });
    mockGetArchivedEmailIds.mockResolvedValueOnce(new Set([9]));

    await useMailStore.getState().removeLocalEmail(1);

    expect(useMailStore.getState().archivedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:9`]));
  });
});

describe('a vault delete that failed is not shown as done', () => {
  const archived = () => {
    primeStore([], []);
    const rows = [1, 2].map(uid => ({ uid, _accountId: ACCOUNT.id, _mailbox: 'INBOX' }));
    const ids = () => new Set([1, 2].map(uid => `${ACCOUNT.id}:INBOX:${uid}`));
    useMailStore.setState({ localEmails: rows, savedEmailIds: ids(), archivedEmailIds: ids() });
    // The vault is out of reach, so the reads after it answer "unknown".
    mockGetSavedEmailIds.mockResolvedValue(null);
    mockGetArchivedEmailIds.mockResolvedValue(null);
    mockGetLocalEmails.mockResolvedValue(null);
    return ids();
  };
  const refused = new Error('E_VAULT_UNAVAILABLE: Mail storage folder unavailable: the folder is not reachable');

  it('one mail: the caller hears of it, custody and the row stay', async () => {
    const ids = archived();
    mockDeleteLocalEmail.mockRejectedValueOnce(refused);
    await expect(removeLocalEmailWorkflow(1)).rejects.toThrow('E_VAULT_UNAVAILABLE');
    expect(mockRemoveFromLocalIndex).not.toHaveBeenCalled();
    expect(useMailStore.getState().archivedEmailIds).toEqual(ids);
    expect(useMailStore.getState().localEmails.map(e => e.uid)).toEqual([1, 2]);
  });

  it('many: the other folders are still done, then the caller hears of it', async () => {
    const ids = archived();
    useMailStore.setState({ accounts: [ACCOUNT, OTHER_ACCOUNT] });
    mockSend.mockImplementationOnce(async () => { throw refused; });
    await expect(removeLocalEmailsWorkflow([
      { uid: 1, location: { accountId: ACCOUNT.id, mailbox: 'INBOX' } },
      { uid: 5, location: { accountId: OTHER_ACCOUNT.id, mailbox: 'Sent' } },
    ])).rejects.toThrow('E_VAULT_UNAVAILABLE');
    expect(mockSend.mock.calls.filter(([cmd]) => cmd === 'maildir_delete_many')).toHaveLength(2);
    expect(useMailStore.getState().archivedEmailIds).toEqual(ids);
    expect(useMailStore.getState().localEmails.map(e => e.uid)).toEqual([1, 2]);
  });
});

describe('removeLocalEmail resolves one exact local copy', () => {
  it('uses explicit account and mailbox when raw UIDs collide, and preserves spanning unions', async () => {
    primeStore([], []);
    _resetArchivedGroupsForTest();
    const rows = [
      { uid: 5, _accountId: ACCOUNT.id, _mailbox: 'INBOX' },
      { uid: 5, _accountId: OTHER_ACCOUNT.id, _mailbox: 'INBOX' },
      { uid: 5, _accountId: OTHER_ACCOUNT.id, _mailbox: 'Sent' },
    ];
    useMailStore.setState({
      accounts: [ACCOUNT, OTHER_ACCOUNT], activeMailbox: 'UNIFIED', unifiedInbox: true,
      unifiedFolder: 'INBOX', emails: [], localEmails: rows,
      savedEmailIds: new Set([`${ACCOUNT.id}:INBOX:5`, `${OTHER_ACCOUNT.id}:INBOX:5`, `${OTHER_ACCOUNT.id}:Sent:5`]),
      archivedEmailIds: new Set([`${ACCOUNT.id}:INBOX:5`, `${OTHER_ACCOUNT.id}:INBOX:5`, `${OTHER_ACCOUNT.id}:Sent:5`]),
    });
    setArchivedGroup(ACCOUNT.id, 'INBOX', new Set([5]));
    setArchivedGroup(OTHER_ACCOUNT.id, 'INBOX', new Set([5]));
    setArchivedGroup(OTHER_ACCOUNT.id, 'Sent', new Set([5]));
    mockGetSavedEmailIds.mockResolvedValueOnce(new Set());
    mockGetArchivedEmailIds.mockResolvedValueOnce(new Set());
    mockGetLocalEmails.mockResolvedValueOnce([]);
    useMailStore.getState().updateSortedEmails();

    await removeLocalEmailWorkflow(5, { accountId: OTHER_ACCOUNT.id, mailbox: 'Sent' });

    expect(mockDeleteLocalEmail).toHaveBeenCalledWith('acct2-Sent-5');
    expect(mockRemoveFromLocalIndex).toHaveBeenCalledWith(OTHER_ACCOUNT.id, 'Sent', 5);
    expect(useMailStore.getState().localEmails.map(e => [e._accountId, e._mailbox, e.uid]))
      .toEqual([[ACCOUNT.id, 'INBOX', 5], [OTHER_ACCOUNT.id, 'INBOX', 5]]);
    const sortedCopies = useMailStore.getState().sortedEmails.map(e => [e._accountId, e._mailbox, e.uid]);
    expect(sortedCopies).toHaveLength(2);
    expect(sortedCopies).toEqual(expect.arrayContaining([
      [ACCOUNT.id, 'INBOX', 5], [OTHER_ACCOUNT.id, 'INBOX', 5],
    ]));
    expect(useMailStore.getState().savedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:5`, `${OTHER_ACCOUNT.id}:INBOX:5`]));
    expect(useMailStore.getState().archivedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:5`, `${OTHER_ACCOUNT.id}:INBOX:5`]));
    expect(getArchivedGroup(OTHER_ACCOUNT.id, 'Sent')).toEqual(new Set());
  });

  it('refuses a bare UID that is ambiguous or absent from a spanning view', async () => {
    primeStore([], []);
    useMailStore.setState({
      accounts: [ACCOUNT, OTHER_ACCOUNT], activeMailbox: 'UNIFIED', unifiedInbox: true,
      emails: [
        { uid: 5, _accountId: ACCOUNT.id, _mailbox: 'INBOX' },
        { uid: 5, _accountId: OTHER_ACCOUNT.id, _mailbox: 'INBOX' },
      ],
    });

    await removeLocalEmailWorkflow(5);
    await removeLocalEmailWorkflow(99);

    expect(mockDeleteLocalEmail).not.toHaveBeenCalled();
    expect(mockRemoveFromLocalIndex).not.toHaveBeenCalled();
  });

  it('parses a composite key before building the local id and leaves another live folder intact', async () => {
    primeStore(seedThread(), []);
    const liveLocals = [{ uid: 2, _accountId: ACCOUNT.id, _mailbox: 'INBOX' }];
    useMailStore.setState({
      accounts: [ACCOUNT, OTHER_ACCOUNT], localEmails: liveLocals,
      savedEmailIds: new Set([`${ACCOUNT.id}:INBOX:2`]), archivedEmailIds: new Set([`${ACCOUNT.id}:INBOX:2`]),
      selectedEmailId: 2,
    });
    mockGetSavedEmailIds.mockResolvedValueOnce(new Set([9]));
    mockGetArchivedEmailIds.mockResolvedValueOnce(new Set([9]));
    mockGetLocalEmails.mockResolvedValueOnce([{ uid: 9, _accountId: OTHER_ACCOUNT.id, _mailbox: 'Sent' }]);

    await removeLocalEmailWorkflow(`${OTHER_ACCOUNT.id}:Sent:9`);

    expect(mockDeleteLocalEmail).toHaveBeenCalledWith('acct2-Sent-9');
    expect(mockRemoveFromLocalIndex).toHaveBeenCalledWith(OTHER_ACCOUNT.id, 'Sent', 9);
    expect(useMailStore.getState().localEmails).toEqual(liveLocals);
    expect(useMailStore.getState().savedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:2`]));
    expect(useMailStore.getState().archivedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:2`]));
    expect(useMailStore.getState().selectedEmailId).toBe(2);
  });
});

// Bulk unarchive used to loop removeLocalEmail: per message a delete, a
// custody write, two vault reads and a publish. One call per folder now.
describe('removeLocalEmails: one vault delete per (account, mailbox)', () => {
  const deletes = () => mockSend.mock.calls.filter(([cmd]) => cmd === 'maildir_delete_many');

  it('makes one delete call for k uids, one vault read, and one publish that drops them', async () => {
    primeStore([], []);
    const rows = [1, 2, 3].map(uid => ({ uid, _accountId: ACCOUNT.id, _mailbox: 'INBOX' }));
    useMailStore.setState({ localEmails: rows, savedEmailIds: new Set([1, 2, 3].map(uid => `${ACCOUNT.id}:INBOX:${uid}`)), archivedEmailIds: new Set([1, 2, 3].map(uid => `${ACCOUNT.id}:INBOX:${uid}`)) });
    mockGetSavedEmailIds.mockResolvedValueOnce(new Set([3]));
    mockGetArchivedEmailIds.mockResolvedValueOnce(new Set([3]));
    mockGetLocalEmails.mockResolvedValueOnce([rows[2]]);

    await removeLocalEmailsWorkflow([1, 2]);

    expect(deletes()).toEqual([['maildir_delete_many', { accountId: ACCOUNT.id, mailbox: 'INBOX', uids: [1, 2] }]]);
    // maildir_delete_many prunes custody itself: no per-uid delete or custody call.
    expect(mockDeleteLocalEmail).not.toHaveBeenCalled();
    expect(mockRemoveFromLocalIndex).not.toHaveBeenCalled();
    expect(mockGetArchivedEmailIds).toHaveBeenCalledTimes(1);
    expect(mockGetLocalEmails).toHaveBeenCalledTimes(1);
    expect(useMailStore.getState().savedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:3`]));
    expect(useMailStore.getState().localEmails.map(e => e.uid)).toEqual([3]);
  });

  it('groups by location, one delete per folder, and refuses a target it cannot place', async () => {
    primeStore([], []);
    useMailStore.setState({ accounts: [ACCOUNT, OTHER_ACCOUNT] });

    await removeLocalEmailsWorkflow([
      { uid: 5, location: { accountId: ACCOUNT.id, mailbox: 'INBOX' } },
      { uid: 6, location: { accountId: ACCOUNT.id, mailbox: 'INBOX' } },
      { uid: 5, location: { accountId: OTHER_ACCOUNT.id, mailbox: 'Sent' } },
      { uid: 7, location: { accountId: 'nobody', mailbox: 'INBOX' } },
    ]);

    expect(deletes()).toEqual([
      ['maildir_delete_many', { accountId: ACCOUNT.id, mailbox: 'INBOX', uids: [5, 6] }],
      ['maildir_delete_many', { accountId: OTHER_ACCOUNT.id, mailbox: 'Sent', uids: [5] }],
    ]);
  });

  it('an unknown vault read keeps the store minus the removed uids, never an empty set', async () => {
    primeStore([], []);
    const rows = [1, 2, 3].map(uid => ({ uid, _accountId: ACCOUNT.id, _mailbox: 'INBOX' }));
    useMailStore.setState({ localEmails: rows, savedEmailIds: new Set([1, 2, 3].map(uid => `${ACCOUNT.id}:INBOX:${uid}`)), archivedEmailIds: new Set([1, 2, 3].map(uid => `${ACCOUNT.id}:INBOX:${uid}`)) });
    mockGetArchivedEmailIds.mockResolvedValueOnce(null);
    mockGetLocalEmails.mockResolvedValueOnce(null);

    await removeLocalEmailsWorkflow([1, 2]);

    expect(useMailStore.getState().savedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:3`]));
    expect(useMailStore.getState().localEmails.map(e => e.uid)).toEqual([3]);
  });
});

// ── the other half of the in-flight rule ──
//
// The reader was fixed once (selectionStillNames); the tick list was not. Every
// bulk path wrote `selectedEmailIds: new Set()` — or a snapshot taken before
// its own awaits — after the network work, so a checkbox the user ticked while
// the operation ran was wiped and had to be ticked again.
describe('a finished mutation does not clear a tick made while it ran', () => {
  const tickSecond = () => useMailStore.setState(s => ({
    selectedEmailIds: new Set([...s.selectedEmailIds, k(2)]),
  }));

  it('the selection bar\'s delete keeps only what it did not delete', async () => {
    primeStore(seedThread(), [1]);
    // The submit to the daemon's queue is the bulk delete's own call before the paint.
    mockDeleteQueueSubmit.mockImplementationOnce(async (...a) => {
      tickSecond();
      return fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a);
    });

    await useMailStore.getState().deleteSelectedFromServer();

    expect([...useMailStore.getState().selectedEmailIds]).toEqual([k(2)]);
  });

  it('the move keeps only what it did not move', async () => {
    primeStore(seedThread(), [1]);
    mockMoveEmails.mockImplementationOnce(async () => { tickSecond(); });

    await useMailStore.getState().moveEmails([k(1)], 'Archive');

    expect([...useMailStore.getState().selectedEmailIds]).toEqual([k(2)]);
  });
});

// ── a delete has to reach the open search results ──
//
// The results list is `searchStore.searchResults`, not `emails`: neither the
// optimistic row removal nor the post-delete reconcile touches it, so a message
// deleted out of a result list stayed on screen until the search was re-run.
// Move already pruned; the deletes did not.
describe('a delete takes the row out of the open search results', () => {
  const hit = (uid) => ({
    uid, messageId: `s${uid}@mock`, subject: `Hit ${uid}`, flags: [],
    from: { address: 'them@mock.test' }, date: '2026-08-01T10:00:00Z',
    _accountId: ACCOUNT.id, _mailbox: 'INBOX', source: 'server-search',
  });

  const openResults = async (rows) => {
    const { useSearchStore } = await import('../../../stores/searchStore');
    useSearchStore.getState().clearSearch();
    useSearchStore.setState({ searchActive: true, searchResults: rows });
    return useSearchStore;
  };

  const subjects = (store) => store.getState().searchResults.map(r => r.subject);

  afterEach(async () => {
    const { useSearchStore } = await import('../../../stores/searchStore');
    useSearchStore.getState().clearSearch();
  });

  it('the single delete drops its own hit and leaves the rest', async () => {
    primeStore(seedThread(), []);
    const store = await openResults([hit(1), hit(2)]);

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(subjects(store)).toEqual(['Hit 2']);
  });

  it('drops the row as it disappears, not after the server answers', async () => {
    primeStore(seedThread(), []);
    const store = await openResults([hit(1)]);
    let goneBeforeTheServerCall = null;
    // The daemon answers a round trip later: by then the hit has to be gone.
    mockDeleteQueueSubmit.mockImplementationOnce(async (...a) => {
      await new Promise(resolve => setTimeout(resolve, 0));
      goneBeforeTheServerCall = subjects(store);
      return fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a);
    });

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(goneBeforeTheServerCall).toEqual([]);
  });

  it("the selection bar's delete drops every hit it deleted", async () => {
    primeStore(seedThread(), [1, 2]);
    const store = await openResults([hit(1), hit(2), hit(3)]);

    await useMailStore.getState().deleteSelectedFromServer();

    // Keyed by emailKey, not by the bare uid the single-folder list selects
    // with — a bare uid matches no result row at all.
    expect(subjects(store)).toEqual(['Hit 3']);
  });

  it('leaves a closed search alone', async () => {
    primeStore(seedThread(), []);
    const { useSearchStore } = await import('../../../stores/searchStore');
    useSearchStore.getState().clearSearch();
    useSearchStore.setState({ searchActive: false, searchResults: [hit(1)] });

    await useMailStore.getState().deleteEmailFromServer(1);

    expect(useSearchStore.getState().searchResults.map(r => r.subject)).toEqual(['Hit 1']);
  });
});
