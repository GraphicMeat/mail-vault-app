// A unified row that cannot be resolved must not be deleted from the ACTIVE
// account's INBOX under its bare uid. Before this guard the fallback
// `unified?.accountId || state.activeAccountId` did exactly that, and
// loadUnifiedInbox never clears activeAccountId, so the fallback had a target.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { fakeDeleteQueueSubmit } from './fakeDeleteQueue.js';
import { guardViewCounts } from '../../../test/viewCountsGuard';

guardViewCounts();
// This suite starts deletion immediately; initialize its real recount graph
// before the first action, while the separate cold-store checks stay lazy.
beforeAll(() => import('../../../stores/viewStore'));
import { serverUids } from '../../../stores/slices/serverUids';
import { _selKey } from '../../../stores/slices/unifiedHelpers';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}

const mockUpdateEmailFlags = vi.fn().mockResolvedValue(undefined);
const mockGraphSetRead = vi.fn().mockResolvedValue(undefined);
const mockDeleteEmail = vi.fn().mockResolvedValue(undefined);
// The daemon's delete queue, answering through the per-message mock above.
const mockDeleteQueueSubmit = vi.fn((...a) => fakeDeleteQueueSubmit((...b) => mockDeleteEmail(...b), ...a));
const mockMoveEmails = vi.fn().mockResolvedValue(undefined);
const mockSaveEmailHeaders = vi.fn().mockResolvedValue(undefined);
const mockQueueOp = vi.fn().mockResolvedValue(undefined);
const mockClearOps = vi.fn().mockResolvedValue(undefined);
const mockSetUnreadForAccount = vi.fn();
const unreadProjection = { 'acct-b': 2 };
vi.mock('../../daemonClient', async importOriginal => ({
  ...(await importOriginal()),
  daemonCall: async (method, p) => {
    if (method !== 'counts.unread') return {};
    const counts = { ...p.baseline };
    let wrote = false;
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
const mockGetLocalIndexEntry = vi.fn().mockResolvedValue(null);
const mockAppendLocalIndex = vi.fn().mockResolvedValue(undefined);
// maildir_delete/local_index_remove now route through transport.js (Task
// 2.1); each test below still supplies its own mockSend implementation.
const mockSend = vi.fn().mockResolvedValue(undefined);
vi.mock('../../transport', () => ({ send: (...a) => mockSend(...a) }));

// The connectivity verdict the workflow reads. Offline is not a failure — the
// journal entry stays and replayOps sends it when the link is back.
let netOnline = true;
let afterDeleteSelect = 'none';
let afterDeleteSameAccount = false;

vi.mock('../../db', () => ({
  getLocalEmailLight: vi.fn().mockResolvedValue(null),
  getEmailHeadersMeta: vi.fn().mockResolvedValue(null),
  getEmailHeadersPartial: vi.fn().mockResolvedValue({ emails: [], totalEmails: 0 }),
  getVaultUidSets: vi.fn().mockResolvedValue({ saved: new Set(), archived: new Set() }),
  getCachedMailboxEntry: vi.fn().mockResolvedValue(null),
  getLocalEmails: vi.fn().mockResolvedValue([]),
  readLocalEmailIndex: vi.fn().mockResolvedValue(null),
  getLocalIndexEntry: (...a) => mockGetLocalIndexEntry(...a),
  getArchivedEmails: vi.fn().mockResolvedValue([]),
  deleteLocalEmail: vi.fn().mockResolvedValue(undefined),
  saveEmailHeaders: (...a) => mockSaveEmailHeaders(...a),
  queueOp: (...a) => mockQueueOp(...a),
  clearOps: (...a) => mockClearOps(...a),
  initDB: vi.fn().mockResolvedValue(undefined),
  getAccounts: vi.fn().mockResolvedValue([]),
  ensureAccountsInFile: vi.fn().mockResolvedValue(undefined),
  saveMailboxes: vi.fn().mockResolvedValue(undefined),
}));

const mockVaultApplyFlags = vi.fn().mockResolvedValue({ renamed: 0, mirrored: 0, index_patched: 0, sidecars_patched: 0 });
vi.mock('../../api', () => ({
  vaultApplyFlags: (...a) => mockVaultApplyFlags(...a),
  fetchEmailLight: vi.fn().mockResolvedValue(null),
  updateEmailFlags: (...a) => mockUpdateEmailFlags(...a),
  graphSetRead: (...a) => mockGraphSetRead(...a),
  deleteQueueSubmit: (...a) => mockDeleteQueueSubmit(...a),
  deleteQueueList: async () => [],
  graphDeleteMessage: (...a) => mockGraphDeleteMessage(...a),
  moveEmails: (...a) => mockMoveEmails(...a),
  removeFromLocalIndex: vi.fn().mockResolvedValue(undefined),
  appendLocalIndex: (...a) => mockAppendLocalIndex(...a),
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
vi.mock('../../../stores/connectivityStore', () => ({
  useConnectivityStore: { getState: () => ({ online: netOnline }) },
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
        if (Object.hasOwn(counts, 'acct-b')) mockSetUnreadForAccount('acct-b', counts['acct-b']);
      },
      setUnreadForAccount: (...a) => mockSetUnreadForAccount(...a),
    }),
  },
}));
// `reloadListInView` reaches for the whole-account refresh when the view is
// UNIFIED, and nothing here awaits it: it walks every account, dies on a
// settings store this file only stubs the parts it needs of, and vitest fails
// the RUN on the unhandled rejection while every test still passes. The
// refresh is not what these cases are about; the module has these two exports
// and no more.
vi.mock('../refreshAccounts', () => ({
  refreshCurrentView: vi.fn().mockResolvedValue(undefined),
  refreshAllAccounts: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../safeStorage', () => ({
  safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

const { useMailStore } = await import('../../../stores/mailStore');
await import('../bindStoreActions');
const { whenUnreadIdle } = await import('../../unreadCountsClient');
const { invalidateChatAndThreadCaches } = await import('../../../stores/slices/messageListSlice');

const ACCT_A = { id: 'acct-a', email: 'a@mock.test' };
const ACCT_B = { id: 'acct-b', email: 'b@mock.test' };

const row = (uid, extra = {}) => ({
  uid, subject: `m${uid}`, flags: [], from: { address: 'x@mock.test' }, date: '2026-09-01T10:00:00Z', ...extra,
});

function primeUnified(emails, selected = []) {
  useMailStore.setState({
    accounts: [ACCT_A, ACCT_B],
    activeAccountId: ACCT_A.id,
    activeMailbox: 'UNIFIED',
    unifiedInbox: true,
    unifiedFolder: 'INBOX',
    mailboxScope: null,
    mailboxes: [],
    viewMode: 'all',
    emails,
    sentEmails: [],
    localEmails: [],
    savedEmailIds: new Set(),
    archivedEmailIds: new Set(),
    serverUids: serverUids([], { complete: false }),
    deleteTombstones: new Set(),
    totalEmails: emails.length,
    selectedEmailIds: new Set(selected),
    selectedEmail: null,
    selectedEmailId: null,
    loadEmails: vi.fn(),
  });
  invalidateChatAndThreadCaches();
  useMailStore.getState().updateSortedEmails();
}

describe('deleting from a unified list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const id of Object.keys(unreadProjection)) delete unreadProjection[id];
    unreadProjection['acct-b'] = 2;
    netOnline = true;
    mockDeleteEmail.mockResolvedValue(undefined);
    mockGetLocalIndexEntry.mockResolvedValue(null);
  });

  it('refuses a row that names no account instead of aiming at the active INBOX', async () => {
    primeUnified([row(7)]); // stamped late: no _accountId, so its key is the bare uid
    await expect(useMailStore.getState().deleteEmailFromServer(7)).rejects.toThrow(/Cannot tell which account/);
    expect(mockDeleteEmail).not.toHaveBeenCalled();
    expect(mockQueueOp).not.toHaveBeenCalled();
  });

  it('deletes a resolvable row from its own account and folder', async () => {
    const r = row(7, { _accountId: ACCT_B.id, _mailbox: 'INBOX' });
    primeUnified([r]);
    await useMailStore.getState().deleteEmailFromServer(_selKey(r));
    expect(mockDeleteEmail).toHaveBeenCalledWith(ACCT_B, 7, 'INBOX');
  });

  it('acts on a full key even after the row has left every list', async () => {
    primeUnified([]);
    await useMailStore.getState().deleteEmailFromServer(`${ACCT_B.id}:INBOX:9`);
    expect(mockDeleteEmail).toHaveBeenCalledWith(ACCT_B, 9, 'INBOX');
  });

  it('the bulk path refuses an unresolvable key too', async () => {
    primeUnified([row(7)], [7]);
    await expect(useMailStore.getState().deleteSelectedFromServer()).rejects.toThrow(/Cannot tell which account/);
    expect(mockDeleteEmail).not.toHaveBeenCalled();
    // The journal is written before the network loop, so a refusal that came
    // one line too late would still leave replayOps an entry to finish at the
    // next launch — against a target nobody could name.
    expect(mockQueueOp).not.toHaveBeenCalled();
  });

  // The row that is only in the vault: a compose-staged Sent copy carries
  // `_localStaged` and a pseudo-uid the server never issued. The list lookup
  // that decides this has to use the resolved uid — keyed by the raw argument
  // it misses every row in a spanning view, and a message that exists nowhere
  // but on disk gets an IMAP delete and a journal entry to retry it forever.
  it('takes the local path for a staged row named by its composite key', async () => {
    const r = row(7, { _accountId: ACCT_B.id, _mailbox: 'INBOX', _localStaged: true });
    primeUnified([r]);
    // messageMutations.js still gates the local-only delete on the presence
    // of window.__TAURI__.core.invoke, even though the call itself now goes
    // through the mocked transport.js send() above.
    globalThis.window.__TAURI__ = { core: { invoke: () => {} } };
    try {
      await useMailStore.getState().deleteEmailFromServer(_selKey(r));
    } finally {
      delete globalThis.window.__TAURI__;
    }
    expect(mockSend).toHaveBeenCalledWith('maildir_delete', { accountId: ACCT_B.id, mailbox: 'INBOX', uid: 7, bin: true });
    expect(mockDeleteEmail).not.toHaveBeenCalled();
    expect(mockQueueOp).not.toHaveBeenCalled();
  });

  // The only copy, and the daemon could not keep it in the deleted-mail bin:
  // the delete is refused, and the user reads catalog copy, not the detail.
  it('a local-only delete the bin could not keep says so in catalog copy', async () => {
    const r = row(7, { _accountId: ACCT_B.id, _mailbox: 'INBOX', _localStaged: true });
    primeUnified([r]);
    mockSend.mockImplementation(async (cmd) => {
      if (cmd === 'maildir_delete') throw new Error('E_BIN_CAPTURE: write deleted copy: No space left on device');
      return undefined;
    });
    globalThis.window.__TAURI__ = { core: { invoke: () => {} } };
    try {
      await expect(useMailStore.getState().deleteEmailFromServer(_selKey(r)))
        .rejects.toThrow('Could not keep a copy of this email before deleting it, so it was not deleted.');
    } finally {
      delete globalThis.window.__TAURI__;
    }
    expect(mockSend).not.toHaveBeenCalledWith('local_index_remove', expect.anything());
    mockSend.mockImplementation(async () => undefined);
  });

  // "The server copy is gone by our own hand" is the durable proof that makes
  // an archived row gold. It is written against the vault index, which is
  // keyed by (account, mailbox, uid) — a selection key looks up nothing there
  // and the stamp silently never lands.
  it('stamps the vault entry with the real uid, not the selection key', async () => {
    mockGetLocalIndexEntry.mockImplementation(async (acct, mb, uid) => (
      acct === ACCT_B.id && mb === 'INBOX' && uid === 7 ? { uid: 7, subject: 'm7' } : null
    ));
    const r = row(7, { _accountId: ACCT_B.id, _mailbox: 'INBOX' });
    primeUnified([r]);
    await useMailStore.getState().deleteEmailFromServer(_selKey(r));
    expect(mockGetLocalIndexEntry).toHaveBeenCalledWith(ACCT_B.id, 'INBOX', 7);
    expect(mockAppendLocalIndex).toHaveBeenCalledWith(ACCT_B.id, 'INBOX', [
      expect.objectContaining({ uid: 7, serverDeleted: true }),
    ]);
  });

  // A uid names a message only inside one folder, and a unified list merges
  // each account's INBOX with its Sent copies. The optimistic filter has to
  // read the row's folder as well — the same predicate applyServerRemoval
  // settles on — or deleting the INBOX copy takes the Sent row off the list
  // with it, and only a reload puts it back.
  it('leaves the same uid in another folder on screen', async () => {
    const inbox = row(7, { _accountId: ACCT_B.id, _mailbox: 'INBOX' });
    const sent = row(7, { _accountId: ACCT_B.id, _mailbox: 'Sent' });
    primeUnified([inbox, sent]);

    await useMailStore.getState().deleteEmailFromServer(_selKey(inbox));

    expect(useMailStore.getState().emails.map(e => e._mailbox)).toEqual(['Sent']);
  });

  // Where the message went. A delete to Trash is a move, and an undo has to
  // address the copy that now sits there — re-finding it otherwise costs a
  // SEARCH per message, against a folder that may hold thousands.
  it('reports the trash folder and the uid the message has there', async () => {
    mockDeleteEmail.mockResolvedValue({ success: true, trash: 'Trash', trashUid: 5 });
    const r = row(7, { _accountId: ACCT_B.id, _mailbox: 'INBOX' });
    primeUnified([r]);

    const out = await useMailStore.getState().deleteEmailFromServer(_selKey(r));

    expect(out).toMatchObject({ accountId: ACCT_B.id, mailbox: 'INBOX', uid: 7, trash: 'Trash', trashUid: 5 });
  });

  // A permanent delete destroys the message: there is nothing left to address,
  // and a caller that offered an undo for it would be lying.
  it('reports no trash for a permanent delete', async () => {
    mockDeleteEmail.mockResolvedValue({ success: true, trash: null, trashUid: null });
    const r = row(7, { _accountId: ACCT_B.id, _mailbox: 'INBOX' });
    primeUnified([r]);

    const out = await useMailStore.getState().deleteEmailFromServer(_selKey(r));

    expect(out).toMatchObject({ uid: 7, trash: null, trashUid: null });
  });

  // The unified list holds a window of each account's cache, so the badge is
  // never recounted from it: an unread row leaving takes one off ITS account.
  it('takes an unread row off its own account\'s badge after the ordered native answer', async () => {
    let release;
    mockDeleteEmail.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    const unread = row(7, { _accountId: ACCT_B.id, _mailbox: 'INBOX' });
    const read = row(8, { _accountId: ACCT_B.id, _mailbox: 'INBOX', flags: ['\\Seen'] });
    primeUnified([unread, read]);

    const pending = useMailStore.getState().deleteEmailFromServer(_selKey(unread));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await whenUnreadIdle();
    expect(mockSetUnreadForAccount).toHaveBeenCalledWith(ACCT_B.id, 1);
    expect(useMailStore.getState().totalEmails).toBe(1);
    release();
    await pending;

    mockSetUnreadForAccount.mockClear();
    await useMailStore.getState().deleteEmailFromServer(_selKey(read));
    await whenUnreadIdle();
    // Already read: nothing to take off.
    expect(mockSetUnreadForAccount).not.toHaveBeenCalled();
  });

  it('offline: the row goes, the daemon queue keeps the delete, the server is not called', async () => {
    netOnline = false;
    // The daemon's own gate holds the send: it answers every uid owed.
    mockDeleteQueueSubmit.mockImplementationOnce(async ({ uids }) => ({ landed: [], queued: uids, dropped: [] }));
    const r = row(7, { _accountId: ACCT_B.id, _mailbox: 'INBOX' });
    primeUnified([r]);

    const out = await useMailStore.getState().deleteEmailFromServer(_selKey(r));

    expect(mockDeleteQueueSubmit).toHaveBeenCalledWith({ accountId: ACCT_B.id, mailbox: 'INBOX', uids: [7] }, expect.objectContaining({ mode: 'auto' }));
    expect(mockDeleteEmail).not.toHaveBeenCalled();
    // Nothing to stamp: the daemon's replay finishes it when the link is back.
    // The tombstone is what keeps the row off the list meanwhile.
    expect(mockQueueOp).not.toHaveBeenCalled();
    expect(mockAppendLocalIndex).not.toHaveBeenCalled();
    expect(useMailStore.getState().emails).toEqual([]);
    expect(out).toBeUndefined();
  });
});

// The refusal belongs to the actions that DESTROY a message. Save, mark and
// move do not: refusing those over one row that was stamped late loses the
// whole batch, silently, and the user has no way to tell which row did it.
// "Delete failed: Native refresh failed": the repaint after a delete in All
// Inboxes is a network refresh of every account, and one account that could
// not be reached failed the whole delete that had already landed.
describe('the repaint after a change in All Inboxes', () => {
  afterEach(() => { afterDeleteSelect = 'none'; afterDeleteSameAccount = false; });
  it('is not failed by an account the refresh could not reach', async () => {
    const { refreshCurrentView } = await import('../refreshAccounts');
    const { reloadListInView } = await import('../messageMutations');
    primeUnified([row(1, { _accountId: ACCT_A.id, _mailbox: 'INBOX' })]);
    refreshCurrentView.mockRejectedValueOnce(new Error('Native refresh failed'));
    await expect(reloadListInView()).resolves.toBeUndefined();
    expect(refreshCurrentView).toHaveBeenCalledTimes(1);
  });

  it('"same account" passes over another account\'s row in between', async () => {
    afterDeleteSelect = 'next';
    afterDeleteSameAccount = true;
    primeUnified([
      row(3, { _accountId: ACCT_A.id, _mailbox: 'INBOX', date: '2026-09-03T10:00:00Z' }),
      row(2, { _accountId: ACCT_B.id, _mailbox: 'INBOX', date: '2026-09-02T10:00:00Z' }),
      row(1, { _accountId: ACCT_A.id, _mailbox: 'INBOX', date: '2026-09-01T10:00:00Z' }),
    ]);
    const key = `${ACCT_A.id}:INBOX:3`;
    useMailStore.setState({ selectedEmailId: key, selectedEmail: useMailStore.getState().sortedEmails[0] });
    await useMailStore.getState().deleteEmailFromServer(key);
    expect(useMailStore.getState().selectedEmailId).toBe(`${ACCT_A.id}:INBOX:1`);
  });
});

describe('a bulk action that destroys nothing skips the row it cannot place', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    netOnline = true;
    mockGetLocalIndexEntry.mockResolvedValue(null);
  });

  it('marks the rows it can resolve and skips the one it cannot', async () => {
    const stamped = row(8, { _accountId: ACCT_B.id, _mailbox: 'INBOX' });
    primeUnified([row(7), stamped], [7, _selKey(stamped)]);

    await useMailStore.getState().markSelectedAsRead();

    expect(mockUpdateEmailFlags).toHaveBeenCalledTimes(1);
    expect(mockUpdateEmailFlags).toHaveBeenCalledWith(ACCT_B, 8, ['\\Seen'], 'add', 'INBOX');
  });

  it('moves the rows it can resolve and skips the one it cannot', async () => {
    const stamped = row(8, { _accountId: ACCT_B.id, _mailbox: 'INBOX' });
    primeUnified([row(7), stamped]);

    await useMailStore.getState().moveEmails([7, _selKey(stamped)], 'Archive');

    expect(mockMoveEmails).toHaveBeenCalledTimes(1);
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCT_B, [8], 'INBOX', 'Archive', expect.any(Array));
  });
});
