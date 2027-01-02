// A move is a delete plus an append, and it has the same durability problem:
// the rows leave the list the moment the user clicks, but the round trip runs
// in the webview and a reload or a quit inside it loses the intent. So the move
// goes through the op journal like every other mutation — written per (account,
// mailbox) BEFORE the server call, cleared only after it — and offline it stays
// journalled for replayOps instead of failing.
//
// It also brings something back: the uids the messages have in the DESTINATION
// (COPYUID), which is what an undo addresses the moved copy by.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { serverUids } from '../../../stores/slices/serverUids';
import { _selKey } from '../../../stores/slices/unifiedHelpers';
import { t } from '../../../i18n/index.js';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}

const mockMoveEmails = vi.fn();
const mockFindMessageId = vi.fn();
const mockGraphMoveEmails = vi.fn().mockResolvedValue(undefined);
const mockQueueOp = vi.fn().mockResolvedValue(1);
const mockClearOps = vi.fn().mockResolvedValue(undefined);
const mockSaveEmailHeaders = vi.fn().mockResolvedValue(undefined);

// The connectivity verdict the workflow reads. Offline is not a failure — the
// journal entry stays and replayOps sends it when the link is back.
let netOnline = true;
let graphId = null;

vi.mock('../../db', () => ({
  getLocalEmailLight: vi.fn().mockResolvedValue(null),
  getEmailHeadersMeta: vi.fn().mockResolvedValue(null),
  getEmailHeadersPartial: vi.fn().mockResolvedValue({ emails: [], totalEmails: 0 }),
  getVaultUidSets: vi.fn().mockResolvedValue({ saved: new Set(), archived: new Set() }),
  getCachedMailboxEntry: vi.fn().mockResolvedValue(null),
  getLocalEmails: vi.fn().mockResolvedValue([]),
  readLocalEmailIndex: vi.fn().mockResolvedValue(null),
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

vi.mock('../../api', () => ({
  vaultApplyFlags: vi.fn().mockResolvedValue({ renamed: 0, mirrored: 0, index_patched: 0, sidecars_patched: 0 }),
  fetchEmailLight: vi.fn().mockResolvedValue(null),
  updateEmailFlags: vi.fn().mockResolvedValue({ success: true, written: [] }),
  graphSetRead: vi.fn().mockResolvedValue(undefined),
  graphGetMessage: vi.fn().mockResolvedValue(null),
  graphListFolders: vi.fn().mockResolvedValue([]),
  graphListMessages: vi.fn().mockResolvedValue({ headers: [], graphMessageIds: [] }),
  graphCacheMime: vi.fn().mockResolvedValue(undefined),
  graphMoveEmails: (...a) => mockGraphMoveEmails(...a),
  moveEmails: (...a) => mockMoveEmails(...a),
  findMessageId: (...a) => mockFindMessageId(...a),
  removeFromLocalIndex: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../authUtils', () => ({
  hasValidCredentials: () => true,
  ensureFreshToken: (a) => Promise.resolve(a),
  resolveServerAccount: (id, account) => Promise.resolve({ ok: true, account }),
}));

vi.mock('../../attachmentUtils', () => ({ hasRealAttachments: () => false }));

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
  getGraphMessageId: () => graphId,
  resolveGraphMessageId: async (acct, mb, uid, opts) => opts?.row?._graphId ?? graphId,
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
      setUnreadForAccount: vi.fn(),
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
const { invalidateChatAndThreadCaches } = await import('../../../stores/slices/messageListSlice');

const ACCOUNT = { id: 'a1', email: 'a1@x' };
// The selection key of a row of the open folder: account, folder and uid.
const k = (uid, mailbox = 'INBOX') => `${ACCOUNT.id}:${mailbox}:${uid}`;

const row = (uid, extra = {}) => ({
  uid, messageId: `m${uid}@mock`, subject: `m${uid}`, flags: [],
  from: { address: 'them@x' }, date: '2026-09-01T10:00:00Z', ...extra,
});

function primeStore({ emails, selected = [], activeMailbox = 'INBOX', account = ACCOUNT, mailboxes = [], unified = false } = {}) {
  useMailStore.setState({
    accounts: [account],
    activeAccountId: account.id,
    activeMailbox,
    unifiedInbox: unified,
    unifiedFolder: unified ? 'INBOX' : null,
    mailboxScope: null,
    mailboxes,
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
    _sortedEmailsFingerprint: '',
  });
  invalidateChatAndThreadCaches();
  useMailStore.getState().updateSortedEmails();
}

beforeEach(() => {
  vi.clearAllMocks();
  netOnline = true;
  graphId = null;
  mockMoveEmails.mockResolvedValue({ success: true, moved: 2, newUids: [41, 42] });
  mockQueueOp.mockResolvedValue(1);
  useMailStore.setState({ error: null, errorType: null, undo: null });
});

describe('moveEmails', () => {
  it('journals the move per folder before the server call and clears it after', async () => {
    const callOrder = [];
    mockQueueOp.mockImplementation(async () => { callOrder.push('queueOp'); return 1; });
    mockClearOps.mockImplementation(async () => { callOrder.push('clearOps'); });
    mockMoveEmails.mockImplementation(async () => {
      callOrder.push('moveEmails');
      return { success: true, moved: 2, newUids: [41, 42] };
    });
    primeStore({ emails: [row(7), row(8)], selected: [k(7), k(8)] });

    const result = await useMailStore.getState().moveEmails([k(7), k(8)], 'Archive');

    expect(mockQueueOp).toHaveBeenCalledWith({
      op: 'move', accountId: 'a1', mailbox: 'INBOX', uids: [7, 8], arg: { target: 'Archive' },
    });
    expect(mockClearOps).toHaveBeenCalledWith({
      id: 1, op: 'move', accountId: 'a1', mailbox: 'INBOX', uids: [7, 8], arg: { target: 'Archive' },
    });
    // The journal has to precede the round trip (a reload in between must not
    // lose the intent) and clear only after it (only success clears it).
    expect(callOrder).toEqual(['queueOp', 'moveEmails', 'clearOps']);

    // What an undo needs: where the messages came from and where they landed.
    expect(result.moved).toHaveLength(1);
    expect(result.moved[0]).toMatchObject({
      accountId: 'a1', from: 'INBOX', to: 'Archive',
      srcUids: [7, 8], dstUids: [41, 42], messageIds: ['m7@mock', 'm8@mock'],
    });
    expect(useMailStore.getState().emails).toEqual([]);
  });

  // A message the vault archived is in `emails` (the server's row) and in
  // `localEmails` (the vault's copy) under one key. The pool the move reads
  // (resolvePool) ranks the lists server first; the move used to read the vault
  // copy last-wins. What it takes from the row is the Message-ID an undo finds
  // the moved copy by and, on Graph, the message id, and only the server's row
  // is the one the server knows (the vault copy's fields are a mirror of it).
  it('a key both the server row and the vault copy hold is moved as the server row', async () => {
    primeStore({ emails: [row(7, { messageId: 'server@mock' })], selected: [k(7)] });
    useMailStore.setState({
      localEmails: [row(7, { messageId: 'vault@mock', _accountId: ACCOUNT.id, _mailbox: 'INBOX' })],
    });

    const result = await useMailStore.getState().moveEmails([k(7)], 'Archive');

    expect(result.moved[0].messageIds).toEqual(['server@mock']);
  });

  it('reports no destination uids when the server sent no COPYUID', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 1, newUids: null });
    primeStore({ emails: [row(7)] });

    const result = await useMailStore.getState().moveEmails([k(7)], 'Archive');

    // Never a guess: a made-up uid addresses a different message.
    expect(result.moved[0].dstUids).toBeNull();
  });

  it('an undo that finds only some of the messages again says how many it left', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 2, newUids: null });
    mockFindMessageId.mockImplementation(async (_a, mid) => ({ found: mid === 'm7@mock' ? [{ mailbox: 'Archive', uid: 70 }] : [] }));
    primeStore({ emails: [row(7), row(8)] });
    await useMailStore.getState().moveEmails([k(7), k(8)], 'Archive');

    await expect(useMailStore.getState().runUndo()).resolves.toBe(true);
    expect(mockMoveEmails).toHaveBeenLastCalledWith(ACCOUNT, [70], 'Archive', 'INBOX');
    expect(useMailStore.getState()).toMatchObject({ error: '1 email could not be put back.', errorType: 'warning' });
  });

  it('an undo that finds none of them has failed', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 1, newUids: null });
    mockFindMessageId.mockResolvedValue({ found: [] });
    primeStore({ emails: [row(7)] });
    await useMailStore.getState().moveEmails([k(7)], 'Archive');
    await expect(useMailStore.getState().runUndo()).resolves.toBe(false);
  });

  it.each([['IMAP', ACCOUNT], ['Graph', { ...ACCOUNT, oauth2Transport: 'graph' }]])(
    'offline with no journal to hold it, an %s move did not happen: the rows stay and it fails', async (_, account) => {
      netOnline = false;
      graphId = 'gid';
      mockQueueOp.mockResolvedValue(null);
      primeStore({ emails: [row(7)], account, mailboxes: [{ name: 'Archive', path: 'Archive', _graphFolderId: 'gfolder', children: [] }] });
      await expect(useMailStore.getState().moveEmails([k(7)], 'Archive')).rejects.toThrow(t('errors.daemonUnavailable'));
      expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([7]);
    });

  it('offline: rows leave the list, the op stays journalled, the server is not called', async () => {
    netOnline = false;
    primeStore({ emails: [row(7), row(8)] });

    const result = await useMailStore.getState().moveEmails([k(7)], 'Archive');

    expect(mockQueueOp).toHaveBeenCalledWith({
      op: 'move', accountId: 'a1', mailbox: 'INBOX', uids: [7], arg: { target: 'Archive' },
    });
    expect(mockMoveEmails).not.toHaveBeenCalled();
    expect(mockClearOps).not.toHaveBeenCalled();
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([8]);
    expect(result.moved[0]).toMatchObject({ from: 'INBOX', to: 'Archive', srcUids: [7], dstUids: null, deferred: true });
  });

  it('a skipped unstamped row keeps its tick and stays in the list', async () => {
    // Stamped late: no `_accountId`, so its selection key is the bare uid and
    // nothing can say which account or folder it lives in. Refusing the whole
    // batch over it would strand a move that destroys nothing.
    const unstamped = row(7);
    const stamped = row(8, { _accountId: ACCOUNT.id, _mailbox: 'INBOX' });
    primeStore({
      emails: [unstamped, stamped],
      selected: [7, _selKey(stamped)],
      activeMailbox: 'UNIFIED',
      unified: true,
    });

    const result = await useMailStore.getState().moveEmails([7, _selKey(stamped)], 'Archive');

    expect(mockMoveEmails).toHaveBeenCalledTimes(1);
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [8], 'INBOX', 'Archive', expect.any(Array));
    expect(mockQueueOp).toHaveBeenCalledTimes(1);
    expect(result.moved.map(m => m.srcUids)).toEqual([[8]]);
    // The row nothing could place is still on screen and still ticked — it was
    // not moved, so the list must not pretend it was.
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([7]);
    expect([...useMailStore.getState().selectedEmailIds]).toEqual([7]);
  });

  it('a row-menu move clears only its own keys, leaving an unrelated bulk selection intact', async () => {
    // selectedEmailIds holds 9 from an unrelated bulk-select elsewhere in the
    // list; this move targets only row 7 (e.g. via that row's own menu). It
    // must clear 7 from the selection without touching 9.
    primeStore({ emails: [row(7), row(9)], selected: [k(9)] });

    await useMailStore.getState().moveEmails([k(7)], 'Archive');

    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([9]);
    expect([...useMailStore.getState().selectedEmailIds]).toEqual([k(9)]);
  });

  describe('a Graph group', () => {
    const graphAccount = { id: 'a1', email: 'a1@x', oauth2Transport: 'graph', oauth2AccessToken: 'tok' };
    const ARCHIVE = [{ name: 'Archive', path: 'Archive', _graphFolderId: 'gfolder', children: [] }];
    const graphArg = (ids) => ({ target: 'Archive', graph: true, ids, targetFolderId: 'gfolder' });

    it('is journalled with its Graph ids before the call and cleared once it lands', async () => {
      graphId = 'gid';
      const callOrder = [];
      mockQueueOp.mockImplementation(async () => { callOrder.push('queueOp'); return 5; });
      mockGraphMoveEmails.mockImplementation(async (_a, ids) => { callOrder.push('graphMoveEmails'); return { success: true, moved: ids.length, done: ids, gone: [], failed: [] }; });
      mockClearOps.mockImplementation(async () => { callOrder.push('clearOps'); });
      primeStore({ emails: [row(7)], account: graphAccount, mailboxes: ARCHIVE });

      const result = await useMailStore.getState().moveEmails([k(7)], 'Archive');

      expect(mockGraphMoveEmails).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }), ['gid'], 'gfolder', { uids: [7], sourceMailbox: 'INBOX', targetMailbox: 'Archive' });
      expect(mockQueueOp).toHaveBeenCalledWith({ op: 'move', accountId: 'a1', mailbox: 'INBOX', uids: [7], arg: graphArg({ 7: 'gid' }) });
      expect(mockClearOps).toHaveBeenCalledWith({ id: 5, op: 'move', accountId: 'a1', mailbox: 'INBOX', uids: [7], arg: graphArg({ 7: 'gid' }) });
      expect(callOrder).toEqual(['queueOp', 'graphMoveEmails', 'clearOps']);
      expect(mockMoveEmails).not.toHaveBeenCalled();
      // A live Graph move still has no undo: no destination uid comes back.
      expect(result.moved).toEqual([]);
      expect(useMailStore.getState().emails).toEqual([]);
    });

    it('finds the target folder in the account the mail is in, not the active one', async () => {
      graphId = 'gid';
      primeStore({ emails: [row(7, { _accountId: 'g2', _mailbox: 'Junk' })], account: graphAccount, mailboxes: [], activeMailbox: 'UNIFIED', unified: true });
      useMailStore.setState({
        accounts: [graphAccount, { ...graphAccount, id: 'g2' }],
        accountMailboxes: { g2: [{ name: 'Inbox', path: 'INBOX', _graphFolderId: 'g2-inbox', children: [] }] },
      });

      await useMailStore.getState().moveEmails(['g2:Junk:7'], 'INBOX');

      expect(mockGraphMoveEmails).toHaveBeenCalledWith(expect.objectContaining({ id: 'g2' }), ['gid'], 'g2-inbox', { uids: [7], sourceMailbox: 'Junk', targetMailbox: 'INBOX' });
    });

    it('a partial failure: moved and already-gone rows leave, the failed one stays on screen and journalled', async () => {
      mockGraphMoveEmails.mockResolvedValue({
        success: true, moved: 1, done: ['g7'], gone: ['g8'], failed: [{ messageId: 'g9', error: 'ErrorQuotaExceeded' }],
      });
      primeStore({ emails: [row(7, { _graphId: 'g7' }), row(8, { _graphId: 'g8' }), row(9, { _graphId: 'g9' })], account: graphAccount, mailboxes: ARCHIVE });

      const result = await useMailStore.getState().moveEmails([k(7), k(8), k(9)], 'Archive');

      // One call for the whole folder.
      expect(mockGraphMoveEmails).toHaveBeenCalledTimes(1);
      expect(mockGraphMoveEmails).toHaveBeenCalledWith(expect.objectContaining({ id: 'a1' }), ['g7', 'g8', 'g9'], 'gfolder', { uids: [7, 8, 9], sourceMailbox: 'INBOX', targetMailbox: 'Archive' });
      // Only what landed is cleared, by the entry's id.
      const arg = graphArg({ 7: 'g7', 8: 'g8', 9: 'g9' });
      expect(mockClearOps).toHaveBeenCalledTimes(1);
      expect(mockClearOps).toHaveBeenCalledWith({ id: 1, op: 'move', accountId: 'a1', mailbox: 'INBOX', uids: [7, 8], arg });
      expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([9]);
      expect(result.notMoved).toBe(1);
      const { error, errorType } = useMailStore.getState();
      expect(error).toMatch(/keeps trying/i);
      expect(errorType).toBe('warning');
    });

    it('a call that fails outright keeps every row and the journal: "not moved yet", not thrown', async () => {
      graphId = 'gid';
      mockGraphMoveEmails.mockRejectedValue(new Error('Graph 503'));
      primeStore({ emails: [row(7)], account: graphAccount, mailboxes: ARCHIVE });

      const result = await useMailStore.getState().moveEmails([k(7)], 'Archive');

      expect(mockClearOps).not.toHaveBeenCalled();
      expect(result.notMoved).toBe(1);
      expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([7]);
      expect(useMailStore.getState().error).toMatch(/Graph 503/);
    });

    it('offline it is journalled and deferred like an IMAP move: the rows leave, the undo forgets the entry', async () => {
      netOnline = false;
      graphId = 'gid';
      mockQueueOp.mockResolvedValue(9);
      primeStore({ emails: [row(7), row(8)], account: graphAccount, mailboxes: ARCHIVE });

      const result = await useMailStore.getState().moveEmails([k(7)], 'Archive');

      expect(mockGraphMoveEmails).not.toHaveBeenCalled();
      expect(mockQueueOp).toHaveBeenCalledWith({ op: 'move', accountId: 'a1', mailbox: 'INBOX', uids: [7], arg: graphArg({ 7: 'gid' }) });
      expect(mockClearOps).not.toHaveBeenCalled();
      expect(result.moved).toHaveLength(1);
      expect(result.moved[0]).toMatchObject({ deferred: true, journalId: 9, srcUids: [7] });
      expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([8]);

      await useMailStore.getState().undo.run();
      expect(mockClearOps).toHaveBeenCalledWith(expect.objectContaining({ id: 9, op: 'move', uids: [7], arg: graphArg({ 7: 'gid' }) }));
    });
  });
});

// A Sent message moved to another folder leaves its old uid behind in places a
// slow reader still holds: the Sent cache, and a background fill's pages read
// before the move. Both would put it back in the Sent mirror, so the move
// retires the uid at once: a tombstone for every reader, and the cache row cut.
describe('moveEmails retires the uid it moved away from', () => {
  const sentRow = (uid) => row(uid, { _accountId: ACCOUNT.id, _mailbox: 'Sent', _fromSentFolder: true });

  it('tombstones a moved INBOX row and a merged Sent row alike', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 1, newUids: [41] });
    primeStore({ emails: [row(7)] });
    const sent = sentRow(5);
    useMailStore.setState({ sentEmails: [sent] });

    await useMailStore.getState().moveEmails([k(7), _selKey(sent)], 'Archive');

    const ts = useMailStore.getState().deleteTombstones;
    expect(ts.has('a1|INBOX|7')).toBe(true);
    expect(ts.has('a1|Sent|5')).toBe(true);
  });

  it('cuts the moved Sent row out of the Sent cache, not only the active folder\'s', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 1, newUids: [41] });
    primeStore({ emails: [row(7)] });
    const sent = sentRow(5);
    useMailStore.setState({ sentEmails: [sent] });

    await useMailStore.getState().moveEmails([_selKey(sent)], 'Archive');

    expect(mockSaveEmailHeaders).toHaveBeenCalledWith('a1', 'Sent', [], null, { removedUids: [5] });
    expect(useMailStore.getState().sentEmails).toEqual([]);
  });

  it('a failed move tombstones nothing: the row never left', async () => {
    mockMoveEmails.mockRejectedValue(new Error('server said no'));
    // Not journalled: nothing will finish it, so the move fails out loud.
    mockQueueOp.mockResolvedValueOnce(null);
    primeStore({ emails: [row(7)] });

    await expect(useMailStore.getState().moveEmails([k(7)], 'Archive')).rejects.toThrow('server said no');

    expect(useMailStore.getState().deleteTombstones.size).toBe(0);
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([7]);
  });

  it('undoing a move that was only journalled lifts its tombstone: the message never left', async () => {
    netOnline = false;
    primeStore({ emails: [row(7)] });
    await useMailStore.getState().moveEmails([k(7)], 'Archive');
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(true);

    await useMailStore.getState().runUndo();

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(false);
  });

  // A JMAP message keeps its id, so its uid, through a move: moved back, it is
  // back under the uid the move retired, and must not stay hidden by it.
  it('undoing a JMAP move shows the message under its old uid again', async () => {
    const jmap = { id: 'a1', email: 'a1@x', jmapSessionUrl: 'https://jmap.mock.test/session' };
    primeStore({ emails: [row(7)], account: jmap });
    await useMailStore.getState().moveEmails([k(7)], 'Archive');
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(true);

    await useMailStore.getState().runUndo();

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(false);
  });

  it('cancelling a journalled move shows its message again', async () => {
    netOnline = false;
    primeStore({ emails: [row(7)] });
    await useMailStore.getState().moveEmails([k(7)], 'Archive');
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(true);

    const { showQueuedRows } = await import('../messageMutations');
    await showQueuedRows({ op: 'move', accountId: 'a1', mailbox: 'INBOX', uids: [7] });

    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(false);
  });
});

// What a move across folders does when one part of it cannot happen.
describe('moveEmails: import-range uids and partial failures', () => {
  const IMPORT = 0xC0000009;
  const sentRow = (uid) => row(uid, { _accountId: ACCOUNT.id, _mailbox: 'Sent', _fromSentFolder: true });

  // A local-only mbox import filed into a server folder after a Graph to IMAP
  // switch: no server holds it, and Outlook answers BAD for the whole set.
  it('leaves an import-range uid where it is and moves the rest', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 1, newUids: [41] });
    primeStore({ emails: [row(7), row(IMPORT)], selected: [k(7), k(IMPORT)] });

    const result = await useMailStore.getState().moveEmails([k(7), k(IMPORT)], 'Archive');

    expect(mockQueueOp).toHaveBeenCalledWith({ op: 'move', accountId: 'a1', mailbox: 'INBOX', uids: [7], arg: { target: 'Archive' } });
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [7], 'INBOX', 'Archive', expect.any(Array));
    expect(result.moved[0]).toMatchObject({ srcUids: [7], messageIds: ['m7@mock'] });
    expect(result.skippedImport).toBe(1);
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([IMPORT]);
    expect([...useMailStore.getState().selectedEmailIds]).toEqual([k(IMPORT)]);
  });

  it('a selection of import-range uids sends nothing and journals nothing', async () => {
    primeStore({ emails: [row(IMPORT)], selected: [k(IMPORT)] });

    const result = await useMailStore.getState().moveEmails([k(IMPORT)], 'Archive');

    expect(mockQueueOp).not.toHaveBeenCalled();
    expect(mockMoveEmails).not.toHaveBeenCalled();
    expect(result).toMatchObject({ moved: [], skippedImport: 1 });
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([IMPORT]);
  });

  // Archived mail filed elsewhere on the server since: it answers OK to moving nothing.
  it('an email no longer in that folder on the server stays in the list, with no undo and a reason', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 0, newUids: null, missing: [7] });
    primeStore({ emails: [row(7)], selected: [k(7)] });

    const result = await useMailStore.getState().moveEmails([k(7)], '[Gmail]/Spam');

    const state = useMailStore.getState();
    expect(state.emails.map(e => e.uid)).toEqual([7]);
    expect(state.undo).toBeNull();
    expect(state.moveProgress).toBeNull();
    expect(state.error).toBe(t('list.moveNotInFolder', { count: 1 }));
    expect(state.error).toContain('no longer in this folder');
    expect(mockClearOps).toHaveBeenCalledTimes(1);
    expect(result.moved).toEqual([]);
  });

  it('moves the rest of the folder, and the undo covers only those', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 1, newUids: [41], missing: [7] });
    primeStore({ emails: [row(7), row(8)] });

    const result = await useMailStore.getState().moveEmails([k(7), k(8)], 'Archive');

    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([7]);
    expect(result.moved).toMatchObject([{ srcUids: [8], dstUids: [41], messageIds: ['m8@mock'] }]);
    expect(useMailStore.getState().undo.labelParams.count).toBe(1);
  });

  it('an email found in another folder leaves the list, and Undo puts it back there and on screen', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 2, newUids: [41], missing: [], found: [{ uid: 7, from: '[Gmail]/All Mail', newUid: 42 }] });
    primeStore({ emails: [row(7), row(8)] });

    const result = await useMailStore.getState().moveEmails([k(7), k(8)], '[Gmail]/Spam');

    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [7, 8], 'INBOX', '[Gmail]/Spam', ['m7@mock', 'm8@mock']);
    expect(useMailStore.getState().emails).toEqual([]);
    expect(useMailStore.getState().undo.labelParams.count).toBe(2);
    expect(result.moved).toMatchObject([
      { from: 'INBOX', srcUids: [8], dstUids: [41] },
      { from: '[Gmail]/All Mail', shownIn: 'INBOX', srcUids: [7], dstUids: [42], messageIds: ['m7@mock'] },
    ]);

    await useMailStore.getState().runUndo();
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [41], '[Gmail]/Spam', 'INBOX');
    expect(mockMoveEmails).toHaveBeenCalledWith(ACCOUNT, [42], '[Gmail]/Spam', '[Gmail]/All Mail', undefined, { mailbox: 'INBOX', uids: [7] });
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(false);
  });

  it('an email already in the target leaves the list, with nothing to undo', async () => {
    mockMoveEmails.mockResolvedValue({ success: true, moved: 1, newUids: null, missing: [], found: [{ uid: 7, from: '[Gmail]/Spam', newUid: 3 }] });
    primeStore({ emails: [row(7)] });

    const result = await useMailStore.getState().moveEmails([k(7)], '[Gmail]/Spam');

    expect(useMailStore.getState().emails).toEqual([]);
    expect(useMailStore.getState().undo).toBeNull();
    expect(useMailStore.getState().error).toBeFalsy();
    expect(result.moved).toEqual([]);
  });

  it('when the second folder fails, the first folder\'s rows still leave the list and get their undo', async () => {
    mockMoveEmails.mockImplementation(async (_a, uids, from) => {
      if (from === 'Sent') throw new Error('Sent refused');
      return { success: true, moved: uids.length, newUids: [41] };
    });
    // INBOX journalled, Sent not: nothing will finish the Sent half.
    mockQueueOp.mockImplementation(async ({ mailbox }) => (mailbox === 'Sent' ? null : 1));
    primeStore({ emails: [row(7)] });
    const sent = sentRow(5);
    useMailStore.setState({ sentEmails: [sent] });

    await expect(useMailStore.getState().moveEmails([k(7), _selKey(sent)], 'Archive')).rejects.toThrow('Sent refused');

    expect(useMailStore.getState().emails).toEqual([]);
    expect(useMailStore.getState().deleteTombstones.has('a1|INBOX|7')).toBe(true);
    expect(useMailStore.getState().deleteTombstones.has('a1|Sent|5')).toBe(false);
    expect(useMailStore.getState().sentEmails.map(e => e.uid)).toEqual([5]);
    expect(useMailStore.getState().undo).toMatchObject({ labelKey: 'undo.moved', labelParams: { count: 1 } });
    expect(useMailStore.getState().moveProgress).toBeNull();
  });

  it('a refused move the journal keeps is "not moved yet", not a failure: the rows stay, MailVault keeps trying', async () => {
    mockMoveEmails.mockRejectedValue(new Error('NO server busy'));
    primeStore({ emails: [row(7)] });

    const result = await useMailStore.getState().moveEmails([k(7)], 'Archive');

    expect(mockClearOps).not.toHaveBeenCalled();
    expect(result.moved).toEqual([]);
    expect(result.notMoved).toBe(1);
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([7]);
    const { error, errorType } = useMailStore.getState();
    expect(error).toMatch(/server busy/);
    expect(error).toMatch(/keeps trying/i);
    expect(errorType).toBe('warning');
  });
});
