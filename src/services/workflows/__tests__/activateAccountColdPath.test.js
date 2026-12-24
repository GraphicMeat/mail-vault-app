// server uid completeness on activateAccount()'s cold-open paths — this is the
// function every sidebar/folder click and app-launch quick-load actually
// calls (see Sidebar.jsx, App.jsx), so it is the real first-visit-this-
// session path, not just loadEmails()'s refresh cycle. See
// task-1-report.md, "Fix round 2".
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { serverUids } from '../../../stores/slices/serverUids';
// Real, unmocked leaf module — proves loadMailboxes's freshness gate actually
// consumes the flag Refresh sets, not just that the module exists in
// isolation (mailboxRefetch.test.js) or that refreshCurrentView calls the
// producer (refreshCurrentViewSubtree.test.js).
import { forceMailboxRefetch } from '../helpers/mailboxRefetch';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}
vi.stubGlobal('navigator', { onLine: true });

const mockGetCachedMailboxEntry = vi.fn().mockResolvedValue(null);
const mockGetEmailHeadersMeta = vi.fn().mockResolvedValue(null);
const mockGetEmailHeadersPartial = vi.fn().mockResolvedValue({ emails: [], totalEmails: 0 });
const mockGetArchivedEmailIds = vi.fn().mockResolvedValue(new Set());
const mockGetSavedEmailIds = vi.fn().mockResolvedValue(new Set());
const mockSaveEmailHeaders = vi.fn().mockResolvedValue(undefined);
const mockSaveMailboxes = vi.fn().mockResolvedValue(undefined);
const mockClearMailboxCache = vi.fn().mockResolvedValue(undefined);
const mockGetArchivedEmails = vi.fn().mockResolvedValue(undefined);

vi.mock('../../db', () => ({
  getCachedMailboxEntry: (...a) => mockGetCachedMailboxEntry(...a),
  getEmailHeadersMeta: (...a) => mockGetEmailHeadersMeta(...a),
  getEmailHeadersPartial: (...a) => mockGetEmailHeadersPartial(...a),
  // The registry read the callers use now, derived from the two getters
  // above so every test's per-case values still drive it (null archived =
  // the whole read unknown).
  getVaultUidSets: async (...a) => {
    const archived = await mockGetArchivedEmailIds(...a);
    if (archived == null) return null;
    return { saved: (await mockGetSavedEmailIds(...a)) ?? new Set(), archived };
  },
  saveEmailHeaders: (...a) => mockSaveEmailHeaders(...a),
  saveMailboxes: (...a) => mockSaveMailboxes(...a),
  // Referenced as plain properties (not necessarily called) when
  // loadLocalEmails() builds headerMemo.recall()'s `io` argument — accessing
  // an unmocked property throws under vitest's strict module mock, even
  // though recall() only invokes them on a memo hit (never true here).
  listCachedUids: vi.fn(),
  getEmailHeadersByUids: vi.fn(),
  clearMailboxCache: (...a) => mockClearMailboxCache(...a),
  getArchivedEmails: (...a) => mockGetArchivedEmails(...a),
}));

const mockFetchEmails = vi.fn();
const mockCheckMailboxStatus = vi.fn();
const mockFetchMailboxes = vi.fn().mockResolvedValue([]);
const serverListing = (mailboxes) => ({ mailboxes, source: 'server', suspectEmpty: false });
const mockLoadMailboxes = vi.fn().mockResolvedValue(serverListing([]));
const mockSearchAllUids = vi.fn().mockResolvedValue([]);
vi.mock('../../api', () => ({
  fetchEmails: (...a) => mockFetchEmails(...a),
  checkMailboxStatus: (...a) => mockCheckMailboxStatus(...a),
  fetchMailboxes: (...a) => mockFetchMailboxes(...a),
  loadMailboxes: (...a) => mockLoadMailboxes(...a),
  searchAllUids: (...a) => mockSearchAllUids(...a),
  fetchHeadersByUids: vi.fn().mockResolvedValue({ emails: [] }),
  fetchChangedFlags: vi.fn().mockResolvedValue([]),
  // activateAccount's tail sweeps STATUS for the closed folders.
  fetchFolderStatus: vi.fn().mockResolvedValue([]),
  graphListFolders: vi.fn().mockResolvedValue([]),
  graphListMessages: vi.fn().mockResolvedValue({ headers: [], graphMessageIds: [] }),
}));

const resolveNow = (id, account) => Promise.resolve({ ok: true, account });
const mockResolveServerAccount = vi.fn(resolveNow);
vi.mock('../../authUtils', () => ({
  ensureFreshToken: (a) => Promise.resolve(a),
  resolveServerAccount: (...a) => mockResolveServerAccount(...a),
  // The tail registers this account's IDLE watcher.
  hasValidCredentials: (a) => !!(a?.password || a?.oauth2AccessToken),
}));
vi.mock('../../graphConfig', () => ({
  isGraphAccount: () => false,
  graphFoldersToMailboxes: () => [],
  graphMessageToEmail: (m) => m,
  isPersonalMicrosoftEmail: () => false,
}));
const mockGetRestoreDescriptor = vi.fn().mockReturnValue(null);
vi.mock('../../cacheManager', () => ({
  saveRestoreDescriptor: vi.fn(),
  getRestoreDescriptor: (...a) => mockGetRestoreDescriptor(...a),
  listGraphMessages: vi.fn().mockResolvedValue({ headers: [], graphMessageIds: [] }),
  getGraphMessageId: vi.fn().mockReturnValue(null),
  resolveGraphMessageId: vi.fn().mockResolvedValue(null),
  restoreGraphIdMap: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../stores/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({
      hiddenAccounts: {},
      setLastMailbox: vi.fn(),
      setUnreadForAccount: vi.fn(),
      getLastMailbox: () => 'INBOX',
    }),
  },
}));
const mockGetDaemonHealth = vi.fn().mockReturnValue({ alive: false });
const mockTransportSend = vi.fn(async (method, params) => {
  if (method === 'get_app_data_dir') return '/synthetic';
  if (method === 'folders.status' && params?.op === 'refresh') return { rows: [] };
  if (method === 'folders.status' && params?.op === 'invalidate') return { invalidated: true };
  throw new Error(`unexpected native transport method: ${method}`);
});
vi.mock('../../transport', () => ({
  getDaemonHealth: () => mockGetDaemonHealth(),
  send: (...args) => mockTransportSend(...args),
}));
const mockMailboxIsUnchanged = vi.fn();
const mockMarkVerified = vi.fn();
const mockSyncNow = vi.fn().mockResolvedValue({ started: true, ticket: 1 });
const mockWaitForSync = vi.fn();
vi.mock('../../syncProbe', () => ({
  mailboxIsUnchanged: (...a) => mockMailboxIsUnchanged(...a),
  markVerified: (...a) => mockMarkVerified(...a),
  invalidate: vi.fn(),
}));
const mockWatchAccount = vi.fn();
vi.mock('../../syncService', () => ({
  syncNow: (...a) => mockSyncNow(...a),
  waitForSync: (...a) => mockWaitForSync(...a),
  // The daemon-alive branch builds its sync account through this; the tail
  // hands the same account to the IDLE watcher. The thirteen-field shape itself
  // is pinned in syncService.test.js, not here.
  toSyncAccount: (account, id = account?.id) => ({ id, email: account?.email, imapConfig: {} }),
  watchAccount: (...a) => mockWatchAccount(...a),
  unwatchAccount: vi.fn(),
}));

const { useMailStore } = await import('../../../stores/mailStore');
const { _buildRestoreDescriptor } = await import('../../../stores/slices/unifiedHelpers');
await import('../bindStoreActions');
// Real module — an in-memory, module-level cache (see headerMemo.js). Not
// mocked, but explicitly cleared per test below so a header set memoized by
// one test's activation can't be recalled (and reconciled against an io that
// this file doesn't mock) by the next.
const { forget: forgetMemo, remember: rememberMemo, peek: peekMemo } = await import('../../headerMemo');

const ACCOUNT = { id: 'acct-1', email: 'me@mock.test', password: 'pw' };
const mkHeader = (uid) => ({ uid, subject: `Msg ${uid}`, date: '2026-08-01T00:00:00Z', flags: [] });

function primeCold() {
  useMailStore.setState({
    accounts: [ACCOUNT],
    activeAccountId: null, // not yet active — forces the non-background-refresh clear path
    activeMailbox: 'INBOX',
    emails: [],
    localEmails: [],
    sentEmails: [],
    sortedEmails: [],
    savedEmailIds: new Set(),
    archivedEmailIds: new Set(),
    serverUids: serverUids(new Set(), { complete: true }), // stale carry-over from a prior fully-synced mailbox
    deleteTombstones: new Set(),
    totalEmails: 0,
    mailboxes: [],
    unifiedInbox: false,
    loadSentHeaders: vi.fn(),
  });
}

// For _backgroundRefresh: true calls specifically: that option makes
// activateAccount skip its own "clear stale data on switch" setState (the
// one that already, independently of this fix, resets server uid completeness to
// false — see messageListSlice.js's original Task 1 sites). Priming as
// already-active and refreshing in the background means the ONLY thing that
// can move server uid completeness is the code this fix adds, so these tests prove
// something a plain activateAccount() call can't distinguish from "nothing
// touched it, the old clear already left it false".
function primeActiveForBackgroundRefresh() {
  useMailStore.setState({
    accounts: [ACCOUNT],
    activeAccountId: ACCOUNT.id,
    activeMailbox: 'INBOX',
    emails: [mkHeader(1)],
    localEmails: [],
    sentEmails: [],
    sortedEmails: [],
    savedEmailIds: new Set(),
    archivedEmailIds: new Set(),
    serverUids: serverUids(new Set([1]), { complete: true }), // stale carry-over — must not survive an incomplete refresh
    deleteTombstones: new Set(),
    totalEmails: 1,
    mailboxes: [],
    unifiedInbox: false,
    loadSentHeaders: vi.fn(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetCachedMailboxEntry.mockResolvedValue(null);
  mockGetEmailHeadersMeta.mockResolvedValue(null);
  mockGetEmailHeadersPartial.mockResolvedValue({ emails: [], totalEmails: 0 });
  mockGetArchivedEmailIds.mockResolvedValue(new Set());
  mockGetSavedEmailIds.mockResolvedValue(new Set());
  mockFetchMailboxes.mockResolvedValue([]);
  mockLoadMailboxes.mockResolvedValue(serverListing([]));
  mockGetRestoreDescriptor.mockReturnValue(null);
  mockGetDaemonHealth.mockReturnValue({ alive: false });
  mockSearchAllUids.mockResolvedValue([]);
  mockResolveServerAccount.mockImplementation(resolveNow);
  mockMarkVerified.mockResolvedValue({ marked: true });
  forgetMemo(ACCOUNT.id);
});

// The IMAP delta path's "nothing changed" verdicts. A cached sync exists
// (meta + one cached header, so hasCachedSync holds) and the server reports
// the same UIDNEXT/HIGHESTMODSEQ the cache was written under. Before this
// fix those branches returned with no proof at all, so a mailbox whose
// activation started from a cleared store — or whose daemon wait failed and
// fell back here — stayed "server unknown" for the rest of the visit. The
// e2e that caught it: connected-storage-matrix row 2 against a daemon whose
// sync.now carried no ticket, so every activation took this fallback.
function primeCachedSyncUnproven() {
  primeActiveForBackgroundRefresh();
  useMailStore.setState({ serverUids: serverUids(new Set(), { complete: false }) });
  mockGetEmailHeadersMeta.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: 5, totalEmails: 1, totalCached: 1 });
  mockGetEmailHeadersPartial.mockResolvedValue({ emails: [mkHeader(1)], totalEmails: 1, totalCached: 1, uidValidity: 1 });
  // The disk paint and the server half run concurrently off one uidMap, and
  // the server half only takes the delta path once the paint has merged a
  // row into it (hasCachedSync). Only the server half awaits
  // resolveServerAccount, so a slower resolve is the disk read winning —
  // which is what happens on a real machine, where the read is local.
  mockResolveServerAccount.mockImplementation((id, account) =>
    new Promise((r) => setTimeout(() => r({ ok: true, account }), 10)));
}

// Every test below asserts the delta path was the one taken — a cold page
// fetch would leave completeness alone for the wrong reason.
const expectDeltaPath = () => {
  expect(mockCheckMailboxStatus).toHaveBeenCalledTimes(1);
  expect(mockFetchEmails).not.toHaveBeenCalled();
};

describe('activateAccount IMAP delta path: an unchanged verdict re-proves an unproven uid set', () => {
  it('CONDSTORE "nothing changed" proves the set with one UID SEARCH', async () => {
    primeCachedSyncUnproven();
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: 5, exists: 1 });
    mockSearchAllUids.mockResolvedValue([1]);

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expectDeltaPath();
    const state = useMailStore.getState();
    expect(mockSearchAllUids).toHaveBeenCalledTimes(1);
    expect(state.serverUids.complete).toBe(true);
    expect([...state.serverUids.uids]).toEqual([1]);
  });

  it('the no-CONDSTORE delta-noop proves it the same way', async () => {
    primeCachedSyncUnproven();
    mockGetEmailHeadersMeta.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: null, totalEmails: 1, totalCached: 1 });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: null, exists: 1 });
    mockSearchAllUids.mockResolvedValue([1]);

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expectDeltaPath();
    expect(mockSearchAllUids).toHaveBeenCalledTimes(1);
    expect(useMailStore.getState().serverUids.complete).toBe(true);
  });

  it('an already-proven set pays for no search', async () => {
    primeCachedSyncUnproven();
    useMailStore.setState({ serverUids: serverUids(new Set([1]), { complete: true }) });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: 5, exists: 1 });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expectDeltaPath();
    expect(mockSearchAllUids).not.toHaveBeenCalled();
    expect(useMailStore.getState().serverUids.complete).toBe(true);
  });

  it('an empty listing against a non-empty mailbox is not proof', async () => {
    primeCachedSyncUnproven();
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: 5, exists: 1 });
    mockSearchAllUids.mockResolvedValue([]);

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expectDeltaPath();
    expect(mockSearchAllUids).toHaveBeenCalledTimes(1);
    expect(useMailStore.getState().serverUids.complete).toBe(false);
  });

  // The production shape of the e2e failure: the daemon is alive, the probe
  // says unchanged, completeness is unproven so the sync runs — and the wait
  // fails (timeout, restart, protocol mismatch). The fallback must still end
  // in proof, not in "server unknown" until the next successful sync.
  it('daemon alive but the sync wait fails: the IMAP fallback still proves the set', async () => {
    primeCachedSyncUnproven();
    mockGetDaemonHealth.mockReturnValue({ alive: true });
    mockMailboxIsUnchanged.mockResolvedValue({ unchanged: true, reason: 'modseq-match' });
    mockSyncNow.mockResolvedValue({ started: true, ticket: 7 });
    mockWaitForSync.mockRejectedValue(new Error('Sync timed out'));
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: 5, exists: 1 });
    mockSearchAllUids.mockResolvedValue([1]);

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expect(mockWaitForSync).toHaveBeenCalled();
    expectDeltaPath();
    expect(mockSearchAllUids).toHaveBeenCalledTimes(1);
    expect(useMailStore.getState().serverUids.complete).toBe(true);
  });
});

describe('the cached rows wait for nothing but themselves', () => {
  it('paints them while the vault listing is still out, then marks the saved ones', async () => {
    primeCold();
    mockGetEmailHeadersMeta.mockResolvedValue({ uidValidity: 1, uidNext: 4, totalEmails: 3, totalCached: 3 });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [3, 2, 1].map(mkHeader), totalEmails: 3, totalCached: 3, uidValidity: 1 });
    let vaultAnswers;
    mockGetArchivedEmailIds.mockImplementation(() => new Promise((r) => { vaultAnswers = () => r(new Set([2])); }));
    mockGetSavedEmailIds.mockResolvedValue(new Set([2]));
    mockResolveServerAccount.mockImplementation(() => new Promise(() => {}));

    useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([3, 2, 1]);
    expect(useMailStore.getState().loading).toBe(false);

    vaultAnswers();
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
    const state = useMailStore.getState();
    expect([...state.savedEmailIds]).toHaveLength(1);
    expect([...state.archivedEmailIds]).toHaveLength(1);
    expect(state.emails.filter(e => e.isLocal && e.isArchived).map(e => e.uid)).toEqual([2]);
  });
});

describe('mail saved while the vault listing is still out', () => {
  it('keeps its mark when the older listing lands', async () => {
    primeCold();
    mockGetEmailHeadersMeta.mockResolvedValue({ uidValidity: 1, uidNext: 4, totalEmails: 3, totalCached: 3 });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [3, 2, 1].map(mkHeader), totalEmails: 3, totalCached: 3, uidValidity: 1 });
    let olderAnswers;
    mockGetArchivedEmailIds.mockImplementationOnce(() => new Promise((r) => { olderAnswers = () => r(new Set([2])); }))
      .mockResolvedValue(new Set([2, 3]));
    mockGetSavedEmailIds.mockResolvedValueOnce(new Set([2])).mockResolvedValue(new Set([2, 3]));
    mockResolveServerAccount.mockImplementation(() => new Promise(() => {}));

    useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
    // An archive of uid 3 ends now: it marks the row and the ids.
    const key = `${ACCOUNT.id}:INBOX:3`;
    useMailStore.setState(s => ({
      savedEmailIds: new Set([...s.savedEmailIds, key]), archivedEmailIds: new Set([...s.archivedEmailIds, key]),
    }));

    olderAnswers();
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 0));
    const state = useMailStore.getState();
    expect(state.savedEmailIds.has(key)).toBe(true);
    expect(state.emails.filter(e => e.isLocal && e.isArchived).map(e => e.uid)).toEqual([3, 2]);
  });
});

describe('activateAccount IMAP-fallback cold path (daemon not alive, first visit)', () => {
  it('proves completeness true when the page-1 fetch already covers serverTotal', async () => {
    primeCold();
    mockFetchEmails.mockResolvedValue({ total: 3, emails: [mkHeader(1), mkHeader(2), mkHeader(3)] });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 4, highestModseq: null });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    const state = useMailStore.getState();
    expect(state.serverUids.complete).toBe(true);
    expect(state.serverUids.uids.size).toBe(3);
  });

  it('proves completeness false when the page-1 fetch does not cover serverTotal', async () => {
    primeCold();
    mockFetchEmails.mockResolvedValue({ total: 500, emails: [mkHeader(1), mkHeader(2)] });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 501, highestModseq: null });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    const state = useMailStore.getState();
    expect(state.serverUids.complete).toBe(false);
  });

  // See primeActiveForBackgroundRefresh's comment: isolates this fix's own
  // logic from the pre-existing clear-on-switch, which would otherwise mask
  // a broken (no-op) version of this fix behind its own correct default.
  it('background refresh: flips a stale true to false on an incomplete page, with no other reset in play', async () => {
    primeActiveForBackgroundRefresh();
    mockGetEmailHeadersMeta.mockResolvedValue(null); // no cached sync -> IMAP-fallback branch
    mockFetchEmails.mockResolvedValue({ total: 500, emails: [mkHeader(1), mkHeader(2)] });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 501, highestModseq: null });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expect(useMailStore.getState().serverUids.complete).toBe(false);
  });

  // loadLocalEmails() and loadServerEmails() run concurrently off the same
  // uidMap (Promise.all in activateAccount). The disk-cache paint here
  // contributes a row (uid 99) the live page-1 fetch never saw or confirmed.
  // Naively checking "did the fetch reach serverTotal" would say yes (1 >=
  // 1) and wrongly certify a uidMap that actually holds 2 unreconciled rows
  // — exactly the false-amber risk the coordinator flagged. The guard
  // (sorted.length === serverEmails.length) must catch this.
  it('does not claim complete when a concurrent local-cache paint left an extra row in uidMap', async () => {
    primeActiveForBackgroundRefresh();
    mockGetEmailHeadersMeta.mockResolvedValue(null); // no cached sync -> IMAP-fallback branch
    mockGetEmailHeadersPartial.mockResolvedValue({
      emails: [mkHeader(99)], // stale disk-only row, unrelated to the live fetch below
      totalEmails: 1,
    });
    mockFetchEmails.mockResolvedValue({ total: 1, emails: [mkHeader(1)] }); // live fetch: 1 == serverTotal
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: null });
    // This case is the EARLY-merge ordering: the disk paint lands before the
    // server half checks. Hold the server half back so that is what happens,
    // rather than depending on how many microtasks each mock takes (the late
    // ordering has its own case below).
    mockResolveServerAccount.mockImplementation((id, account) =>
      new Promise((r) => setTimeout(() => r({ ok: true, account }), 10)));

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    const state = useMailStore.getState();
    expect(state.emails.map(e => e.uid).sort()).toEqual([1, 99]); // sanity: both rows really did land in uidMap
    expect(state.serverUids.complete).toBe(false);
  });

  // The other ordering: the disk read is slow, so the server half proves the
  // set first and the paint lands after it. The guard above cannot see rows
  // that arrive after it ran; the paint itself must not add one the proof
  // does not vouch for.
  it('a disk paint landing after the proof adds no row outside the proven set', async () => {
    primeCold();
    mockGetEmailHeadersPartial.mockImplementation(() => new Promise((r) => setTimeout(() => r({
      emails: [mkHeader(99), mkHeader(1)], // 99: stale disk-only row; 1: also on the server
      totalEmails: 2,
    }), 30)));
    mockFetchEmails.mockResolvedValue({ total: 1, emails: [mkHeader(1)] });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: null });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    const state = useMailStore.getState();
    expect(mockGetEmailHeadersPartial).toHaveBeenCalled(); // the paint really ran, late
    expect(state.serverUids.complete).toBe(true);
    expect(state.emails.map(e => e.uid)).toEqual([1]);
  });
});

describe('activateAccount daemon-sync cold path (daemon alive, first visit)', () => {
  beforeEach(() => {
    mockGetDaemonHealth.mockReturnValue({ alive: true });
    mockMailboxIsUnchanged.mockResolvedValue({ unchanged: false, reason: 'never-synced' });
    mockSyncNow.mockResolvedValue({ started: true, ticket: 1 });
  });

  it('proves completeness true when the post-sync disk read (capped at 500) already covers totalEmails', async () => {
    primeActiveForBackgroundRefresh();
    mockWaitForSync.mockResolvedValue({ success: true, new_emails: 3, total_emails: 3 });
    mockGetEmailHeadersPartial.mockResolvedValue({
      emails: [mkHeader(1), mkHeader(2), mkHeader(3)],
      totalEmails: 3,
    });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    const state = useMailStore.getState();
    expect(state.serverUids.complete).toBe(true);
    expect([...state.serverUids.uids].sort()).toEqual([1, 2, 3]);
  });

  it('proves completeness false when the post-sync disk read is short of totalEmails (mailbox past the 500 cap)', async () => {
    primeActiveForBackgroundRefresh();
    mockWaitForSync.mockResolvedValue({ success: true, new_emails: 1, total_emails: 5000 });
    mockGetEmailHeadersPartial.mockResolvedValue({
      emails: [mkHeader(1)], // far short of 5000
      totalEmails: 5000,
    });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expect(useMailStore.getState().serverUids.complete).toBe(false);
  });

  // The disk cache carries a serverUids list from some earlier full search,
  // but nothing on disk records whether that list was complete — so it can
  // never itself be proof of what the server holds. Both directions matter:
  // when this read proves the mailbox, the fresh uids win outright; when it
  // does not, the wider cached list is still the better thing to render from
  // but must not carry a completeness claim.
  it('lets the proven fresh read win over the disk cache\'s stale serverUids field', async () => {
    primeActiveForBackgroundRefresh();
    mockWaitForSync.mockResolvedValue({ success: true, new_emails: 0, total_emails: 1 });
    mockGetEmailHeadersPartial.mockResolvedValue({
      emails: [mkHeader(1)],
      totalEmails: 1, // read covers the mailbox — this IS the enumeration
      serverUids: [7, 8, 9], // stale: uids the server no longer holds
    });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    const state = useMailStore.getState();
    expect([...state.serverUids.uids].sort()).toEqual([1]);
    expect(state.serverUids.complete).toBe(true);
  });

  it('keeps the wider cached uid list when the read proves nothing, but never claims it', async () => {
    primeActiveForBackgroundRefresh(); // primed complete: true — must not survive
    mockWaitForSync.mockResolvedValue({ success: true, new_emails: 0, total_emails: 5000 });
    mockGetEmailHeadersPartial.mockResolvedValue({
      emails: [mkHeader(1)], // far short of 5000
      totalEmails: 5000,
      serverUids: [7, 8, 9],
    });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    const state = useMailStore.getState();
    expect([...state.serverUids.uids].sort()).toEqual([7, 8, 9]);
    expect(state.serverUids.complete).toBe(false);
  });
});

// mailboxIsUnchanged's "unchanged" verdict answers "has the server moved
// since the cache was written" — a different question from "do we have a
// complete enumeration". A descriptor-restore paint legitimately empties
// the server uid set (and marks it incomplete) on every switch back to a
// mailbox — see activateAccount.js's own NO_SERVER_UIDS sites — and
// short-circuiting on probe.unchanged regardless of that flag is what let
// the reset survive forever: an unchanged verdict never itself re-proves
// anything, and the probe's own 10s TTL shortcut re-extends on every hit
// (markVerified runs unconditionally), so a live check might never run again
// to give the flag a chance to recover. The fix: gate the shortcut on
// server uid completeness already being true; fall through to a real sync otherwise.
describe('activateAccount probe.unchanged branch (daemon alive)', () => {
  beforeEach(() => {
    mockGetDaemonHealth.mockReturnValue({ alive: true });
    mockSyncNow.mockResolvedValue({ started: true, ticket: 1 });
  });

  it('a proven true survives a subsequent activation without paying for a sync', async () => {
    primeActiveForBackgroundRefresh(); // server uid completeness primed true
    mockMailboxIsUnchanged.mockResolvedValue({ unchanged: true, reason: 'uidnext-exists-match' });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    const state = useMailStore.getState();
    expect(state.serverUids.complete).toBe(true);
    expect([...state.serverUids.uids]).toEqual([1]); // untouched — the shortcut was taken, nothing re-derived
    // The latency guarantee: once proven, an unchanged mailbox costs one
    // probe, never a sync.now/wait.for round trip.
    expect(mockSyncNow).not.toHaveBeenCalled();
    expect(mockMarkVerified).not.toHaveBeenCalled();
  });

  it('awaits only the proof from its exact unchanged native probe', async () => {
    primeActiveForBackgroundRefresh();
    mockMailboxIsUnchanged.mockResolvedValue({
      unchanged: true, reason: 'modseq-match', verificationRef: 'proof-42',
    });
    let markEntered;
    let releaseMark;
    const entered = new Promise(resolve => { markEntered = resolve; });
    const held = new Promise(resolve => { releaseMark = resolve; });
    mockMarkVerified.mockImplementation(() => { markEntered(); return held; });

    const activation = useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });
    let completed = false;
    void activation.then(() => { completed = true; }, () => { completed = true; });
    await entered;
    expect(completed).toBe(false);
    expect(mockSyncNow).not.toHaveBeenCalled();
    expect(mockMarkVerified).toHaveBeenCalledExactlyOnceWith(ACCOUNT.id, 'INBOX', {
      verificationRef: 'proof-42',
    });
    releaseMark({ marked: true });
    await activation;
  });

  it('an unproven false falls through to a real sync instead of short-circuiting', async () => {
    primeActiveForBackgroundRefresh();
    useMailStore.setState({ serverUids: serverUids(new Set(), { complete: false }) }); // e.g. just reset by a descriptor-restore paint
    mockMailboxIsUnchanged.mockResolvedValue({ unchanged: true, reason: 'modseq-match' });
    mockWaitForSync.mockResolvedValue({ success: true, new_emails: 0, total_emails: 1 });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [mkHeader(1)], totalEmails: 1 });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    // Fell through despite probe.unchanged: true — this is the assertion
    // that actually distinguishes this fix from a no-op.
    expect(mockSyncNow).toHaveBeenCalled();
    expect(mockWaitForSync).toHaveBeenCalled();
    expect(mockMarkVerified).toHaveBeenCalledExactlyOnceWith(ACCOUNT.id, 'INBOX', { ticket: 1 });
    // And the fall-through did its job: the sync's own completeness proof
    // (already covered by the daemon-sync describe block above) re-establishes true.
    expect(useMailStore.getState().serverUids.complete).toBe(true);
  });

  it('probed-recently does not exempt an unproven false from falling through', async () => {
    primeActiveForBackgroundRefresh();
    useMailStore.setState({ serverUids: serverUids(new Set(), { complete: false }) });
    // The TTL shortcut reason specifically — proves the fix does not special-
    // case it back into a preserve-only branch, which is what let the TTL
    // re-extend itself indefinitely in the original bug.
    mockMailboxIsUnchanged.mockResolvedValue({ unchanged: true, reason: 'probed-recently' });
    mockWaitForSync.mockResolvedValue({ success: true, new_emails: 0, total_emails: 1 });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [mkHeader(1)], totalEmails: 1 });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expect(mockSyncNow).toHaveBeenCalled();
    expect(useMailStore.getState().serverUids.complete).toBe(true);
  });

  it('never marks a failed native sync ticket', async () => {
    primeActiveForBackgroundRefresh();
    mockMailboxIsUnchanged.mockResolvedValue({ unchanged: false, reason: 'modseq-advanced' });
    mockWaitForSync.mockResolvedValue({ success: false, error: 'failed' });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expect(mockSyncNow).toHaveBeenCalled();
    expect(mockWaitForSync).toHaveBeenCalledWith(1, 30000);
    expect(mockMarkVerified).not.toHaveBeenCalled();
  });
});

// A descriptor is a snapshot of what the store held on switch-away. It used
// to snapshot everything EXCEPT the server uid set, so every restore paint
// reset completeness to false — and since the probe's "unchanged" verdict
// can never itself re-prove an enumeration, that reset survived every
// subsequent switch back. Carrying the bound value through the descriptor is
// what closes that cycle; carrying it honestly (a descriptor written before
// this change, or from an unproven state, restores to incomplete) is what
// keeps it from becoming a new way to invent a completeness claim.
describe('restore descriptor carries server uid completeness', () => {
  const mkDescriptor = (extra) => ({
    accountId: ACCOUNT.id,
    mailbox: 'INBOX',
    viewMode: 'all',
    totalEmails: 1,
    topVisibleIndex: 0,
    selectedUid: null,
    mailboxes: [{ name: 'INBOX', path: 'INBOX' }],
    mailboxesFetchedAt: Date.now(),
    firstWindow: [mkHeader(1)],
    firstWindowSavedUids: [],
    firstWindowArchivedUids: [],
    timestamp: Date.now(),
    ...extra,
  });

  beforeEach(() => {
    // Park the background refresh the restore paint fires — this test is
    // about the synchronous paint, not what re-proves it afterwards.
    mockGetDaemonHealth.mockReturnValue({ alive: false });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: null });
    mockFetchEmails.mockResolvedValue({ total: 1, emails: [mkHeader(1)] });
  });

  it('restores a proven-complete snapshot as complete', async () => {
    primeCold();
    mockGetRestoreDescriptor.mockReturnValue(mkDescriptor({
      serverUids: serverUids(new Set([1]), { complete: true }),
    }));

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    const state = useMailStore.getState();
    expect([...state.serverUids.uids]).toEqual([1]);
    expect(state.serverUids.complete).toBe(true);
  });

  it('restores an unproven snapshot as incomplete', async () => {
    primeCold();
    mockGetRestoreDescriptor.mockReturnValue(mkDescriptor({
      serverUids: serverUids(new Set([1]), { complete: false }),
    }));

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    expect(useMailStore.getState().serverUids.complete).toBe(false);
  });

  it('treats a descriptor written before this change as incomplete, never as proof', async () => {
    primeCold();
    mockGetRestoreDescriptor.mockReturnValue(mkDescriptor()); // no serverUids field at all

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    const state = useMailStore.getState();
    expect(state.serverUids.complete).toBe(false);
  });
});

// Three ways a completeness proof used to be thrown away. Each left the
// mailbox on the honest-but-useless "server unknown" icon with no path back:
// probe.unchanged never re-proves an enumeration, so a downgrade or a dropped
// search result survives every subsequent activation. e2e caught all three
// (connected-storage-matrix rows 1/4/5); these pin them where they are cheap.
describe('activateAccount never discards a proven enumeration', () => {
  it('does not let the disk-cache first paint downgrade a proven set', async () => {
    // The local half paints from getEmailHeadersPartial, whose entry can carry
    // a serverUids list. That list records no completeness of its own, so it
    // can neither claim one nor destroy one.
    primeActiveForBackgroundRefresh(); // proven complete, uids {1}
    mockGetEmailHeadersMeta.mockResolvedValue({ uidValidity: 1, uidNext: 2, totalEmails: 1, totalCached: 1 });
    mockGetEmailHeadersPartial.mockResolvedValue({
      emails: [mkHeader(1)],
      totalEmails: 1,
      uidValidity: 1,
      serverUids: [1, 2, 3], // wider, older, and not proof of anything
    });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 2, highestModseq: null });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    const state = useMailStore.getState();
    expect(state.serverUids.complete).toBe(true);
    expect([...state.serverUids.uids]).toEqual([1]);
  });

  // The third discard — a completed UID SEARCH dropped by `if (signal.aborted)
  // return` when a newer activation superseded the flow — is deliberately NOT
  // pinned here. Reaching that branch needs uidMap already non-empty when the
  // server half evaluates hasCachedSync, and the two halves run under one
  // Promise.all with no ordering between them: any unit test of it would pass
  // or fail on scheduling. connected-storage-matrix row 1 covers it against a
  // real IMAP server, which is where the defect was found.

  it('falls through to IMAP when the post-sync cache re-read comes back empty', async () => {
    // The daemon reports success a moment before its sidecar write lands, so
    // the re-read is empty and that branch learns nothing. Returning there left
    // the mailbox with no uid set at all; the IMAP path is what would have run
    // had the daemon been dead, and it can still prove the mailbox.
    primeCold();
    mockGetDaemonHealth.mockReturnValue({ alive: true });
    mockMailboxIsUnchanged.mockResolvedValue({ unchanged: false, reason: 'never-synced' });
    mockWaitForSync.mockResolvedValue({ success: true, new_emails: 0, total_emails: 3 });
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [], totalEmails: 0 }); // daemon has not written yet
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 4, highestModseq: null });
    mockFetchEmails.mockResolvedValue({ total: 3, emails: [mkHeader(1), mkHeader(2), mkHeader(3)] });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    // The fall-through itself, then what it bought: a proven enumeration.
    expect(mockCheckMailboxStatus).toHaveBeenCalled();
    const state = useMailStore.getState();
    expect(state.serverUids.complete).toBe(true);
    expect([...state.serverUids.uids].sort()).toEqual([1, 2, 3]);
  });
});

// Refresh (refreshAccounts.js) sets a one-shot flag so the folder list is
// fetched live even though loadMailboxes's own 10-minute cache is still
// fresh — otherwise a folder created in webmail stayed invisible until the
// TTL ran out, even after pressing Refresh. See mailboxRefetch.js.
describe('activateAccount: a forced refetch bypasses a fresh mailbox cache', () => {
  function primeFreshMailboxCache() {
    mockGetCachedMailboxEntry.mockResolvedValue({
      fetchedAt: Date.now(),
      mailboxes: [{ path: 'INBOX' }, { path: 'Archive' }], // >1 entry: isMailboxTreeComplete holds
    });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 1, highestModseq: null });
    mockFetchEmails.mockResolvedValue({ total: 0, emails: [] });
  }

  it('a fresh cache is left alone: the daemon is not asked at all', async () => {
    primeCold();
    primeFreshMailboxCache();
    const cachedAt = Date.now() - 1000;
    mockGetCachedMailboxEntry.mockResolvedValue({
      fetchedAt: cachedAt,
      mailboxes: [{ path: 'INBOX' }, { path: 'Archive' }],
    });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    // The app's own freshness check stands; no IPC for a list that is not due.
    expect(mockLoadMailboxes).not.toHaveBeenCalled();
    expect(useMailStore.getState().mailboxes).toEqual([{ path: 'INBOX' }, { path: 'Archive' }]);
    expect(useMailStore.getState().mailboxesFetchedAt).toBe(cachedAt);
    expect(mockSaveMailboxes).not.toHaveBeenCalled();
  });

  it('forces a live folder fetch even though the cache is fresh and complete', async () => {
    primeCold();
    primeFreshMailboxCache();
    mockLoadMailboxes.mockResolvedValue(serverListing([{ path: 'INBOX' }, { path: 'Archive' }]));
    forceMailboxRefetch(ACCOUNT.id);

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    expect(mockLoadMailboxes).toHaveBeenCalledWith(expect.objectContaining({ id: ACCOUNT.id }), { force: true });
  });
});

// Final fix wave, fix round 1 (F1): `restored` is forced to `null` on every
// background-refresh call (line ~430 above — `!isBackgroundRefresh ? _getRestore(...) : null`),
// so `restored?.archivedEmailIds` was never anything but `undefined` on this
// path — the single path most likely to hit a failed read, since a
// background refresh is exactly the query that follows a cache-hit restore
// paint. The fallback must instead read the store's OWN current
// `archivedEmailIds`, which by this point already holds this account's ids
// (set synchronously by the restore paint, or by the fresh-activation reset —
// never the outgoing account's). `stampVaultEntry`
// (messageMutations.js:774) gates the durable serverDeleted/serverAbsent
// stamp on exactly this Set, so wiping it here silently drops that stamp.
describe('activateAccount keeps the known archived ids when the read fails on activation (I-5 fix round 1, F1)', () => {
  it('RED on the old code: a null read on background refresh must not wipe archivedEmailIds to empty', async () => {
    primeActiveForBackgroundRefresh();
    useMailStore.setState({ archivedEmailIds: new Set([`${ACCOUNT.id}:INBOX:5`, `${ACCOUNT.id}:INBOX:6`]) });
    mockGetEmailHeadersMeta.mockResolvedValue(null); // no cached sync -> IMAP-fallback branch
    mockGetArchivedEmailIds.mockResolvedValueOnce(null); // the failed read
    mockFetchEmails.mockResolvedValue({ total: 500, emails: [mkHeader(1), mkHeader(2)] });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 501, highestModseq: null });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expect(useMailStore.getState().archivedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:5`, `${ACCOUNT.id}:INBOX:6`]));
  });

  it('control: a successful read still replaces the set', async () => {
    primeActiveForBackgroundRefresh();
    useMailStore.setState({ archivedEmailIds: new Set([`${ACCOUNT.id}:INBOX:5`, `${ACCOUNT.id}:INBOX:6`]) });
    mockGetEmailHeadersMeta.mockResolvedValue(null);
    mockGetArchivedEmailIds.mockResolvedValueOnce(new Set([9]));
    mockFetchEmails.mockResolvedValue({ total: 500, emails: [mkHeader(1), mkHeader(2)] });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 501, highestModseq: null });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });

    expect(useMailStore.getState().archivedEmailIds).toEqual(new Set([`${ACCOUNT.id}:INBOX:9`]));
  });
});

// The memo holds whole mailboxes (~3.4 KB a row in the webview), so it keeps
// only what the store does not: once the store adopts a recalled set, the entry
// goes. And on a switch back, the folder being left is memoized BEFORE the one
// being opened is recalled — a cap of 1 would evict the set the switch is about
// to read and fall back to a 500-row partial read.
describe('activateAccount header memo', () => {
  const META = { uidValidity: 1, uidNext: 3, highestModseq: 5, totalEmails: 2, totalCached: 2 };

  // Switching from Archive to INBOX. The server half sees nothing new.
  function primeOnArchive() {
    primeActiveForBackgroundRefresh();
    useMailStore.setState({ activeMailbox: 'Archive', emails: [mkHeader(9)], totalEmails: 1 });
    mockGetEmailHeadersMeta.mockResolvedValue(META);
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 3, highestModseq: 5, exists: 2 });
    mockFetchEmails.mockResolvedValue({ total: 2, emails: [mkHeader(2), mkHeader(1)] });
  }

  it('recalls the folder switched back to, then drops it once the store holds it', async () => {
    primeOnArchive();
    rememberMemo(ACCOUNT.id, 'INBOX', [mkHeader(2), mkHeader(1)], META);

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    expect(mockGetEmailHeadersPartial).not.toHaveBeenCalledWith(ACCOUNT.id, 'INBOX', 500);
    expect(peekMemo(ACCOUNT.id, 'INBOX')).toBeNull();
    // The folder just left is what a switch back will want.
    expect(peekMemo(ACCOUNT.id, 'Archive')?.map(e => e.uid)).toEqual([9]);
  });

  // Touring folders recalls nothing, so nothing is forgotten: without a trim
  // every folder left along the way would stay memoized.
  it('keeps only the folder just left once a load settles', async () => {
    primeOnArchive();
    rememberMemo(ACCOUNT.id, 'Sent', [mkHeader(4)], META);

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    expect(peekMemo(ACCOUNT.id, 'Sent')).toBeNull();
    expect(peekMemo(ACCOUNT.id, 'Archive')?.map(e => e.uid)).toEqual([9]);
  });

  // Refresh routes to activateAccount for the view already on screen. The memo
  // never holds that view, so without reusing the store's own rows the list
  // restarted from a 500-row read ("500 of N") and drained the rest again.
  function primeOnInbox() {
    primeActiveForBackgroundRefresh();
    mockGetEmailHeadersMeta.mockResolvedValue(META);
    mockGetEmailHeadersPartial.mockResolvedValue({
      emails: [mkHeader(2), mkHeader(1)], totalEmails: 2, totalCached: 2, uidValidity: 1,
    });
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 3, highestModseq: 5, exists: 2 });
    mockFetchEmails.mockResolvedValue({ total: 2, emails: [mkHeader(2), mkHeader(1)] });
    mockSearchAllUids.mockResolvedValue([1, 2]);
  }

  it('re-activating the view on screen keeps its rows and makes no 500-row read', async () => {
    primeOnInbox();
    // The first load reads the cache and stamps the set the store adopts.
    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });
    expect(mockGetEmailHeadersPartial).toHaveBeenCalledWith(ACCOUNT.id, 'INBOX', 500);
    mockGetEmailHeadersPartial.mockClear();

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    expect(mockGetEmailHeadersPartial).not.toHaveBeenCalledWith(ACCOUNT.id, 'INBOX', 500);
    expect(useMailStore.getState().emails.map(e => e.uid).sort()).toEqual([1, 2]);
  });

  // The network retry timer, a repaired connection and a settings save all open the folder on screen
  // again. Without a restore window (every change drops it) the list was emptied first.
  it('never empties the view on screen while it is read again', async () => {
    primeOnInbox();
    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });
    useMailStore.setState({ connectionError: 'old', connectionErrorType: 'timeout', error: 'old' });
    const lengths = [];
    const stop = useMailStore.subscribe((s, prev) => {
      if (s.emails !== prev.emails || s.sortedEmails !== prev.sortedEmails) lengths.push(Math.min(s.emails.length, s.sortedEmails.length));
    });
    const loading = vi.fn();
    const stopLoading = useMailStore.subscribe((s) => { if (s.loading) loading(); });

    const done = useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');
    await vi.waitFor(() => expect(useMailStore.getState().connectionError).toBeNull());
    await done;
    stop();
    stopLoading();

    expect(lengths.filter(n => n < 2)).toEqual([]);
    expect(loading).not.toHaveBeenCalled();
    expect(useMailStore.getState().error).toBeNull();
  });

  // A restore window is the list as drawn, vault rows and all. Painted into `emails`, a mail whose
  // server copy is proven gone was derived as a server row and lost its "only copy" mark.
  describe('a mail only the vault holds, in the restore window', () => {
    const GOLD = { ...mkHeader(5), _accountId: ACCOUNT.id, _mailbox: 'INBOX', isArchived: true, _origin: 'local', serverAbsent: true };

    // INBOX on screen with two server rows and the vault's one, and the window built from it.
    function windowWithGold() {
      primeOnInbox();
      mockGetArchivedEmailIds.mockResolvedValue(new Set([5]));
      mockGetSavedEmailIds.mockResolvedValue(new Set([5]));
      mockGetArchivedEmails.mockResolvedValue([{ ...GOLD }]);
      const keys = new Set([`${ACCOUNT.id}:INBOX:5`]);
      useMailStore.setState({ emails: [mkHeader(2), mkHeader(1)], localEmails: [{ ...GOLD }], savedEmailIds: keys, archivedEmailIds: keys });
      useMailStore.getState().updateSortedEmails();
      const window = _buildRestoreDescriptor(useMailStore.getState());
      expect(window.firstWindow.map(e => [e.uid, e.source]).sort()).toEqual([[1, 'server'], [2, 'server'], [5, 'local-only']]);
      mockGetRestoreDescriptor.mockImplementation((id, mailbox) => (mailbox === 'INBOX' ? window : null));
    }

    // Everything INBOX showed for that mail while `run` went on, and whether it was ever a server row.
    async function watch(run) {
      const seen = { sources: new Set(), inEmails: false, missing: false };
      const stop = useMailStore.subscribe((s) => {
        if (s.activeMailbox !== 'INBOX' || !s.sortedEmails.length) return;
        if (s.emails.some(e => e.uid === 5)) seen.inEmails = true;
      });
      const stopSorted = useMailStore.subscribe((s, prev) => {
        if (s.activeMailbox !== 'INBOX' || s.sortedEmails === prev.sortedEmails || !s.sortedEmails.length) return;
        const row = s.sortedEmails.find(e => e.uid === 5);
        if (row) seen.sources.add(row.source); else seen.missing = true;
      });
      await run();
      await new Promise(r => setTimeout(r, 50));
      stop(); stopSorted();
      const row = useMailStore.getState().sortedEmails.find(e => e.uid === 5);
      return { ...seen, sources: [...seen.sources], last: row?.source };
    }

    it('stays the only copy when the folder on screen is opened again', async () => {
      windowWithGold();
      const seen = await watch(() => useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX'));
      expect(seen).toMatchObject({ inEmails: false, missing: false, last: 'local-only' });
      expect(seen.sources.filter(source => source !== 'local-only')).toEqual([]);
    });

    it('is the only copy from the first paint when the folder is switched back to', async () => {
      windowWithGold();
      useMailStore.setState({ activeMailbox: 'Archive', emails: [mkHeader(9)], localEmails: [], archivedEmailIds: new Set(), savedEmailIds: new Set() });
      useMailStore.getState().updateSortedEmails();
      const seen = await watch(() => useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX'));
      expect(seen).toMatchObject({ inEmails: false, missing: false, sources: ['local-only'], last: 'local-only' });
    });
  });

  // The usual case: a refresh of the open list rewrote every row it holds and
  // moved the meta, so the stamp no longer matches and every row reads as moved.
  it('keeps the rows after a write restamped all of them', async () => {
    primeOnInbox();
    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX', { _backgroundRefresh: true });
    mockGetEmailHeadersPartial.mockClear();
    const moved = { ...META, highestModseq: 6 };
    mockGetEmailHeadersMeta.mockResolvedValue(moved);
    mockCheckMailboxStatus.mockResolvedValue({ uidValidity: 1, uidNext: 3, highestModseq: 6, exists: 2 });
    const db = await import('../../db');
    db.listCachedUids.mockResolvedValueOnce({ uids: [1, 2], changed: [1, 2] });
    db.getEmailHeadersByUids.mockResolvedValueOnce([mkHeader(2), mkHeader(1)]);

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    expect(mockGetEmailHeadersPartial).not.toHaveBeenCalledWith(ACCOUNT.id, 'INBOX', 500);
    expect(db.getEmailHeadersByUids).toHaveBeenCalledWith(ACCOUNT.id, 'INBOX', [1, 2]);
    expect(useMailStore.getState().emails.map(e => e.uid).sort()).toEqual([1, 2]);
  });

  it('paints the view on screen with its own rows, not the 50-row restore window', async () => {
    primeOnInbox();
    useMailStore.setState({ emails: [mkHeader(2), mkHeader(1)], totalEmails: 2 });
    mockGetRestoreDescriptor.mockReturnValue({
      accountId: ACCOUNT.id, mailbox: 'INBOX', viewMode: 'all', totalEmails: 1,
      topVisibleIndex: 0, selectedUid: null, mailboxes: [{ name: 'INBOX', path: 'INBOX' }],
      mailboxesFetchedAt: Date.now(), firstWindow: [mkHeader(7)],
      firstWindowSavedUids: [], firstWindowArchivedUids: [], timestamp: Date.now(),
    });

    await useMailStore.getState().activateAccount(ACCOUNT.id, 'INBOX');

    const state = useMailStore.getState();
    expect(state.emails.map(e => e.uid).sort()).toEqual([1, 2]);
    expect(state.totalEmails).toBe(2);
  });
});
