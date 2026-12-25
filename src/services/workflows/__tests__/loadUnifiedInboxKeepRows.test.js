// Every refresh of All Inboxes (the timer, new mail, Refresh, a sync that ended) read the accounts'
// caches again and put the list back on screen from its first 50 rows, 50 at a time: whoever had
// scrolled down was moved, and the rows flickered. What a 500-row read of an account does not reach
// was gone for good.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serverUids } from '../../../stores/slices/serverUids';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}
vi.stubGlobal('navigator', { onLine: true });

// The header cache on disk: `<account> <folder>` -> rows. `broken`: reads that fail; `gate`: a read waits on it.
let disk;
let broken;
let gate;
const at = (id, box) => disk.get(`${id} ${box}`);
const newest = (rows) => [...rows].sort((a, b) => b.uid - a.uid);
const readPartial = vi.fn(async (id, box, limit) => {
  const waits = gate?.(id, box);
  if (waits) await waits;
  if (broken.has('partial')) return null;
  const rows = at(id, box);
  return rows ? { emails: newest(rows).slice(0, limit), totalEmails: rows.length, totalCached: rows.length } : null;
});

// Says a failed read and "none of them" the same way, like the real one.
const readByUids = vi.fn(async (id, box, uids) => (broken.has('byUids') ? [] : (at(id, box) || []).filter((r) => uids.includes(r.uid))));

vi.mock('../../db', () => ({
  getCachedMailboxes: vi.fn().mockResolvedValue([{ path: 'INBOX' }, { path: 'Sent' }]),
  getCachedMailboxEntry: vi.fn().mockResolvedValue(null),
  getEmailHeadersMeta: vi.fn().mockResolvedValue(null),
  getEmailHeadersPartial: (...a) => readPartial(...a),
  getVaultUidSets: vi.fn(async () => ({ saved: new Set(), archived: new Set() })),
  readLocalEmailIndex: vi.fn().mockResolvedValue([]),
  getLocalEmails: vi.fn().mockResolvedValue([]),
  getArchivedEmails: vi.fn().mockResolvedValue([]),
  saveEmailHeaders: vi.fn().mockResolvedValue(undefined),
  listCachedUids: async (id, box, since) => (broken.has('list') ? null : {
    uids: (at(id, box) || []).map((r) => r.uid),
    changed: since === null ? [] : (at(id, box) || []).filter((r) => r.writtenAt >= since).map((r) => r.uid),
  }),
  getEmailHeadersByUids: (...a) => readByUids(...a),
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
  getAccountCacheMailboxes: vi.fn().mockReturnValue([{ path: 'INBOX' }, { path: 'Sent' }]),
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
const { clearUnifiedFolders } = await import('../unifiedFolderCache');
const { getRestoreDescriptor } = await import('../../cacheManager');

const A = { id: 'acct-1', email: 'me@mock.test', password: 'pw' };
const B = { id: 'acct-2', email: 'two@mock.test', password: 'pw' };
const row = (uid, account = A, mailbox = 'INBOX') => ({
  uid, subject: `Msg ${uid}`, flags: [], date: new Date(1_700_000_000_000 + uid * 1000).toISOString(),
  _accountId: account.id, _accountEmail: account.email, _mailbox: mailbox,
});
const upTo = (n, ...of) => Array.from({ length: n }, (_, i) => row(n - i, ...of));
const store = () => useMailStore.getState();
const uids = () => store().emails.map((e) => e.uid);
const refresh = () => store().loadUnifiedInbox(null, 'INBOX');

/** All Inboxes on screen with `rows`, whole. */
function show(rows, accounts = [A]) {
  useMailStore.setState({
    accounts, activeAccountId: A.id, activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedGroup: null, unifiedFolder: 'INBOX',
    emails: rows, localEmails: [], sentEmails: [], savedEmailIds: new Set(), archivedEmailIds: new Set(),
    serverUids: serverUids(new Set(), { complete: false }), deleteTombstones: new Set(), totalEmails: rows.length,
    loading: false, loadingProgress: null, loadSentHeaders: vi.fn(),
  });
}

let painted;
let stop;
beforeEach(() => {
  vi.clearAllMocks();
  clearUnifiedFolders();
  disk = new Map();
  broken = new Set();
  gate = null;
  painted = [];
  stop = useMailStore.subscribe((s, prev) => { if (s.emails !== prev.emails) painted.push(s); });
});
afterEach(() => stop());
const lengths = () => painted.map((s) => s.emails.length);

describe('a refresh of All Inboxes', () => {
  it('never cuts the list back to its first 50 rows', async () => {
    disk.set('acct-1 INBOX', upTo(120));
    show(upTo(120));
    painted.length = 0;
    await refresh();
    expect(Math.min(...lengths())).toBe(120);
    expect(uids()).toEqual(upTo(120).map((r) => r.uid));
  });

  it('keeps the rows past the 500 one read brings', async () => {
    disk.set('acct-1 INBOX', upTo(620));
    show(upTo(600));
    painted.length = 0;
    await refresh();
    // The 20 new ones too, in one go.
    expect(new Set(lengths())).toEqual(new Set([620]));
    expect(uids().at(-1)).toBe(1);
  });

  it('puts new mail on top and lets no row go, nor calls the list cut short', async () => {
    disk.set('acct-1 INBOX', upTo(121));
    show(upTo(120));
    painted.length = 0;
    await refresh();
    expect(painted.every((s) => s.emails.length === 121 && !s.loadingProgress)).toBe(true);
    expect(uids()[0]).toBe(121);
  });

  it('takes out mail that is gone, far down too', async () => {
    const gone = new Set([90, 10]);
    disk.set('acct-1 INBOX', upTo(600).filter((r) => !gone.has(r.uid)));
    show(upTo(600));
    painted.length = 0;
    await refresh();
    expect(Math.min(...lengths())).toBe(598);
    expect(uids().filter((uid) => gone.has(uid))).toEqual([]);
  });

  it('takes out the only row past the 500 when it is gone', async () => {
    disk.set('acct-1 INBOX', upTo(620).filter((r) => r.uid !== 120));
    show(upTo(620).filter((r) => r.uid >= 120));
    await refresh();
    expect(uids()).not.toContain(120);
    expect(uids()).toHaveLength(500);
  });

  it('keeps an account whose cache could not be read', async () => {
    disk.set('acct-1 INBOX', upTo(80));
    show([...upTo(80), ...upTo(80, B)].sort((x, y) => y.uid - x.uid), [A, B]);
    painted.length = 0;
    await refresh();
    expect(Math.min(...lengths())).toBe(160);
  });

  it.each(['list', 'byUids'])('keeps the rows past the 500 when they could not be read (%s)', async (what) => {
    disk.set('acct-1 INBOX', upTo(600));
    show(upTo(600));
    broken.add(what);
    await refresh();
    expect(uids()).toHaveLength(600);
  });

  it('asks again only for the rows past the 500 that were written since, a missed one until it comes', async () => {
    const seen = (uid) => store().emails.find((e) => e.uid === uid).flags;
    const write = (uid) => disk.set('acct-1 INBOX', at('acct-1', 'INBOX').map((r) => (r.uid === uid ? { ...r, flags: ['\\Seen'], writtenAt: Date.now() + 60_000 } : r)));
    disk.set('acct-1 INBOX', upTo(2500));
    show(upTo(2500));
    await refresh();
    readByUids.mockClear();
    await refresh();
    expect(readByUids).not.toHaveBeenCalled();

    write(7);
    broken.add('byUids');
    await refresh();
    expect(seen(7)).toEqual([]);
    broken.clear();
    readByUids.mockClear();
    await refresh();
    expect(readByUids.mock.calls.map(([, , asked]) => asked)).toEqual([[7]]);
    expect(seen(7)).toEqual(['\\Seen']);
    expect(uids()).toHaveLength(2500);
  });

  it('drops the rows of an account no longer in the view', async () => {
    disk.set('acct-1 INBOX', upTo(60));
    show([...upTo(60), ...upTo(60, B)].sort((x, y) => y.uid - x.uid), [A]);
    await refresh();
    expect(store().emails.every((e) => e._accountId === A.id)).toBe(true);
    expect(uids()).toHaveLength(60);
  });

  it('that lands while the list is still filling keeps what is there and fills the rest', async () => {
    disk.set('acct-1 INBOX', upTo(400));
    show([]);
    const filling = new Promise((r) => {
      const off = useMailStore.subscribe((s) => { if (s.emails.length >= 150) { off(); r(); } });
    });
    const opening = refresh();
    await filling;
    const had = store().emails.length;
    expect(had).toBeLessThan(400);
    painted.length = 0;
    await Promise.all([opening, refresh()]);
    expect(Math.min(...lengths())).toBeGreaterThanOrEqual(had);
    expect(uids()).toHaveLength(400);
    expect(store().loadingProgress).toBeNull();
  });

  it('keeps every row of a short list while one account is still read', async () => {
    disk.set('acct-1 INBOX', upTo(60));
    disk.set('acct-2 INBOX', []);
    show(upTo(45), [A, B]);
    let release;
    gate = (id) => (id === B.id ? new Promise((r) => { release = r; }) : null);
    painted.length = 0;
    const done = refresh();
    await vi.waitFor(() => expect(painted.length).toBeGreaterThan(0));
    const early = uids();
    release();
    await done;
    expect(upTo(45).every((r) => early.includes(r.uid))).toBe(true);
    expect(uids()).toHaveLength(60);
  });

  it('shows each account as it is read while the view opens, past the 50th row too', async () => {
    const C = { id: 'acct-3', email: 'three@mock.test', password: 'pw' };
    const older = (r, i) => ({ ...r, date: new Date(1_600_000_000_000 - i * 1000).toISOString() });
    disk.set('acct-1 INBOX', upTo(60));
    disk.set('acct-2 INBOX', upTo(5, B).map((r) => ({ ...r, date: new Date(1_800_000_000_000 + r.uid).toISOString() })));
    disk.set('acct-3 INBOX', []);
    show(upTo(3).map(older), [A, B, C]);
    disk.set('acct-1 INBOX', [...upTo(60).slice(0, 57), ...upTo(3).map(older)]);
    const open = {};
    gate = (id) => (id === A.id ? null : new Promise((r) => { open[id] = r; }));
    const done = refresh();
    await vi.waitFor(() => expect(uids().length).toBeGreaterThan(50));
    open[B.id]();
    await vi.waitFor(() => expect(store().emails.some((e) => e._accountId === B.id)).toBe(true));
    open[C.id]();
    await done;
    expect(uids()).toHaveLength(65);
  });

  it.each([0, 1, 30])('reads a list of %i again as it is', async (n) => {
    disk.set('acct-1 INBOX', upTo(n));
    show(upTo(n));
    painted.length = 0;
    await refresh();
    expect(lengths().every((length) => length === n)).toBe(true);
    expect(store()).toMatchObject({ loading: false, loadingProgress: null });
  });

  it('empties a list whose mail is all gone', async () => {
    disk.set('acct-1 INBOX', []);
    show(upTo(30));
    await refresh();
    expect(uids()).toEqual([]);
  });
});

// An account's restore window is a copy in memory of its newest 50 rows, from when it was last open.
// Mail deleted elsewhere while the Mac slept was still in it, and came back into the list.
describe('a refresh after a wake, with a restore window older than the cache', () => {
  const windows = (of) => getRestoreDescriptor.mockImplementation((id, box) => (of[`${id} ${box}`] ? { firstWindow: of[`${id} ${box}`] } : null));
  afterEach(() => getRestoreDescriptor.mockImplementation(() => null));
  const everShown = (uid) => painted.some((s) => s.emails.some((e) => e.uid === uid));

  it.each([40, 120])('never shows mail that is gone (a list of %i)', async (n) => {
    const now = upTo(n).filter((r) => r.uid !== n - 2);
    disk.set('acct-1 INBOX', now);
    windows({ 'acct-1 INBOX': upTo(n).slice(0, 50) });
    show(now);
    painted.length = 0;
    await refresh();
    expect(painted.length).toBeGreaterThan(0);
    expect(everShown(n - 2)).toBe(false);
    expect(uids()).toEqual(now.map((r) => r.uid));
  });

  it('adds nothing from the window of an account whose cache cannot be read', async () => {
    broken.add('partial');
    windows({ 'acct-1 INBOX': upTo(40) });
    show(upTo(40).slice(3));
    painted.length = 0;
    await refresh();
    expect(everShown(40)).toBe(false);
    expect(uids()).toEqual(upTo(37).map((r) => r.uid));
  });

  it('takes a gone row off as soon as its account answered, not when the last one did', async () => {
    disk.set('acct-1 INBOX', upTo(30).filter((r) => r.uid !== 7));
    disk.set('acct-2 INBOX', []);
    show(upTo(30), [A, B]);
    let release;
    gate = (id) => (id === B.id ? new Promise((r) => { release = r; }) : null);
    painted.length = 0;
    const done = refresh();
    await vi.waitFor(() => expect(painted.length).toBeGreaterThan(0));
    const early = uids();
    release();
    await done;
    expect(early).toHaveLength(29);
    expect(early).not.toContain(7);
  });

  it('keeps what no cache of the server\'s rows can hold: mail only in the vault, and mail being sent', async () => {
    const vaultOnly = { ...row(50), source: 'local', isArchived: true };
    const sending = { ...row(51), _optimistic: true };
    const { readLocalEmailIndex, getVaultUidSets } = await import('../../db');
    getVaultUidSets.mockResolvedValueOnce({ saved: new Set([50]), archived: new Set([50]) });
    readLocalEmailIndex.mockResolvedValueOnce([{ ...vaultOnly }]);
    disk.set('acct-1 INBOX', upTo(40));
    windows({ 'acct-1 INBOX': [sending, vaultOnly, ...upTo(40)] });
    show([sending, ...upTo(40)]);
    useMailStore.setState({ viewMode: 'all', localEmails: [{ ...vaultOnly }], archivedEmailIds: new Set(['acct-1:INBOX:50']) });
    store().updateSortedEmails();
    const drawn = [store().sortedEmails];
    const off = useMailStore.subscribe((s, prev) => { if (s.sortedEmails !== prev.sortedEmails) drawn.push(s.sortedEmails); });
    painted.length = 0;
    await refresh();
    off();
    expect(painted.length).toBeGreaterThan(0);
    expect(Math.min(...lengths())).toBe(41);
    expect(drawn.map((rows) => rows.length).filter((n) => n !== 42)).toEqual([]);
    // The vault's row is the vault's, never one of the server's.
    expect(new Set(drawn.map((rows) => rows.find((e) => e.uid === 50)?.source))).toEqual(new Set(['local']));
  });
});

describe('a refresh that is under way when the view moves', () => {
  const sentOnly = () => painted.filter((s) => s.unifiedFolder === 'Sent')
    .every((s) => s.emails.every((e) => e._mailbox === 'Sent'));

  it('puts no row of the folder left into the one opened', async () => {
    disk.set('acct-1 INBOX', upTo(120));
    disk.set('acct-1 Sent', upTo(70, A, 'Sent'));
    show(upTo(120));
    let release;
    gate = (id, box) => (box === 'INBOX' ? new Promise((r) => { release = r; }) : null);
    const old = refresh();
    await vi.waitFor(() => expect(release).toBeTruthy());
    const opened = store().switchUnifiedFolder('Sent');
    release();
    await Promise.all([old, opened]);
    await vi.waitFor(() => expect(uids()).toHaveLength(70));
    expect(sentOnly()).toBe(true);
  });

  it('writes nothing once the folder changed, whoever stops it', async () => {
    disk.set('acct-1 INBOX', upTo(120));
    show(upTo(120));
    let release;
    gate = () => new Promise((r) => { release = r; });
    const old = refresh();
    await vi.waitFor(() => expect(release).toBeTruthy());
    useMailStore.setState({ unifiedFolder: 'Sent', emails: [] });
    release();
    await old;
    expect(uids()).toEqual([]);
  });
});

// At a first launch no account has a cache yet: All Inboxes said "no mail" (and pinned the daily
// lesson over the empty list) until the first check brought some, seconds later.
describe('All Inboxes before the first check of an account has ended', () => {
  let n = 0;
  const fresh = () => ({ id: `new-${++n}`, email: `new-${n}@mock.test`, password: 'pw' });
  const open = (...accounts) => {
    show([], accounts);
    useMailStore.setState({ sortedEmails: [], loading: true, failingAccounts: {}, viewMode: 'all' });
    return refresh();
  };
  const waits = () => ({ loading: store().loading, pending: store().firstCheckPending });
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    useMailStore.setState({ unifiedInbox: false });
    vi.useRealTimers();
    vi.stubGlobal('navigator', { onLine: true });
  });

  it('says loading, not "no mail", and shows the mail once it is there', async () => {
    const one = fresh();
    const states = [];
    await open(one);
    const off = useMailStore.subscribe((s) => states.push([s.emails.length, s.loading]));
    expect(waits()).toEqual({ loading: true, pending: true });
    await vi.advanceTimersByTimeAsync(3000);
    expect(waits()).toEqual({ loading: true, pending: true });
    disk.set(`${one.id} INBOX`, upTo(3, one));
    await vi.advanceTimersByTimeAsync(1500);
    off();
    expect(uids()).toEqual([3, 2, 1]);
    expect(waits()).toEqual({ loading: false, pending: false });
    expect(states.filter(([rows, loading]) => !rows && !loading)).toEqual([]);
  });

  it('says "no mail" once the check found an empty inbox', async () => {
    const one = fresh();
    await open(one);
    disk.set(`${one.id} INBOX`, []);
    await vi.advanceTimersByTimeAsync(1500);
    expect(waits()).toEqual({ loading: false, pending: false });
  });

  it('stops waiting for an account that cannot be reached', async () => {
    const one = fresh();
    await open(one);
    store().noteAccountResults([{ accountId: one.id, success: false }]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(waits()).toEqual({ loading: false, pending: false });
  });

  it('stops waiting when no check comes, and does not start over', async () => {
    const one = fresh();
    await open(one);
    await vi.advanceTimersByTimeAsync(20_000);
    await refresh();
    expect(waits()).toEqual({ loading: true, pending: true });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(waits()).toEqual({ loading: false, pending: false });
    await refresh();
    expect(waits()).toEqual({ loading: false, pending: false });
  });

  it('does not wait offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    await open(fresh());
    expect(waits()).toEqual({ loading: false, pending: false });
  });

  it('shows the mail of one account while another is still waited for', async () => {
    const [one, two] = [fresh(), fresh()];
    disk.set(`${one.id} INBOX`, upTo(3, one));
    await open(one, two);
    expect(uids()).toEqual([3, 2, 1]);
    expect(waits()).toEqual({ loading: false, pending: true });
  });

  it('shows what the vault holds meanwhile', async () => {
    const one = fresh();
    const { readLocalEmailIndex, getVaultUidSets } = await import('../../db');
    getVaultUidSets.mockResolvedValueOnce({ saved: new Set([7]), archived: new Set([7]) });
    readLocalEmailIndex.mockResolvedValueOnce([{ ...row(7, one), isLocal: true }]);
    const opened = open(one);
    useMailStore.setState({ viewMode: 'local' });
    await opened;
    expect(store().sortedEmails).toHaveLength(1);
    expect(waits()).toEqual({ loading: false, pending: true });
  });
});

// Coming from an account's inbox, All Inboxes takes that list over: it is as old as the account's
// last read, and what was deleted elsewhere since came along with it.
describe('All Inboxes opened from an account whose list is older than the cache', () => {
  const openFrom = async (rows, accounts = [A]) => {
    show(rows, accounts);
    useMailStore.setState({ activeMailbox: 'INBOX', unifiedInbox: false });
    painted.length = 0;
    await store().loadUnifiedInbox({ activeAccountId: A.id, emails: rows }, 'INBOX');
  };

  it.each([30, 700])('leaves out mail that is gone (a list of %i)', async (n) => {
    const now = upTo(n).filter((r) => r.uid !== 7);
    disk.set('acct-1 INBOX', now);
    await openFrom(upTo(n));
    expect(uids()).toEqual(now.map((r) => r.uid));
  });

  it('takes a gone row off as soon as that account answered', async () => {
    disk.set('acct-1 INBOX', upTo(30).filter((r) => r.uid !== 7));
    disk.set('acct-2 INBOX', []);
    show(upTo(30), [A, B]);
    let release;
    gate = (id) => (id === B.id ? new Promise((r) => { release = r; }) : null);
    const done = store().loadUnifiedInbox({ activeAccountId: A.id, emails: upTo(30) }, 'INBOX');
    await vi.waitFor(() => expect(uids()).toHaveLength(29));
    release();
    await done;
    expect(uids()).not.toContain(7);
  });

  it('keeps the rows past what one read of the cache brings, and reads none of them again', async () => {
    disk.set('acct-1 INBOX', upTo(700));
    await openFrom(upTo(700).map((r) => ({ ...r, _mailbox: undefined })));
    expect(uids()).toEqual(upTo(700).map((r) => r.uid));
    expect(store().emails.every((e) => e._mailbox === 'INBOX')).toBe(true);
    expect(readByUids).not.toHaveBeenCalled();
  });

  it('keeps every row when the cache cannot be read', async () => {
    broken.add('partial');
    await openFrom(upTo(80));
    expect(uids()).toEqual(upTo(80).map((r) => r.uid));
  });

  it('keeps mail only in the vault and mail being sent', async () => {
    const vaultOnly = { ...row(50), source: 'local', isArchived: true };
    const { readLocalEmailIndex, getVaultUidSets } = await import('../../db');
    getVaultUidSets.mockResolvedValueOnce({ saved: new Set([50]), archived: new Set([50]) });
    readLocalEmailIndex.mockResolvedValueOnce([{ ...vaultOnly }]);
    disk.set('acct-1 INBOX', upTo(10));
    useMailStore.setState({ viewMode: 'all' });
    await openFrom([vaultOnly, { ...row(49), _optimistic: true }, ...upTo(10)]);
    expect(store().sortedEmails.slice(0, 3).map((e) => [e.uid, e.source])).toEqual([[50, 'local'], [49, 'server'], [10, 'server']]);
  });
});
