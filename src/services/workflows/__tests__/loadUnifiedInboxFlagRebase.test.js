// loadUnifiedInbox reads every account's cache (an await per account), builds
// the merged list from those rows and commits it, first as a 50-row batch and
// then in growing prefixes. A flag the user wrote after the seed was painted
// (opening a message in All Inboxes marks it read) is in the store, not in the
// rows read from disk, so each of those commits used to put the old flags back.
// The commits now three-way merge the flags against the live store.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { serverUids } from '../../../stores/slices/serverUids';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}
vi.stubGlobal('navigator', { onLine: true });

const mockGetEmailHeadersPartial = vi.fn();

vi.mock('../../db', () => ({
  getCachedMailboxes: vi.fn().mockResolvedValue([{ path: 'INBOX' }]),
  getCachedMailboxEntry: vi.fn().mockResolvedValue(null),
  getEmailHeadersMeta: vi.fn().mockResolvedValue(null),
  getEmailHeadersPartial: (...a) => mockGetEmailHeadersPartial(...a),
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  readLocalEmailIndex: vi.fn().mockResolvedValue([]),
  getLocalEmails: vi.fn().mockResolvedValue([]),
  getArchivedEmails: vi.fn().mockResolvedValue([]),
  saveEmailHeaders: vi.fn().mockResolvedValue(undefined),
  listCachedUids: vi.fn(),
  getEmailHeadersByUids: vi.fn(),
  saveMailboxes: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../api', () => ({
  vaultApplyFlags: vi.fn().mockResolvedValue({}),
  fetchMailboxes: vi.fn().mockResolvedValue([]),
  // The daemon lists (and stores) IMAP/JMAP folders: the server's answer, as fetchMailboxes was before.
  loadMailboxes: vi.fn().mockResolvedValue({ mailboxes: [], source: 'server', suspectEmpty: false, changed: true }),
}));
vi.mock('../../authUtils', () => ({
  ensureFreshToken: (a) => Promise.resolve(a),
  resolveServerAccount: (id, account) => Promise.resolve({ ok: true, account }),
  hasValidCredentials: () => true,
}));
vi.mock('../../graphConfig', () => ({
  isGraphAccount: () => false,
  graphFoldersToMailboxes: () => [],
  graphMessageToEmail: (m) => m,
  isPersonalMicrosoftEmail: () => false,
}));
vi.mock('../../cacheManager', () => ({
  saveRestoreDescriptor: vi.fn(),
  getRestoreDescriptor: vi.fn().mockReturnValue(null),
  getAccountCacheMailboxes: vi.fn().mockReturnValue([{ path: 'INBOX' }]),
  listGraphMessages: vi.fn().mockResolvedValue({ headers: [], graphMessageIds: [] }),
  getGraphMessageId: vi.fn().mockReturnValue(null),
  restoreGraphIdMap: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../stores/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({
      hiddenAccounts: {}, setLastMailbox: vi.fn(), setUnreadForAccount: vi.fn(), getLastMailbox: () => 'INBOX',
    }),
  },
}));
vi.mock('../../transport', () => ({
  getDaemonHealth: () => ({ alive: false }),
  send: async (method, params) => {
    if (method === 'get_app_data_dir') return '/synthetic';
    if (method === 'folders.status' && params?.op === 'refresh') return { rows: [] };
    if (method === 'folders.status' && params?.op === 'invalidate') return { invalidated: true };
    throw new Error(`unexpected native transport method: ${method}`);
  },
}));
vi.mock('../../syncProbe', () => ({
  mailboxIsUnchanged: vi.fn(), markVerified: vi.fn(), invalidate: vi.fn(),
}));
vi.mock('../../syncService', () => ({
  syncNow: vi.fn(), waitForSync: vi.fn(), toSyncAccount: (a) => a, watchAccount: vi.fn(), unwatchAccount: vi.fn(),
}));

const { useMailStore } = await import('../../../stores/mailStore');
await import('../bindStoreActions');
const { useSearchStore } = await import('../../../stores/searchStore');
const { applySeenLocally } = await import('../messageMutations');
const { getCachedMailboxes, saveMailboxes } = await import('../../db');
const { fetchMailboxes } = await import('../../api');
const { getAccountCacheMailboxes } = await import('../../cacheManager');
const { _resetAccountMailboxes } = await import('../accountMailboxes');

const ACCOUNT = { id: 'acct-1', email: 'me@mock.test', password: 'pw' };
const stamped = (uid, flags = []) => ({
  uid, subject: `Msg ${uid}`, flags,
  date: new Date(1_700_000_000_000 + uid * 1000).toISOString(),
  _accountId: ACCOUNT.id, _accountEmail: ACCOUNT.email, _mailbox: 'INBOX',
});

function primeUnified(seedUids) {
  useMailStore.setState({
    accounts: [ACCOUNT],
    activeAccountId: ACCOUNT.id,
    activeMailbox: 'UNIFIED',
    unifiedInbox: true,
    unifiedFolder: 'INBOX',
    emails: seedUids.map(u => stamped(u)),
    localEmails: [],
    sentEmails: [],
    savedEmailIds: new Set(),
    archivedEmailIds: new Set(),
    serverUids: serverUids(new Set(seedUids), { complete: false }),
    deleteTombstones: new Set(),
    totalEmails: seedUids.length,
    loadSentHeaders: vi.fn(),
  });
}

function parked() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

const markRead = (uid) =>
  applySeenLocally(useMailStore, { accountId: ACCOUNT.id, mailbox: 'INBOX', uid, read: true, isUnified: true });
const storeRow = (uid) => useMailStore.getState().emails.find(e => e.uid === uid);

beforeEach(() => {
  vi.clearAllMocks();
  _resetAccountMailboxes();
  getCachedMailboxes.mockResolvedValue([{ path: 'INBOX' }]);
  getAccountCacheMailboxes.mockReturnValue([{ path: 'INBOX' }]);
  fetchMailboxes.mockResolvedValue([]);
});

describe('launch in All Inboxes, with no account opened yet', () => {
  it('has the folder list of the account behind the view, for Move and Spam', async () => {
    primeUnified([30]);
    useMailStore.setState({ mailboxes: [] });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [stamped(30)], totalEmails: 1 });
    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
    expect(useMailStore.getState().mailboxes).toEqual([{ path: 'INBOX' }]);
  });

  it('has the folder list of every other account in the view', async () => {
    primeUnified([30]);
    useMailStore.setState({ accounts: [ACCOUNT, { ...ACCOUNT, id: 'acct-2', email: 'two@mock.test' }], accountMailboxes: {} });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [stamped(30)], totalEmails: 1 });
    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
    await vi.waitFor(() => expect(useMailStore.getState().accountMailboxes).toEqual({ 'acct-2': [{ path: 'INBOX' }] }));
  });

  it('asks the server for the first account when nothing ever saved its list', async () => {
    primeUnified([30]);
    useMailStore.setState({ mailboxes: [], accountMailboxes: {} });
    getCachedMailboxes.mockResolvedValue(null);
    getAccountCacheMailboxes.mockReturnValue(null);
    const listed = [{ path: 'INBOX' }, { path: 'Archive' }];
    fetchMailboxes.mockResolvedValue(listed);
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [stamped(30)], totalEmails: 1 });
    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
    await vi.waitFor(() => expect(useMailStore.getState().mailboxes).toEqual(listed));
    expect(saveMailboxes).toHaveBeenCalledWith(ACCOUNT.id, listed);
  });

  it('does not put that late list over another account opened meanwhile', async () => {
    primeUnified([30]);
    useMailStore.setState({ mailboxes: [], accountMailboxes: {} });
    getCachedMailboxes.mockResolvedValue(null);
    getAccountCacheMailboxes.mockReturnValue(null);
    const answer = parked();
    fetchMailboxes.mockReturnValue(answer.promise);
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [stamped(30)], totalEmails: 1 });
    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
    await vi.waitFor(() => expect(fetchMailboxes).toHaveBeenCalled());
    useMailStore.setState({ activeAccountId: 'acct-2' });
    answer.resolve([{ path: 'INBOX' }]);
    await vi.waitFor(() => expect(useMailStore.getState().accountMailboxes[ACCOUNT.id]).toEqual([{ path: 'INBOX' }]));
    expect(useMailStore.getState().mailboxes).toEqual([]);
  });

  it('leaves a list that is already there', async () => {
    primeUnified([30]);
    const held = [{ path: 'INBOX' }, { path: 'New' }];
    useMailStore.setState({ mailboxes: held });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [stamped(30)], totalEmails: 1 });
    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
    expect(useMailStore.getState().mailboxes).toBe(held);
  });
});

describe('loadUnifiedInbox — a flag written while the disk read is on the wire survives its commit', () => {
  it('the first batch keeps \\Seen', async () => {
    const seed = [30, 29, 28];
    primeUnified(seed);
    const disk = parked();
    mockGetEmailHeadersPartial.mockReturnValue(disk.promise);

    const done = useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
    await vi.waitFor(() => expect(mockGetEmailHeadersPartial).toHaveBeenCalled());

    markRead(29);
    disk.resolve({ emails: seed.map(u => stamped(u)), totalEmails: 3 });
    await done;

    expect(storeRow(29).flags).toContain('\\Seen');
    expect(storeRow(30).flags).toEqual([]);
  });

  it('a write between the progressive chunks survives the next chunk and the ones after it', async () => {
    const uids = Array.from({ length: 120 }, (_, i) => 120 - i); // three chunks of 50
    primeUnified(uids.slice(0, 3));
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: uids.map(u => stamped(u)), totalEmails: 120 });

    // The first batch (50 rows) lands, then the loader yields before the next
    // chunk: the user opens message 100 in that gap.
    let written = false;
    const unsubscribe = useMailStore.subscribe((s) => {
      if (!written && s.emails.length === 50 && s.loadingProgress) {
        written = true;
        queueMicrotask(() => markRead(100));
      }
    });
    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
    unsubscribe();

    expect(written).toBe(true);
    expect(useMailStore.getState().emails).toHaveLength(120);
    expect(storeRow(100).flags).toContain('\\Seen');
    expect(storeRow(99).flags).toEqual([]);
  });
});

// The inbox list places a lesson older than its last row only once the list is whole.
describe('All Inboxes says while its list is not whole yet', () => {
  const uids = Array.from({ length: 120 }, (_, i) => 120 - i);
  // Every list put on screen by `run` until `count` rows are in: its rows, and whether it said more come.
  const painted = async (count, run) => {
    const seen = [];
    const unsubscribe = useMailStore.subscribe((s, prev) => {
      if (s.activeMailbox === 'UNIFIED' && s.emails !== prev.emails) seen.push([s.emails.length, !!s.loadingProgress]);
    });
    await run();
    await vi.waitFor(() => {
      expect(useMailStore.getState().emails).toHaveLength(count);
      expect(useMailStore.getState().loadingProgress).toBeNull();
    });
    unsubscribe();
    return seen;
  };

  it('from the rows it opens with until the last are in', async () => {
    primeUnified([]);
    useMailStore.setState({ activeMailbox: 'INBOX', unifiedInbox: false, loadingProgress: null, emails: uids.slice(0, 10).map(u => stamped(u)) });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: uids.map(u => stamped(u)), totalEmails: 120 });
    const seen = await painted(120, () => useMailStore.getState().setUnifiedInbox(true));
    expect(seen[0]).toEqual([10, true]);
    expect(seen.filter(([n, more]) => n < 120 && !more)).toEqual([]);
  });

  it('at launch too, while one account is still read', async () => {
    primeUnified([]);
    const two = { ...ACCOUNT, id: 'acct-2', email: 'two@mock.test' };
    useMailStore.setState({ accounts: [ACCOUNT, two], loadingProgress: null });
    const late = parked();
    mockGetEmailHeadersPartial.mockImplementation((id) => (id === ACCOUNT.id
      ? Promise.resolve({ emails: [stamped(30)], totalEmails: 1 }) : late.promise));
    const seen = await painted(2, async () => {
      const done = useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
      await vi.waitFor(() => expect(useMailStore.getState().emails).toHaveLength(1));
      expect(useMailStore.getState().loadingProgress).toBeTruthy();
      late.resolve({ emails: [stamped(29)], totalEmails: 1 });
      await done;
    });
    expect(seen[0]).toEqual([1, true]);
  });

  it('and not when a short list that is whole is read again', async () => {
    primeUnified([30, 29, 28]);
    useMailStore.setState({ loadingProgress: null });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [30, 29, 28].map(u => stamped(u)), totalEmails: 3 });
    const seen = await painted(3, () => useMailStore.getState().loadUnifiedInbox(null, 'INBOX'));
    expect(seen.filter(([, more]) => more)).toEqual([]);
  });
});

// The daemon announced a flag another device changed, and All Inboxes re-reads
// every account's cache. The list took the new flags; the open message, its
// thread, the cached body and a search hit kept the old ones.
describe('loadUnifiedInbox — a flag another device changed reaches every container the message is in', () => {
  it('the reader, the open thread, the cached body and a search hit turn unread with the list row', async () => {
    const seed = [30, 29, 28];
    const read = (uid) => stamped(uid, ['\\Seen']);
    primeUnified(seed);
    useMailStore.setState({
      emails: seed.map(read),
      selectedEmail: read(29),
      selectedEmailId: `${ACCOUNT.id}-INBOX-29`,
      selectedThread: { threadId: 't', emails: [read(29), read(28)] },
      emailCache: new Map([[`${ACCOUNT.id}-INBOX-29`, { email: read(29), timestamp: 1, size: 0 }]]),
    });
    useSearchStore.setState({
      searchActive: false,
      searchResults: [read(29)],
      indexedSearchRows: { [ACCOUNT.id]: [read(29)] },
      searchRowsOutsideIndex: [],
      excludedSearchCopies: new Set(),
    });
    // The cache says 29 is unread now; the others are as they were.
    mockGetEmailHeadersPartial.mockResolvedValue({
      emails: seed.map(u => stamped(u, u === 29 ? [] : ['\\Seen'])), totalEmails: 3,
    });

    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');

    const mail = useMailStore.getState();
    const search = useSearchStore.getState();
    expect({
      list: storeRow(29).flags,
      reader: mail.selectedEmail.flags,
      thread: mail.selectedThread.emails.find(e => e.uid === 29).flags,
      cache: mail.emailCache.get(`${ACCOUNT.id}-INBOX-29`).email.flags,
      searchList: search.searchResults[0].flags,
      searchPool: search.indexedSearchRows[ACCOUNT.id][0].flags,
    }).toEqual({ list: [], reader: [], thread: [], cache: [], searchList: [], searchPool: [] });
    expect(mail.selectedThread.emails.find(e => e.uid === 28).flags).toEqual(['\\Seen']);
  });
});
