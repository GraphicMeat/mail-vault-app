// deleteMessages: the one app delete workflow both entry points run.
//
// deleteEmailFromServer (one message) and deleteSelectedFromServer (the
// selection) used to be two near-copies of the same loop: journal first, hide
// the rows, send, retry, reconcile. These cases pin the seam they now share,
// called directly with a list of keys, plus the three failure modes the plan's
// Review Focus assigns to it: a Graph message whose id cannot be resolved (6),
// a delete issued while an undo is still moving the message back (4), and an
// offline delete (5).
//
// The daemon owns the journal and the retries (`delete_queue.submit`): one
// submit per (account, folder), answered `landed` / `queued` / `dropped`. The
// queue's events (`delete-queue-landed`, `-changed`, `-status`) settle what a
// submit left queued; their handlers are pinned at the end (Review Focus 9).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { serverUids } from '../../../stores/slices/serverUids';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}

const mockMoveEmails = vi.fn();
// The daemon's undo of a delete (`messages.restore`).
const mockRestoreMessages = vi.fn();
const mockGraphDeleteMessage = vi.fn().mockResolvedValue(undefined);
// The batched Graph delete: what the daemon answers for every item landing.
const graphDeletedAll = async (_account, { items }) => ({ done: items.map(i => i.uid), failed: [], binIds: {} });
const mockGraphDeleteMessages = vi.fn(graphDeletedAll);
const mockQueueOp = vi.fn().mockResolvedValue(1);
const mockClearOps = vi.fn().mockResolvedValue(undefined);
const mockNoteOpFailure = vi.fn();
const mockSaveEmailHeaders = vi.fn().mockResolvedValue(undefined);
const mockResolveGraphMessageId = vi.fn();
const mockDaemonCall = vi.fn().mockResolvedValue({});
const mockSubmit = vi.fn();
const mockQueueList = vi.fn().mockResolvedValue([]);
const mockReadOps = vi.fn().mockResolvedValue([]);

let netOnline = true;

vi.mock('../../db', () => ({
  getLocalEmailLight: vi.fn().mockResolvedValue(null),
  getEmailHeadersMeta: vi.fn().mockResolvedValue(null),
  getEmailHeadersPartial: vi.fn().mockResolvedValue({ emails: [], totalEmails: 0 }),
  getVaultUidSets: vi.fn().mockResolvedValue({ saved: new Set(), archived: new Set() }),
  getCachedMailboxEntry: vi.fn().mockResolvedValue(null),
  getLocalEmails: vi.fn().mockResolvedValue([]),
  readLocalEmailIndex: vi.fn().mockResolvedValue(null),
  getLocalIndexEntry: vi.fn().mockResolvedValue(null),
  getArchivedEmails: vi.fn().mockResolvedValue([]),
  deleteLocalEmail: vi.fn().mockResolvedValue(undefined),
  saveEmailHeaders: (...a) => mockSaveEmailHeaders(...a),
  queueOp: (...a) => mockQueueOp(...a),
  clearOps: (...a) => mockClearOps(...a),
  noteOpFailure: (...a) => mockNoteOpFailure(...a),
  readOps: (...a) => mockReadOps(...a),
  initDB: vi.fn().mockResolvedValue(undefined),
  getAccounts: vi.fn().mockResolvedValue([]),
  ensureAccountsInFile: vi.fn().mockResolvedValue(undefined),
  saveMailboxes: vi.fn().mockResolvedValue(undefined),
  appendLocalIndex: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../api', () => ({
  vaultApplyFlags: vi.fn().mockResolvedValue({}),
  fetchEmailLight: vi.fn().mockResolvedValue(null),
  updateEmailFlags: vi.fn().mockResolvedValue({ success: true, written: [] }),
  graphSetRead: vi.fn().mockResolvedValue(undefined),
  graphDeleteMessage: (...a) => mockGraphDeleteMessage(...a),
  graphDeleteMessages: (...a) => mockGraphDeleteMessages(...a),
  moveEmails: (...a) => mockMoveEmails(...a),
  restoreMessages: (...a) => mockRestoreMessages(...a),
  findMessageId: vi.fn().mockResolvedValue({ found: [], searched: 1, failed: 0, complete: true }),
  appendLocalIndex: vi.fn().mockResolvedValue(undefined),
  removeFromLocalIndex: vi.fn().mockResolvedValue(undefined),
  deleteQueueSubmit: (...a) => mockSubmit(...a),
  deleteQueueList: (...a) => mockQueueList(...a),
}));

vi.mock('../../daemonClient', async (importOriginal) => ({
  ...(await importOriginal()),
  daemonCall: (method, params) => mockDaemonCall(method, params),
}));

vi.mock('../refreshAccounts', () => ({
  refreshCurrentView: vi.fn().mockResolvedValue(undefined),
  refreshAllAccounts: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../authUtils', () => ({
  hasValidCredentials: () => true,
  ensureFreshToken: (a) => Promise.resolve(a),
  resolveServerAccount: (id, account) => Promise.resolve({ ok: true, account }),
}));

vi.mock('../../attachmentUtils', () => ({ hasRealAttachments: () => false, hydrateInlineImages: async (e) => e }));

vi.mock('../../graphConfig', () => ({
  isGraphAccount: (a) => a?.oauth2Transport === 'graph',
  graphMessageToEmail: (m) => m,
}));

vi.mock('../../cacheManager', () => ({
  getRestoreDescriptor: vi.fn().mockReturnValue(null),
  saveRestoreDescriptor: vi.fn(),
  invalidateRestoreDescriptors: () => {},
  getAccountCacheMailboxes: () => null,
  listGraphMessages: vi.fn().mockResolvedValue({ headers: [], graphMessageIds: [] }),
  getGraphMessageId: () => null,
  resolveGraphMessageId: (...a) => mockResolveGraphMessageId(...a),
  clearGraphIdMap: () => {},
}));

vi.mock('../../../stores/connectivityStore', () => ({
  useConnectivityStore: { getState: () => ({ online: netOnline }) },
}));

vi.mock('../../safeStorage', () => ({
  safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

const { useMailStore } = await import('../../../stores/mailStore');
await import('../bindStoreActions');
const { invalidateChatAndThreadCaches } = await import('../../../stores/slices/messageListSlice');
const { deleteMessages, onDeleteQueueLanded, onDeleteQueueChanged, onDeleteQueueStatus, hideQueuedDeletes, __resetDeleteQueueForTests } = await import('../messageMutations');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { fetchEmailLight } = await import('../../api');

// What the daemon answers for a group that landed whole.
const landedAll = async ({ uids }) => ({
  landed: uids.map(uid => ({ kind: 'deleted', uid, trash: 'Trash', trashUid: 100 + Number(uid), binId: null })),
  queued: [],
  dropped: [],
});

const A = { id: 'a1', email: 'a1@mock.test' };
const B = { id: 'b1', email: 'b1@mock.test' };
const G = { id: 'g1', email: 'g1@mock.test', oauth2Transport: 'graph' };

const row = (uid, extra = {}) => ({
  uid, messageId: `m${uid}@mock`, subject: `m${uid}`, flags: [],
  from: { address: 'them@mock.test' }, date: '2026-09-01T10:00:00Z', ...extra,
});

function prime({ emails, accounts = [A], activeAccountId = accounts[0].id, activeMailbox = 'INBOX', selected = [] }) {
  useMailStore.setState({
    accounts,
    activeAccountId,
    activeMailbox,
    unifiedInbox: activeMailbox === 'UNIFIED',
    unifiedFolder: null,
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
    selectedEmailIds: new Set(selected),
    selectedEmail: null,
    selectedEmailId: null,
    emailCache: new Map(),
    loadEmails: vi.fn(),
    undo: null,
    error: null,
    _sortedEmailsFingerprint: '',
  });
  invalidateChatAndThreadCaches();
  useMailStore.getState().updateSortedEmails();
}

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

beforeEach(() => {
  vi.clearAllMocks();
  netOnline = true;
  mockMoveEmails.mockResolvedValue({ success: true, moved: 1, newUids: [41] });
  mockResolveGraphMessageId.mockResolvedValue('graph-id');
  mockDaemonCall.mockResolvedValue({});
  mockSubmit.mockImplementation(landedAll);
  mockQueueList.mockResolvedValue([]);
  mockGraphDeleteMessage.mockReset().mockResolvedValue(undefined);
  mockGraphDeleteMessages.mockReset().mockImplementation(graphDeletedAll);
  mockQueueOp.mockResolvedValue(1);
  // What the app remembers about the queue lives in the module: each case starts clean.
  __resetDeleteQueueForTests();
  mockReadOps.mockResolvedValue([]);
});

describe('deleteMessages, one call over many keys', () => {
  it('submits once per (account, folder) before any row leaves, hides every row and files one undo', async () => {
    prime({
      accounts: [A, B],
      activeMailbox: 'UNIFIED',
      emails: [
        row(7, { _accountId: 'a1', _mailbox: 'INBOX' }),
        row(8, { _accountId: 'a1', _mailbox: 'INBOX' }),
        row(3, { _accountId: 'b1', _mailbox: 'INBOX' }),
        row(9, { _accountId: 'b1', _mailbox: 'INBOX' }),
      ],
    });
    const onScreenAtSubmit = [];
    mockSubmit.mockImplementation(async (group) => {
      onScreenAtSubmit.push(useMailStore.getState().emails.length);
      return landedAll(group);
    });

    const { outcomes } = await deleteMessages([{ key: 'a1:INBOX:7' }, { key: 'a1:INBOX:8' }, { key: 'b1:INBOX:3' }]);

    // One submit per group; the daemon journals it before it sends a thing,
    // and the request is on its way before the rows go.
    expect(mockSubmit).toHaveBeenCalledTimes(2);
    expect(onScreenAtSubmit).toEqual([4, 4]);
    expect(mockSubmit).toHaveBeenCalledWith(
      { accountId: 'a1', mailbox: 'INBOX', uids: [7, 8] },
      { mode: 'auto', bin: true, arg: expect.objectContaining({ total: 2, messages: [expect.objectContaining({ uid: 7, subject: 'm7' }), expect.objectContaining({ uid: 8 })] }) },
    );
    expect(mockSubmit).toHaveBeenCalledWith({ accountId: 'b1', mailbox: 'INBOX', uids: [3] }, { mode: 'auto', bin: true, arg: {} });
    // The app keeps no journal and sends nothing itself.
    expect(mockQueueOp).not.toHaveBeenCalled();
    expect(mockClearOps).not.toHaveBeenCalled();
    expect(mockGraphDeleteMessage).not.toHaveBeenCalled();

    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([9]);

    // One record per message, addressed by where it went.
    expect(outcomes).toHaveLength(3);
    expect(outcomes.find(o => o.uid === 7)).toMatchObject({ account: A, accountId: 'a1', mailbox: 'INBOX', trash: 'Trash', trashUid: 107, messageId: 'm7@mock' });
    expect(outcomes.find(o => o.uid === 3)).toMatchObject({ accountId: 'b1', mailbox: 'INBOX', trash: 'Trash', trashUid: 103 });
    expect(outcomes.find(o => o.uid === 8).row).toMatchObject({ uid: 8 });

    // One undo slot for the whole call.
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 3 } });
  });

  it('a message the daemon still owes stays hidden with its tombstone; the rest land', async () => {
    prime({ emails: [row(7), row(8), row(9)] });
    mockSubmit.mockResolvedValue({ landed: [{ kind: 'deleted', uid: 7, trash: 'Trash', trashUid: 107, binId: null }], queued: [8], dropped: [] });

    const { outcomes } = await deleteMessages([{ key: 7 }, { key: 8 }]);

    expect(outcomes.map(o => o.uid)).toEqual([7]);
    expect(mockNoteOpFailure).not.toHaveBeenCalled();
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([9]);
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|8')).toBe(true);
    expect(useMailStore.getState().error).toBeNull();
    expect(useMailStore.getState().undo).toMatchObject({ labelParams: { count: 1 } });
  });

  it('a message already gone counts done and offers no undo for it', async () => {
    prime({ emails: [row(7), row(9)] });
    mockSubmit.mockResolvedValue({ landed: [{ kind: 'gone', uid: 7 }], queued: [], dropped: [] });

    const { outcomes } = await deleteMessages([{ key: 7 }]);

    expect(outcomes).toEqual([]);
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([9]);
    expect(useMailStore.getState().undo).toBeNull();
  });

  it('a message refused for good comes back and says why; a cancelled one comes back quietly', async () => {
    prime({ emails: [row(7), row(8), row(9)] });
    mockSubmit.mockResolvedValue({ landed: [], queued: [], dropped: [{ uid: 7, reason: 'errors.bulkIdentityChanged' }] });

    await deleteMessages([{ key: 7 }]);

    expect(useMailStore.getState().emails.map(e => e.uid).sort()).toEqual([7, 8, 9]);
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(false);
    expect(useMailStore.getState().error).toBeTruthy();
    expect(useMailStore.getState().error).not.toMatch(/errors\./);

    useMailStore.setState({ error: null });
    mockSubmit.mockResolvedValue({ landed: [], queued: [], dropped: [{ uid: 8, reason: 'cancelled' }] });
    await deleteMessages([{ key: 8 }]);
    expect(useMailStore.getState().emails.map(e => e.uid).sort()).toEqual([7, 8, 9]);
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|8')).toBe(false);
    expect(useMailStore.getState().error).toBeNull();
  });

  it('a submit the daemon never answers puts the rows back and says so', async () => {
    prime({ emails: [row(7), row(8)] });
    mockSubmit.mockRejectedValue(new Error('daemon unreachable'));

    await deleteMessages([{ key: 7 }]);

    expect(useMailStore.getState().emails.map(e => e.uid).sort()).toEqual([7, 8]);
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(false);
    expect(useMailStore.getState().error).toMatch(/daemon unreachable/);
  });

  it('a Graph message is deleted by the app itself, never through the queue, and a transient refusal is retried', async () => {
    prime({ accounts: [G], emails: [row(7), row(8)] });
    mockGraphDeleteMessages.mockRejectedValueOnce(new Error('graph busy'));

    await deleteMessages([{ key: 7 }]);

    expect(mockSubmit).not.toHaveBeenCalled();
    expect(mockGraphDeleteMessages).toHaveBeenCalledTimes(2);
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([8]);
    expect(useMailStore.getState().deleteTombstones.has('g1|INBOX|7')).toBe(true);
    expect(useMailStore.getState().error).toBeNull();
  });

  it('a Graph delete refused on every try comes back, stays journalled, and says once it is not deleted yet', async () => {
    prime({ accounts: [G], emails: [row(7), row(8)] });
    mockGraphDeleteMessages.mockRejectedValue(new Error('graph down'));

    await deleteMessages([{ key: 7 }]);

    // The first try and five retries (the same schedule as Delete everywhere's).
    expect(mockGraphDeleteMessages).toHaveBeenCalledTimes(6);
    expect(useMailStore.getState().emails.map(e => e.uid).sort()).toEqual([7, 8]);
    expect(useMailStore.getState().deleteTombstones.has('g1|INBOX|7')).toBe(false);
    // Still owed: replayOps sends it again.
    expect(mockQueueOp).toHaveBeenCalledWith(expect.objectContaining({ op: 'delete', accountId: 'g1', uids: [7] }));
    expect(mockClearOps).not.toHaveBeenCalled();
    expect(useMailStore.getState().error).toBe('Not deleted yet: graph down. MailVault keeps trying.');
    expect(useMailStore.getState().errorType).toBe('warning');
  });

  it('a reply that answers queued for a uid that landed while it waited counts it done, with its undo from the landing', async () => {
    prime({ emails: [row(7), row(8)] });
    const reply = deferred();
    mockSubmit.mockReturnValueOnce(reply.promise);
    const running = deleteMessages([{ key: 7 }]);
    await vi.waitFor(() => expect(mockSubmit).toHaveBeenCalled());
    // The daemon's own later round (or the replay worker) lands it first.
    await onDeleteQueueLanded({ accountId: 'a1', mailbox: 'INBOX', landed: [{ kind: 'deleted', uid: 7, trash: 'Trash', trashUid: 107, binId: null }] });
    reply.resolve({ landed: [], queued: [7], dropped: [] });
    const { outcomes } = await running;

    expect(outcomes.map(o => [o.uid, o.trashUid])).toEqual([[7, 107]]);
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 1 } });
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([8]);
    // It is not owed: a later re-list has nothing of it to show again.
    const { loadEmails } = useMailStore.getState();
    loadEmails.mockClear();
    await onDeleteQueueChanged();
    expect(loadEmails).not.toHaveBeenCalled();
  });
});

describe('deleteMessages, a Graph account in bulk', () => {
  const gid = async (_accountId, _mailbox, uid) => `g${uid}`;

  it('sends one folder as ONE graph_delete_messages call, journalled before it and cleared by entry id after', async () => {
    prime({ accounts: [G], emails: [row(7), row(8), row(9), row(10)] });
    mockResolveGraphMessageId.mockImplementation(gid);
    mockQueueOp.mockResolvedValue(42);

    const { outcomes } = await deleteMessages([{ key: 7 }, { key: 8 }, { key: 9 }]);

    expect(mockGraphDeleteMessages).toHaveBeenCalledTimes(1);
    expect(mockGraphDeleteMessages).toHaveBeenCalledWith(G, {
      accountId: 'g1', mailbox: 'INBOX',
      items: [{ uid: 7, messageId: 'g7' }, { uid: 8, messageId: 'g8' }, { uid: 9, messageId: 'g9' }],
    });
    expect(mockGraphDeleteMessage).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
    const ids = { 7: 'g7', 8: 'g8', 9: 'g9' };
    expect(mockQueueOp).toHaveBeenCalledTimes(1);
    expect(mockQueueOp).toHaveBeenCalledWith({ op: 'delete', accountId: 'g1', mailbox: 'INBOX', uids: [7, 8, 9], arg: expect.objectContaining({ graph: true, ids }) });
    expect(mockQueueOp.mock.invocationCallOrder[0]).toBeLessThan(mockGraphDeleteMessages.mock.invocationCallOrder[0]);
    expect(mockClearOps).toHaveBeenCalledWith(expect.objectContaining({ id: 42, op: 'delete', accountId: 'g1', mailbox: 'INBOX', uids: [7, 8, 9] }));
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([10]);
    // A Graph delete lands in Deleted Items, with no uid to restore by.
    expect(outcomes).toEqual([]);
    expect(useMailStore.getState().error).toBeNull();
  });

  it('a big folder goes in chunks of 200 under one journal entry', async () => {
    const uids = Array.from({ length: 250 }, (_, i) => i + 1);
    prime({ accounts: [G], emails: uids.map(uid => row(uid)) });
    mockResolveGraphMessageId.mockImplementation(gid);

    await deleteMessages(uids.map(key => ({ key })));

    expect(mockGraphDeleteMessages).toHaveBeenCalledTimes(2);
    expect(mockGraphDeleteMessages.mock.calls.map(c => c[1].items.length)).toEqual([200, 50]);
    expect(mockQueueOp).toHaveBeenCalledTimes(1);
    expect(useMailStore.getState().emails).toEqual([]);
  });

  it('a uid the batch failed stays journalled, its row comes back, and one warning says MailVault keeps trying', async () => {
    prime({ accounts: [G], emails: [row(7), row(8), row(9)] });
    mockResolveGraphMessageId.mockImplementation(gid);
    mockGraphDeleteMessages.mockResolvedValue({ done: [7], failed: [{ uid: 8, error: 'ErrorQuotaExceeded' }, { uid: 9, error: 'ErrorQuotaExceeded' }], binIds: {} });

    await deleteMessages([{ key: 7 }, { key: 8 }, { key: 9 }]);

    // Only the landed uid is cleared; the failed ones stay owed.
    expect(mockClearOps).toHaveBeenCalledTimes(1);
    expect(mockClearOps).toHaveBeenCalledWith(expect.objectContaining({ id: 1, op: 'delete', uids: [7] }));
    expect(useMailStore.getState().emails.map(e => e.uid).sort()).toEqual([8, 9]);
    expect(useMailStore.getState().deleteTombstones.has('g1|INBOX|8')).toBe(false);
    expect(useMailStore.getState().deleteTombstones.has('g1|INBOX|7')).toBe(true);
    expect(useMailStore.getState().error).toBe('Not deleted yet: ErrorQuotaExceeded. MailVault keeps trying.');
    expect(useMailStore.getState().errorType).toBe('warning');
  });

  it('offline it is journalled and its rows stay hidden: nothing is sent, the replay finishes it', async () => {
    netOnline = false;
    prime({ accounts: [G], emails: [row(7), row(8), row(9)] });
    mockResolveGraphMessageId.mockImplementation(gid);

    const { outcomes } = await deleteMessages([{ key: 7 }, { key: 8 }]);

    expect(outcomes).toEqual([]);
    expect(mockGraphDeleteMessages).not.toHaveBeenCalled();
    expect(mockQueueOp).toHaveBeenCalledWith({ op: 'delete', accountId: 'g1', mailbox: 'INBOX', uids: [7, 8], arg: expect.objectContaining({ graph: true, ids: { 7: 'g7', 8: 'g8' } }) });
    expect(mockClearOps).not.toHaveBeenCalled();
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([9]);
    expect(useMailStore.getState().deleteTombstones.has('g1|INBOX|7')).toBe(true);
    expect(useMailStore.getState().error).toBeNull();
  });
});

describe('deleteMessages, Review Focus 6: a Graph message whose id cannot be resolved', () => {
  it('puts the row back, says so, and journals nothing', async () => {
    prime({ accounts: [G], emails: [row(7), row(8)] });
    mockResolveGraphMessageId.mockResolvedValue(null);

    const { outcomes } = await deleteMessages([{ key: 7 }]);

    expect(outcomes).toEqual([]);
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(mockGraphDeleteMessage).not.toHaveBeenCalled();
    expect(mockGraphDeleteMessages).not.toHaveBeenCalled();
    expect(mockQueueOp).not.toHaveBeenCalled();
    expect(useMailStore.getState().deleteTombstones.has('g1|INBOX|7')).toBe(false);
    expect(useMailStore.getState().emails.map(e => e.uid).sort()).toEqual([7, 8]);
    expect(useMailStore.getState().error).toBeTruthy();
  });
});

describe('deleteMessages, Review Focus 4: a delete while an undo is moving the message back', () => {
  it('waits for the undo, then deletes the uid the message has now, not the one the undo retired', async () => {
    prime({ emails: [row(7), row(8)] });
    await deleteMessages([{ key: 7 }]);
    expect(mockSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ uids: [7] }), expect.anything());
    const move = deferred();
    mockRestoreMessages.mockReturnValueOnce(move.promise);

    const undone = useMailStore.getState().runUndo();
    await vi.waitFor(() => expect(mockRestoreMessages).toHaveBeenCalled());
    const again = deleteMessages([{ key: 7 }]);
    // Nothing is submitted while the move is on the wire.
    await new Promise((r) => setTimeout(r, 20));
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    move.resolve({ restored: [{ accountId: 'a1', mailbox: 'INBOX', uid: 7, newUid: 41 }], failed: [] });
    await undone;
    await again;

    expect(mockSubmit).toHaveBeenCalledTimes(2);
    expect(mockSubmit).toHaveBeenLastCalledWith({ accountId: 'a1', mailbox: 'INBOX', uids: [41] }, expect.anything());
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([8]);
  });
});

describe('deleteMessages, Review Focus 5: offline', () => {
  it('submits the group once (the daemon journals it and its gate holds the send), hides the rows', async () => {
    netOnline = false;
    prime({ emails: [row(7), row(8), row(9)] });
    mockSubmit.mockImplementation(async ({ uids }) => ({ landed: [], queued: uids, dropped: [] }));

    const { outcomes } = await deleteMessages([{ key: 7 }, { key: 8 }]);

    expect(outcomes).toEqual([]);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(mockSubmit).toHaveBeenCalledWith({ accountId: 'a1', mailbox: 'INBOX', uids: [7, 8] }, expect.objectContaining({ mode: 'auto', bin: true }));
    expect(mockQueueOp).not.toHaveBeenCalled();
    expect(mockGraphDeleteMessage).not.toHaveBeenCalled();
    expect(mockNoteOpFailure).not.toHaveBeenCalled();
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([9]);
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(true);
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|8')).toBe(true);
  });
});

// ── the delete queue's events (Review Focus 9) ──

describe('delete-queue-landed', () => {
  it('a queued delete that lands later lifts its tombstone, offers its undo and reloads the open folder', async () => {
    prime({ emails: [row(7), row(8)] });
    mockSubmit.mockResolvedValue({ landed: [], queued: [8], dropped: [] });
    await deleteMessages([{ key: 8 }]);
    expect(useMailStore.getState().undo).toBeNull();
    const { loadEmails } = useMailStore.getState();
    loadEmails.mockClear();

    await onDeleteQueueLanded({ accountId: 'a1', mailbox: 'INBOX', landed: [{ kind: 'deleted', uid: 8, trash: 'Trash', trashUid: 108, binId: 'bin-8' }] });

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|8')).toBe(false);
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([7]);
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 1 } });
    expect(loadEmails).toHaveBeenCalledTimes(1);
    // No journal is re-derived: the daemon has already cleared the entry.
    expect(mockQueueOp).not.toHaveBeenCalled();
    expect(mockClearOps).not.toHaveBeenCalled();
  });

  it('a landing in Trash with no handle to find it by never claims a permanent delete', async () => {
    prime({ emails: [row(7)] });
    useMailStore.setState({ deleteTombstones: new Set(['a1|INBOX|44']) });

    // Queued by an earlier session: no row, no Message-ID; the server sent no COPYUID.
    await onDeleteQueueLanded({ accountId: 'a1', mailbox: 'INBOX', landed: [{ kind: 'deleted', uid: 44, trash: 'Trash', trashUid: null, binId: null }] });

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|44')).toBe(false);
    expect(useMailStore.getState().undo).toBeNull();
  });

  // The undo slot is the user's last action. Only a delete this window
  // submitted, and still remembers, may take it, and never over a newer action.
  const MOVED = { labelKey: 'undo.moved', labelParams: { count: 1 }, run: async () => {} };
  const landed8 = { accountId: 'a1', mailbox: 'INBOX', landed: [{ kind: 'deleted', uid: 8, trash: 'Trash', trashUid: 108, binId: null }] };

  it('a landing for an entry this window never submitted lifts its tombstone but leaves the undo slot alone', async () => {
    prime({ emails: [row(7)] });
    // An earlier session's entry, or what the bulk tool's delete left owed.
    mockQueueList.mockResolvedValue([{ id: 3, op: 'delete', accountId: 'a1', mailbox: 'INBOX', uids: [8], arg: {}, attempts: 2, failures: {} }]);
    await hideQueuedDeletes();
    useMailStore.getState().setUndo(MOVED);
    const slot = useMailStore.getState().undo;

    await onDeleteQueueLanded(landed8);

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|8')).toBe(false);
    expect(useMailStore.getState().undo).toBe(slot);
  });

  it('a second landed event for the same delete leaves the undo slot alone', async () => {
    prime({ emails: [row(7), row(8)] });
    mockSubmit.mockResolvedValue({ landed: [], queued: [8], dropped: [] });
    await deleteMessages([{ key: 8 }]);
    await onDeleteQueueLanded(landed8);
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted' });
    useMailStore.getState().setUndo(MOVED);
    const slot = useMailStore.getState().undo;

    await onDeleteQueueLanded(landed8);

    expect(useMailStore.getState().undo).toBe(slot);
  });

  it('a late landing does not replace a newer action the user took meanwhile', async () => {
    prime({ emails: [row(7), row(8)] });
    mockSubmit.mockResolvedValue({ landed: [], queued: [8], dropped: [] });
    await deleteMessages([{ key: 8 }]);
    // Same millisecond or later: the move is newer than the submit.
    useMailStore.getState().setUndo(MOVED);
    const slot = useMailStore.getState().undo;

    await onDeleteQueueLanded(landed8);

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|8')).toBe(false);
    expect(useMailStore.getState().undo).toBe(slot);
  });

  // Final review, Important 2: the stamp is when the submit was SENT. A move
  // the user made while a slow reply was on its way is newer than the delete,
  // so the delete's later landing must not take the slot from it.
  it('an action taken while a slow submit reply was on its way is newer than the delete', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(1_000);
      prime({ emails: [row(7), row(8)] });
      const reply = deferred();
      mockSubmit.mockReturnValueOnce(reply.promise);
      const running = deleteMessages([{ key: 8 }]);
      await vi.waitFor(() => expect(mockSubmit).toHaveBeenCalled());

      vi.setSystemTime(2_000);
      useMailStore.getState().setUndo(MOVED);
      const slot = useMailStore.getState().undo;

      vi.setSystemTime(3_000);
      reply.resolve({ landed: [], queued: [8], refused: [], dropped: [] });
      await running;

      vi.setSystemTime(4_000);
      await onDeleteQueueLanded(landed8);

      expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|8')).toBe(false);
      expect(useMailStore.getState().undo).toBe(slot);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a landing in a folder that is not open leaves the list alone', async () => {
    prime({ emails: [row(7)] });
    useMailStore.setState({ deleteTombstones: new Set(['a1|Work|3']) });
    const { loadEmails } = useMailStore.getState();

    await onDeleteQueueLanded({ accountId: 'a1', mailbox: 'Work', landed: [{ kind: 'gone', uid: 3 }] });

    expect(useMailStore.getState().deleteTombstones.has('a1|Work|3')).toBe(false);
    expect(loadEmails).not.toHaveBeenCalled();
    expect(useMailStore.getState().undo).toBeNull();
  });

  it('a landing for a submit still being awaited is left to that submit: one undo, from its reply', async () => {
    prime({ emails: [row(7), row(8)] });
    const reply = deferred();
    mockSubmit.mockReturnValueOnce(reply.promise);
    const running = deleteMessages([{ key: 7 }]);
    await vi.waitFor(() => expect(mockSubmit).toHaveBeenCalled());

    await onDeleteQueueLanded({ accountId: 'a1', mailbox: 'INBOX', landed: [{ kind: 'deleted', uid: 7, trash: 'Trash', trashUid: 107, binId: null }] });
    expect(useMailStore.getState().undo).toBeNull();
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(true);

    reply.resolve({ landed: [{ kind: 'deleted', uid: 7, trash: 'Trash', trashUid: 107, binId: null }], queued: [], dropped: [] });
    await running;
    expect(useMailStore.getState().undo).toMatchObject({ labelParams: { count: 1 } });
  });
});

describe('delete-queue-landed after its own reply', () => {
  it('is not settled twice: the reply\'s undo for the whole batch stays', async () => {
    prime({ emails: [row(7), row(8), row(9)] });
    await deleteMessages([{ key: 7 }, { key: 8 }]);
    expect(useMailStore.getState().undo).toMatchObject({ labelParams: { count: 2 } });
    const { loadEmails } = useMailStore.getState();
    loadEmails.mockClear();

    // The event stream is not the reply's socket: its landing can come after.
    await onDeleteQueueLanded({ accountId: 'a1', mailbox: 'INBOX', landed: [{ kind: 'deleted', uid: 7, trash: 'Trash', trashUid: 107, binId: null }] });

    expect(useMailStore.getState().undo).toMatchObject({ labelParams: { count: 2 } });
    expect(loadEmails).not.toHaveBeenCalled();
  });
});

// Final review, Important 2: the daemon answers a submit after its first
// round, so a uid whose capture is stuck delays only itself. What landed is
// settled from that reply; the stuck uid lands later, on the event stream.
describe('a batch with one stuck uid', () => {
  const STUCK = 'E_BIN_CAPTURE:timeout: timed out after 45s';
  const earlyReply = {
    landed: [7, 8].map(uid => ({ kind: 'deleted', uid, trash: 'Trash', trashUid: 100 + uid, binId: null })),
    queued: [9],
    refused: [{ uid: 9, reason: STUCK }],
    dropped: [],
  };
  const landed9 = { accountId: 'a1', mailbox: 'INBOX', landed: [{ kind: 'deleted', uid: 9, trash: 'Trash', trashUid: 109, binId: null }] };

  it('settles what landed from the early reply, and the stuck one joins the same undo when it lands', async () => {
    const db = await import('../../db');
    prime({ emails: [row(7), row(8), row(9), row(10)] });
    mockSubmit.mockResolvedValue(earlyReply);

    const { outcomes } = await deleteMessages([{ key: 7 }, { key: 8 }, { key: 9 }]);

    // Right after the reply: the two that landed are settled, custody asked
    // for each, one undo for them; the stuck one stays hidden, owed.
    expect(outcomes.map(o => o.uid)).toEqual([7, 8]);
    expect(db.getLocalIndexEntry).toHaveBeenCalledWith('a1', 'INBOX', 7);
    expect(db.getLocalIndexEntry).toHaveBeenCalledWith('a1', 'INBOX', 8);
    expect(db.getLocalIndexEntry).not.toHaveBeenCalledWith('a1', 'INBOX', 9);
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 2 } });
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|9')).toBe(true);

    await onDeleteQueueLanded(landed9);

    // The batch's own slot grows to the whole batch: never a slot for the
    // late one alone, which would take the undo of the other two away.
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|9')).toBe(false);
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 3 } });
    mockRestoreMessages.mockResolvedValueOnce({ restored: [], failed: [] });
    await useMailStore.getState().runUndo();
    expect(mockRestoreMessages).toHaveBeenCalledWith([
      expect.objectContaining({ uid: 7, trashUid: 107 }),
      expect.objectContaining({ uid: 8, trashUid: 108 }),
      expect.objectContaining({ uid: 9, trashUid: 109 }),
    ]);
  });

  it('one that lands while its call is still reconciling the reply is filed in the same slot', async () => {
    prime({ emails: [row(7), row(8), row(9), row(10)] });
    mockSubmit.mockResolvedValue(earlyReply);
    // The landing arrives during the batch's reconcile (the header-cache prune),
    // before its slot is filed.
    mockSaveEmailHeaders.mockImplementationOnce(async () => { await onDeleteQueueLanded(landed9); });

    await deleteMessages([{ key: 7 }, { key: 8 }, { key: 9 }]);

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|9')).toBe(false);
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 3 } });
  });

  // Fix round 1: a landing that arrives while its OWN call still holds the
  // uid (the call awaits every group's reply, and reconciles before letting
  // go) is the uid's answer, and joins the batch: exactly once.
  it('lands while another group of the same call is still unanswered: one undo for every uid', async () => {
    prime({
      accounts: [A, B],
      activeMailbox: 'UNIFIED',
      emails: [row(7, { _accountId: 'a1', _mailbox: 'INBOX' }), row(8, { _accountId: 'a1', _mailbox: 'INBOX' }), row(3, { _accountId: 'b1', _mailbox: 'INBOX' })],
    });
    const second = deferred();
    mockSubmit.mockImplementation(async (group) => (group.accountId === 'a1'
      ? { landed: [{ kind: 'deleted', uid: 7, trash: 'Trash', trashUid: 107, binId: null }], queued: [8], refused: [{ uid: 8, reason: STUCK }], dropped: [] }
      : second.promise));
    const running = deleteMessages([{ key: 'a1:INBOX:7' }, { key: 'a1:INBOX:8' }, { key: 'b1:INBOX:3' }]);
    await vi.waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(2));
    // a1's retry round lands 8 while b1's first round still runs.
    await onDeleteQueueLanded({ accountId: 'a1', mailbox: 'INBOX', landed: [{ kind: 'deleted', uid: 8, trash: 'Trash', trashUid: 108, binId: null }] });
    second.resolve({ landed: [{ kind: 'deleted', uid: 3, trash: 'Trash', trashUid: 103, binId: null }], queued: [], dropped: [] });
    await running;

    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 3 } });
    // A repeat of the event settles nothing twice.
    await onDeleteQueueLanded({ accountId: 'a1', mailbox: 'INBOX', landed: [{ kind: 'deleted', uid: 8, trash: 'Trash', trashUid: 108, binId: null }] });
    expect(useMailStore.getState().undo).toMatchObject({ labelParams: { count: 3 } });
    mockRestoreMessages.mockResolvedValueOnce({ restored: [], failed: [] });
    await useMailStore.getState().runUndo();
    expect(mockRestoreMessages).toHaveBeenCalledTimes(1);
    expect(mockRestoreMessages.mock.calls[0][0].map(o => o.uid).sort()).toEqual([3, 7, 8]);
  });

  it('lands after its answer was read but before the call lets go: one undo for every uid', async () => {
    const db = await import('../../db');
    prime({ emails: [row(7), row(8), row(9), row(10)] });
    mockSubmit.mockResolvedValue(earlyReply);
    // The landing arrives during the custody stamp of a uid that landed with
    // the reply: 9 was already answered `queued`, and is still held.
    let first = true;
    db.getLocalIndexEntry.mockImplementation(async () => {
      if (first) {
        first = false;
        await onDeleteQueueLanded(landed9);
      }
      return null;
    });

    try {
      await deleteMessages([{ key: 9 }, { key: 7 }, { key: 8 }]);
    } finally {
      db.getLocalIndexEntry.mockResolvedValue(null);
    }

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|9')).toBe(false);
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 3 } });
    // Nothing of it is still owed: a re-list has nothing to show again.
    const { loadEmails } = useMailStore.getState();
    loadEmails.mockClear();
    await onDeleteQueueChanged();
    expect(loadEmails).not.toHaveBeenCalled();
    await onDeleteQueueLanded(landed9);
    expect(useMailStore.getState().undo).toMatchObject({ labelParams: { count: 3 } });
    mockRestoreMessages.mockResolvedValueOnce({ restored: [], failed: [] });
    await useMailStore.getState().runUndo();
    expect(mockRestoreMessages).toHaveBeenCalledTimes(1);
    expect(mockRestoreMessages.mock.calls[0][0].map(o => o.uid).sort()).toEqual([7, 8, 9]);
  });

  // A replayed landing that throws (its list reload) is only that landing's
  // trouble: the call still reconciles and files its own undo slot.
  it('a held landing whose replay throws still lets its call reconcile and file the undo', async () => {
    const db = await import('../../db');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    prime({ emails: [row(7), row(8), row(9), row(10)] });
    mockSubmit.mockResolvedValue(earlyReply);
    let threw = false;
    useMailStore.setState({
      loadEmails: vi.fn(async () => {
        if (threw) return;
        threw = true;
        throw new Error('reload failed');
      }),
    });
    // 9 lands during the custody stamp of the uid that landed with the reply,
    // so it is held and replayed when the call lets go.
    let first = true;
    db.getLocalIndexEntry.mockImplementation(async () => {
      if (first) {
        first = false;
        await onDeleteQueueLanded(landed9);
      }
      return null;
    });

    try {
      await deleteMessages([{ key: 9 }, { key: 7 }, { key: 8 }]);
    } finally {
      db.getLocalIndexEntry.mockResolvedValue(null);
      warn.mockRestore();
    }

    expect(threw).toBe(true);
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|9')).toBe(false);
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 3 } });
  });

  // A landing consumed from the hold leaves nothing owed behind: an earlier
  // submit's row for the same uid must not let a repeat of the event file a
  // second undo slot.
  it('a repeat landing event after a held landing was consumed files no second slot', async () => {
    prime({ emails: [row(9), row(10)] });
    mockSubmit.mockResolvedValueOnce({ landed: [], queued: [9], dropped: [] });
    await deleteMessages([{ key: 9 }]);
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|9')).toBe(true);

    // The same uid is sent again (the row is back on screen), and the daemon's
    // own round lands it before this reply says it is still queued.
    prime({ emails: [row(9), row(10)] });
    const reply = deferred();
    mockSubmit.mockReturnValueOnce(reply.promise);
    const running = deleteMessages([{ key: 9 }]);
    await vi.waitFor(() => expect(mockSubmit).toHaveBeenCalledTimes(2));
    await onDeleteQueueLanded(landed9);
    reply.resolve({ landed: [], queued: [9], dropped: [] });
    await running;

    const slot = useMailStore.getState().undo;
    expect(slot).toMatchObject({ labelKey: 'undo.deleted', labelParams: { count: 1 } });
    await onDeleteQueueLanded(landed9);
    expect(useMailStore.getState().undo).toBe(slot);
  });

  it('the stuck one landing later never takes the slot from an action taken after the reply', async () => {
    prime({ emails: [row(7), row(8), row(9), row(10)] });
    mockSubmit.mockResolvedValue(earlyReply);
    await deleteMessages([{ key: 7 }, { key: 8 }, { key: 9 }]);
    useMailStore.getState().setUndo({ labelKey: 'undo.moved', labelParams: { count: 1 }, run: async () => {} });
    const slot = useMailStore.getState().undo;

    await onDeleteQueueLanded(landed9);

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|9')).toBe(false);
    expect(useMailStore.getState().undo).toBe(slot);
  });
});

describe('delete-queue-changed', () => {
  it('re-lists the queue and shows again a row the daemon dropped without landing it', async () => {
    prime({ emails: [row(7), row(8)] });
    mockSubmit.mockResolvedValue({ landed: [], queued: [8], dropped: [] });
    await deleteMessages([{ key: 8 }]);
    // A tombstone the queue never listed (an offline Graph delete, say) is not this queue's.
    useMailStore.setState({ deleteTombstones: new Set([...useMailStore.getState().deleteTombstones, 'g1|INBOX|5']) });
    const { loadEmails } = useMailStore.getState();
    loadEmails.mockClear();

    mockQueueList.mockResolvedValue([{ id: 4, op: 'delete', accountId: 'a1', mailbox: 'INBOX', uids: [8], arg: {}, attempts: 1, failures: {} }]);
    await onDeleteQueueChanged();
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|8')).toBe(true);
    expect(loadEmails).not.toHaveBeenCalled();

    // The worker dropped it (the account went, say): neither owed nor landed.
    mockQueueList.mockResolvedValue([]);
    await onDeleteQueueChanged();
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|8')).toBe(false);
    expect(useMailStore.getState().deleteTombstones.has('g1|INBOX|5')).toBe(true);
    expect(loadEmails).toHaveBeenCalledTimes(1);
  });

  it('hides a row another window queued', async () => {
    prime({ emails: [row(7), row(8)] });
    mockQueueList.mockResolvedValue([{ id: 5, op: 'delete', accountId: 'a1', mailbox: 'INBOX', uids: [7], arg: {}, attempts: 0, failures: {} }]);
    await onDeleteQueueChanged();
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(true);
    expect(useMailStore.getState().sortedEmails.map(e => e.uid)).toEqual([8]);
  });
});

describe('delete-queue-changed, one read at a time', () => {
  it('a change during a re-read reads again after it, never two at once', async () => {
    prime({ emails: [row(7), row(8)] });
    const first = deferred();
    mockQueueList.mockReturnValueOnce(first.promise).mockResolvedValue([]);
    const a = onDeleteQueueChanged();
    const b = onDeleteQueueChanged();
    await new Promise((r) => setTimeout(r, 10));
    expect(mockQueueList).toHaveBeenCalledTimes(1);
    first.resolve([{ id: 1, op: 'delete', accountId: 'a1', mailbox: 'INBOX', uids: [8], arg: {}, attempts: 0, failures: {} }]);
    await Promise.all([a, b]);
    expect(mockQueueList).toHaveBeenCalledTimes(2);
  });
});

describe('delete-queue-status', () => {
  it('raises the daily reminder only for what the server refused a pass', async () => {
    useSettingsStore.setState({ pendingActionsRemindedAt: 0 });
    useMailStore.setState({ pendingActionsReminder: null });

    expect(await onDeleteQueueStatus({ kept: 0, refused: 0, online: true })).toBe(false);
    expect(useMailStore.getState().pendingActionsReminder).toBeNull();

    // Owed but never refused (the delete the user just made, still in
    // flight): nothing to remind of.
    expect(await onDeleteQueueStatus({ kept: 1, refused: 0, online: true })).toBe(false);
    expect(useMailStore.getState().pendingActionsReminder).toBeNull();

    expect(await onDeleteQueueStatus({ kept: 3, refused: 2, online: true })).toBe(true);
    expect(useMailStore.getState().pendingActionsReminder).toEqual({ count: 2 });

    // The 24 h guard holds for the next five-minute pass.
    useMailStore.setState({ pendingActionsReminder: null });
    expect(await onDeleteQueueStatus({ kept: 2, refused: 2, online: true })).toBe(false);
    expect(useMailStore.getState().pendingActionsReminder).toBeNull();
  });
});

describe('at launch', () => {
  it('hides the rows the daemon queue owes, and purges from the journal, not its delete entries', async () => {
    prime({ emails: [row(7), row(8), row(9)] });
    mockQueueList.mockResolvedValue([{ id: 1, op: 'delete', accountId: 'a1', mailbox: 'INBOX', uids: [7], arg: {}, attempts: 2, failures: {} }]);
    mockReadOps.mockResolvedValue([
      { id: 1, op: 'delete', accountId: 'a1', mailbox: 'INBOX', uids: [9], arg: {} },
      { id: 2, op: 'purge', accountId: 'a1', mailbox: 'INBOX', uids: [8], arg: { hints: [] } },
    ]);

    await hideQueuedDeletes();

    expect([...useMailStore.getState().deleteTombstones].sort()).toEqual(['a1|INBOX|7', 'a1|INBOX|8']);
    expect(mockQueueList).toHaveBeenCalledTimes(1);
  });

  it('still hides what the queue owes when the journal will not read', async () => {
    prime({ emails: [row(7), row(8)] });
    mockQueueList.mockResolvedValue([{ id: 1, op: 'delete', accountId: 'a1', mailbox: 'INBOX', uids: [7], arg: {}, attempts: 0, failures: {} }]);
    mockReadOps.mockRejectedValue(new Error('journal unreadable'));

    await hideQueuedDeletes();

    expect([...useMailStore.getState().deleteTombstones]).toEqual(['a1|INBOX|7']);
  });
});

// The daemon refuses a delete whose rows were painted from an older folder
// generation than its cache holds: the submit says which generation the rows
// it deletes were read in, one per group, and none when they disagree.
describe('the generation of the rows a delete was chosen from', () => {
  const shown = (uid, uidValidity, originHash = 'h1') => row(uid, { _nativeIdentity: { accountId: 'a1', mailbox: 'INBOX', uidValidity, originHash } });

  it('rides with the submit when every row of the group was read in one generation', async () => {
    prime({ emails: [shown(7, 5), shown(8, 5), row(9)] });

    await deleteMessages([{ key: `a1:INBOX:7` }, { key: `a1:INBOX:8` }]);

    expect(mockSubmit).toHaveBeenCalledWith(
      { accountId: 'a1', mailbox: 'INBOX', uids: [7, 8] },
      expect.objectContaining({ mode: 'auto', bin: true, shownUidValidity: 5 }),
    );
  });

  it('is left out when the rows disagree or one has no generation', async () => {
    prime({ emails: [shown(7, 5), shown(8, 6), shown(10, 5), row(11)] });

    await deleteMessages([{ key: `a1:INBOX:7` }, { key: `a1:INBOX:8` }]);
    await deleteMessages([{ key: `a1:INBOX:10` }, { key: `a1:INBOX:11` }]);

    expect(mockSubmit).toHaveBeenCalledTimes(2);
    for (const [, options] of mockSubmit.mock.calls) expect(options).not.toHaveProperty('shownUidValidity');
  });
});

// Delete pressed while the message's body is still on its way: the server may
// take most of a minute to answer that fetch, and nothing of the delete waits
// for it or is undone by it.
describe('a delete while the body still loads', () => {
  const opening = async (key) => {
    const body = deferred();
    fetchEmailLight.mockReturnValueOnce(body.promise);
    const opened = useMailStore.getState().selectEmail(key);
    await vi.waitFor(() => expect(fetchEmailLight).toHaveBeenCalled());
    expect(useMailStore.getState().loadingEmail).toBe(true);
    return { body, opened };
  };

  it.each([
    ['deleteEmailFromServer', () => useMailStore.getState().deleteEmailFromServer(7)],
    ['the selection', () => {
      useMailStore.setState({ selectedEmailIds: new Set([7]) });
      return useMailStore.getState().deleteSelectedFromServer();
    }],
  ])('by %s: the row goes at once and the late body reopens nothing', async (_, run) => {
    prime({ emails: [row(7), row(8)] });
    const { body, opened } = await opening(7);
    const server = deferred();
    mockSubmit.mockReturnValue(server.promise);

    const deleted = run();
    // Neither the body nor the delete has answered.
    await vi.waitFor(() => expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([8]));
    expect(useMailStore.getState().selectedEmailId).toBeNull();
    expect(useMailStore.getState().loadingEmail).toBe(false);

    body.resolve({ ...row(7), html: '<p>late</p>' });
    await opened;
    expect(useMailStore.getState().selectedEmail).toBeNull();

    server.resolve(await landedAll({ uids: [7] }));
    await deleted;
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([8]);
  });

  it('a body that fails late puts no error and no message in the closed reader', async () => {
    prime({ emails: [row(7), row(8)] });
    const failing = {};
    fetchEmailLight.mockReturnValueOnce(new Promise((_, reject) => { failing.reject = reject; }));
    const opened = useMailStore.getState().selectEmail(7);
    await vi.waitFor(() => expect(fetchEmailLight).toHaveBeenCalled());
    await useMailStore.getState().deleteEmailFromServer(7);

    failing.reject(new Error('Server cannot read that message'));
    await opened;
    expect(useMailStore.getState().selectedEmail).toBeNull();
    expect(useMailStore.getState().error).toBeNull();
  });
});
