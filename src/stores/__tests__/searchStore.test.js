import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  mailState: null,
  settingsState: null,
  started: [],
  startMailSearch: vi.fn(),
  cancelMailSearch: vi.fn(),
  buildSearchTargets: vi.fn(),
  daemonCall: vi.fn(),
  unlisten: vi.fn(),
}));

vi.mock('../mailStore', () => ({ useMailStore: { getState: () => harness.mailState } }));
vi.mock('../settingsStore', () => ({
  useSettingsStore: { getState: () => harness.settingsState },
  effectiveSearchMailboxConcurrency: state => (state?.billingProfile?.premiumAccess
    ? Math.max(1, Math.min(5, Number(state.searchMailboxConcurrency) || 3))
    : 1),
}));
vi.mock('../../services/mailSearch.js', () => ({
  startMailSearch: (...args) => harness.startMailSearch(...args),
  cancelMailSearch: (...args) => harness.cancelMailSearch(...args),
}));
vi.mock('../../services/searchTargets.js', () => ({
  buildSearchTargets: (...args) => harness.buildSearchTargets(...args),
}));
vi.mock('../../services/authUtils', () => ({
  hasValidCredentials: () => false,
  ensureFreshToken: async account => account,
}));
vi.mock('../../services/db', () => ({ searchLocalEmails: async () => [] }));
vi.mock('../../services/daemonClient', () => ({
  daemonCall: (...args) => harness.daemonCall(...args),
  DaemonError: class DaemonError extends Error {},
}));
vi.mock('../../services/api', () => ({ searchEmails: async () => ({ emails: [], total: 0 }) }));

const { useSearchStore } = await import('../searchStore.js');
const { patchEverywhere, setIdentityStore } = await import('../messageRows.js');
const { useTagStore } = await import('../tagStore');
const { useFieldStore } = await import('../fieldStore');

// The flag core's repaint of search rows: a change through the registry, to the
// search container only (the mail store is a stub in this file).
setIdentityStore({ getState: () => harness.mailState });
const patchFlags = (targets, map) => patchEverywhere(
  targets.map(target => `${target.accountId}-${target.mailbox}-${target.uid}`),
  row => {
    const flags = map(row.flags);
    return String(flags) === String(row.flags) ? row : { ...row, flags };
  },
  { only: 'searchRows' },
);
const patchVerdict = (key, verdict) => patchEverywhere([key], row => ({ ...row, ...verdict }), { only: 'searchRows' });

const DEFAULT_FILTERS = {
  location: 'all', folder: 'current', sender: '', dateFrom: null, dateTo: null, hasAttachments: false, starred: false,
};
const account = { id: 'acct-1', email: 'a@example.test', password: 'secret' };
const mailbox = (path) => ({ path, name: path, delimiter: '.', children: [] });
const result = (uid, subject, extra = {}) => ({
  uid, subject, from: { address: 'sender@example.test' }, date: '2026-09-19T12:00:00Z', ...extra,
});
const progress = (run, sequence, extra = {}) => run.onProgress({
  searchId: run.request.searchId,
  sequence,
  lane: 'local',
  rows: [],
  completed: 0,
  total: 1,
  localMode: null,
  fallbackReason: null,
  coverage: null,
  failures: [],
  terminal: null,
  errorKey: null,
  ...extra,
});

async function startSearch(query, filterOverrides = {}) {
  useSearchStore.setState({
    searchQuery: query,
    searchFilters: { ...DEFAULT_FILTERS, ...filterOverrides },
  });
  await useSearchStore.getState().performSearch();
  return harness.started.at(-1);
}

function resetHarness() {
  useSearchStore.getState().clearSearch();
  harness.mailState = {
    activeAccountId: 'acct-1',
    activeMailbox: 'INBOX',
    unifiedInbox: false,
    unifiedFolder: 'INBOX',
    accounts: [account],
    mailboxes: [mailbox('INBOX')],
    emails: [],
    savedEmailIds: new Set(),
    backedUpKeys: new Set(),
    backedUpScopes: new Set(),
    backupConfigured: false,
    requestSettingsTab: vi.fn(),
  };
  harness.settingsState = {
    billingProfile: { hasSubscription: true, premiumAccess: true },
    searchMailboxConcurrency: 3,
    addSearchToHistory: vi.fn(),
  };
  harness.started = [];
  harness.startMailSearch.mockReset().mockImplementation(async (request, onProgress, onReconnect) => {
    const run = { request, onProgress, onReconnect, unlisten: vi.fn() };
    harness.started.push(run);
    return { unlisten: run.unlisten };
  });
  harness.cancelMailSearch.mockReset().mockResolvedValue(undefined);
  harness.daemonCall.mockReset().mockResolvedValue({ tags: [] });
  harness.buildSearchTargets.mockReset().mockImplementation(async () => [{
    accountId: 'acct-1', account, localMailboxes: null, knownMailboxes: ['INBOX'], serverMailboxes: ['INBOX'],
  }]);
  useSearchStore.setState({
    searchQuery: '',
    searchFilters: { ...DEFAULT_FILTERS },
    searchActive: false,
    searchResults: [],
    isSearching: false,
    searchProgress: null,
    searchIndexCoverage: null,
    searchFallback: null,
    searchError: null,
    activeSearchId: null,
    searchGeneration: 0,
    lastSequence: 0,
    searchSnapshot: null,
  });
}

describe('daemon-backed search lifecycle', () => {
  beforeEach(resetHarness);

  it('sends normalized query filters, explicit targets, and effective concurrency', async () => {
    harness.settingsState.searchMailboxConcurrency = 5;
    const targets = [{ accountId: 'acct-1', localMailboxes: null, serverMailboxes: ['INBOX'] }];
    harness.buildSearchTargets.mockResolvedValueOnce(targets);

    const run = await startSearch('  invoice  ', {
      location: 'local', folder: 'all', sender: 'alice@example.test',
      dateFrom: '2026-09-01', dateTo: '2026-09-03', hasAttachments: true,
    });

    expect(run.request).toMatchObject({
      searchId: expect.any(String),
      query: 'invoice',
      sender: 'alice@example.test',
      dateFrom: Date.parse('2026-09-01T00:00:00Z') / 1000,
      dateTo: Date.parse('2026-09-03T23:59:59Z') / 1000,
      hasAttachments: true,
      location: 'local',
      concurrency: 5,
      targets,
    });
    expect(harness.buildSearchTargets).toHaveBeenCalledWith(
      harness.mailState,
      harness.settingsState,
      expect.objectContaining({ folder: 'all', location: 'local' }),
    );
  });

  it('searches attachment-only filters and keeps a saved Premium limit after logout', async () => {
    harness.settingsState.searchMailboxConcurrency = 5;
    harness.settingsState.billingProfile = null;

    const run = await startSearch('', { hasAttachments: true });

    expect(run.request.concurrency).toBe(1);
    expect(run.request.hasAttachments).toBe(true);
    expect(harness.settingsState.searchMailboxConcurrency).toBe(5);
  });

  it('clear invalidates synchronously and late events cannot republish rows', async () => {
    const run = await startSearch('old');
    const oldId = useSearchStore.getState().activeSearchId;
    const generationBeforeClear = useSearchStore.getState().searchGeneration;

    useSearchStore.getState().clearSearch();
    progress(run, 1, { lane: 'server', rows: [result(1, 'stale')] });

    expect(harness.cancelMailSearch).toHaveBeenCalledWith(oldId);
    expect(useSearchStore.getState().searchGeneration).toBeGreaterThan(generationBeforeClear);
    expect(useSearchStore.getState().activeSearchId).toBeNull();
    expect(useSearchStore.getState().searchResults).toEqual([]);
    expect(useSearchStore.getState().searchActive).toBe(false);
  });

  it('ignores obsolete and non-increasing frames while merging local then server rows', async () => {
    const run = await startSearch('invoice');
    const id = run.request.searchId;

    progress(run, 1, { searchId: 'previous-run', rows: [result(10, 'obsolete')] });
    progress(run, 1, { lane: 'local', rows: [result(1, 'local')] });
    progress(run, 1, { lane: 'server', rows: [result(2, 'duplicate-sequence')] });
    progress(run, 0, { lane: 'server', rows: [result(3, 'out-of-order')] });
    progress(run, 2, { lane: 'server', rows: [result(4, 'server')] });

    expect(useSearchStore.getState().activeSearchId).toBe(id);
    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toEqual(['local', 'server']);
    expect(useSearchStore.getState().lastSequence).toBe(2);
  });

  it('stops at the terminal frame and writes history once for the active run', async () => {
    const run = await startSearch('invoice');

    progress(run, 1, { rows: [result(7, 'done')], completed: 1, total: 1, terminal: 'complete' });
    progress(run, 1, { rows: [result(8, 'duplicate terminal')], terminal: 'complete' });

    expect(useSearchStore.getState().isSearching).toBe(false);
    expect(useSearchStore.getState().searchProgress).toBeNull();
    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toEqual(['done']);
    expect(harness.settingsState.addSearchToHistory).toHaveBeenCalledTimes(1);
    expect(harness.settingsState.addSearchToHistory).toHaveBeenCalledWith('invoice');
  });

  it('keeps a paused draft out of recent searches even if results finish before the next edit', async () => {
    useSearchStore.getState().setSearchQuery('invo');
    await useSearchStore.getState().performSearch({ recordHistory: false });
    progress(harness.started.at(-1), 1, { rows: [result(7, 'invoice')], terminal: 'complete' });
    expect(useSearchStore.getState().searchResults[0].subject).toBe('invoice');
    expect(harness.settingsState.addSearchToHistory).not.toHaveBeenCalled();
    const submitted = await startSearch('invoice');
    progress(submitted, 1, { terminal: 'complete' });
    expect(harness.settingsState.addSearchToHistory).toHaveBeenCalledWith('invoice');
  });

  it('keeps a paused draft out of recent searches when the folder changes under it', async () => {
    useSearchStore.getState().setSearchQuery('invo');
    await useSearchStore.getState().performSearch({ recordHistory: false });
    await useSearchStore.getState().restartSearch();
    progress(harness.started.at(-1), 1, { rows: [result(7, 'invoice')], terminal: 'complete' });
    expect(harness.settingsState.addSearchToHistory).not.toHaveBeenCalled();
  });

  it('keeps the last rows on screen while typing goes on, until the next answer', async () => {
    const first = await startSearch('invo');
    progress(first, 1, { rows: [result(7, 'invoice')], terminal: 'complete' });
    useSearchStore.getState().setSearchQuery('invoic');
    await useSearchStore.getState().performSearch({ recordHistory: false });
    expect(harness.started.at(-1).request.live).toBe(true);
    expect(useSearchStore.getState().searchResults.map(row => row.uid)).toEqual([7]);
    progress(harness.started.at(-1), 1, { rows: [result(8, 'invoices')] });
    expect(useSearchStore.getState().searchResults.map(row => row.uid)).toEqual([8]);
    progress(harness.started.at(-1), 2, { rows: [result(9, 'invoiced')], terminal: 'complete' });
    expect(useSearchStore.getState().searchResults.map(row => row.uid).sort()).toEqual([8, 9]);
    expect((await startSearch('invoice')).request.live).toBeUndefined();
    expect(useSearchStore.getState().searchResults).toEqual([]);
  });

  it('writes the raw query to history with its operators intact', async () => {
    const run = await startSearch('from:x has:attachment');
    expect(run.request).toMatchObject({ query: '', sender: 'x', hasAttachments: true });

    progress(run, 1, { terminal: 'complete' });

    expect(harness.settingsState.addSearchToHistory).toHaveBeenCalledWith('from:x has:attachment');
  });

  it('releases the active event listener when the daemon run terminates', async () => {
    const run = await startSearch('invoice');

    progress(run, 1, { terminal: 'complete' });

    expect(run.unlisten).toHaveBeenCalledOnce();
  });

  it('names the close words a search fell back to, saves them as the view, and forgets them on the next', async () => {
    const run = await startSearch('tailesyn');
    const closeMatch = { query: 'taliesyn', sender: null, label: 'taliesyn' };
    progress(run, 1, { rows: [result(7, 'hit')] });
    progress(run, 2, { closeMatch });
    progress(run, 3, { terminal: 'complete' });
    expect(useSearchStore.getState().searchCloseMatch).toEqual(closeMatch);
    expect(useSearchStore.getState().searchQuery).toBe('tailesyn');
    expect(useSearchStore.getState().searchViewDefinition.query).toBe('taliesyn');
    await startSearch('other');
    expect(useSearchStore.getState().searchCloseMatch).toBeNull();
  });

  it('releases a listener when terminal progress races the start acknowledgement', async () => {
    let acknowledgeStart;
    harness.startMailSearch.mockImplementation((request, onProgress) => {
      const run = { request, onProgress, unlisten: vi.fn() };
      harness.started.push(run);
      return new Promise(resolve => { acknowledgeStart = () => resolve({ unlisten: run.unlisten }); });
    });
    useSearchStore.setState({ searchQuery: 'invoice' });

    const pendingStart = useSearchStore.getState().performSearch();
    await Promise.resolve();
    const run = harness.started[0];
    progress(run, 1, { terminal: 'complete' });
    acknowledgeStart();
    await pendingStart;

    expect(run.unlisten).toHaveBeenCalledOnce();
  });

  it('cancels again after start acknowledgement if Clear raced registration', async () => {
    let acknowledgeStart;
    harness.startMailSearch.mockImplementation((request, onProgress) => {
      const run = { request, onProgress, unlisten: vi.fn() };
      harness.started.push(run);
      return new Promise(resolve => { acknowledgeStart = () => resolve({ unlisten: run.unlisten }); });
    });
    useSearchStore.setState({ searchQuery: 'invoice' });

    const pendingStart = useSearchStore.getState().performSearch();
    await Promise.resolve();
    const run = harness.started[0];
    useSearchStore.getState().clearSearch();
    expect(harness.cancelMailSearch).toHaveBeenCalledTimes(1);
    acknowledgeStart();
    await pendingStart;

    expect(harness.cancelMailSearch).toHaveBeenCalledTimes(2);
    expect(harness.cancelMailSearch).toHaveBeenNthCalledWith(2, run.request.searchId);
    expect(run.unlisten).toHaveBeenCalledOnce();
  });

  it('preserves published rows and exposes the error key when every source fails', async () => {
    const run = await startSearch('invoice');
    progress(run, 1, { rows: [result(8, 'partial result')] });
    progress(run, 2, { terminal: 'error', errorKey: 'errors.searchFailed' });

    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toEqual(['partial result']);
    expect(useSearchStore.getState().searchError).toBe('errors.searchFailed');
    expect(useSearchStore.getState().isSearching).toBe(false);
  });

  it('surfaces the local scan fallback and retains it across server progress', async () => {
    const run = await startSearch('invoice');
    const coverage = { indexed: 20, total: 100, complete: false, matched: 4, shown: 4 };
    progress(run, 1, { localMode: 'scan', fallbackReason: 'building', coverage });
    progress(run, 2, { lane: 'server', rows: [result(9, 'server')] });

    expect(useSearchStore.getState().searchFallback).toBe('building');
    expect(useSearchStore.getState().searchIndexCoverage).toEqual(coverage);
    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toEqual(['server']);
  });

  it('replaces cumulative indexed snapshots per account while retaining other sources', async () => {
    const run = await startSearch('invoice');
    const row = (uid, subject, accountId, day, source = 'local') => result(uid, subject, {
      _accountId: accountId, _mailbox: 'INBOX', source, messageId: `<${uid}@${accountId}.test>`,
      date: `2026-09-${String(day).padStart(2, '0')}T12:00:00Z`,
    });
    progress(run, 1, { rows: [row(1, 'account one old', 'acct-1', 1)], lane: 'local', localMode: 'index', replaceIndexAccountId: 'acct-1' });
    progress(run, 2, { rows: [row(7, 'account two', 'acct-2', 2)], lane: 'local', localMode: 'index', replaceIndexAccountId: 'acct-2' });
    progress(run, 3, { rows: [row(2, 'fallback from account one', 'acct-1', 4)], lane: 'local', localMode: 'scan' });
    progress(run, 4, { rows: [row(3, 'account one newest', 'acct-1', 5)], lane: 'local', localMode: 'index', replaceIndexAccountId: 'acct-1' });
    progress(run, 5, { rows: [row(9, 'server', 'acct-1', 3, 'server-search')], lane: 'server' });

    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toEqual([
      'account one newest', 'fallback from account one', 'server', 'account two',
    ]);
  });

  it('rejects an indexed snapshot that names a different account than its rows', async () => {
    const run = await startSearch('invoice');
    const row = (uid, subject, accountId) => result(uid, subject, {
      _accountId: accountId, _mailbox: 'INBOX', source: 'local', messageId: `<${uid}@${accountId}.test>`,
    });
    const indexed = { lane: 'local', localMode: 'index' };
    progress(run, 1, { ...indexed, rows: [row(1, 'kept snapshot', 'acct-1')], replaceIndexAccountId: 'acct-1' });
    progress(run, 2, { ...indexed, rows: [row(2, 'wrong account', 'acct-2')], replaceIndexAccountId: 'acct-1' });

    expect(useSearchStore.getState().lastSequence).toBe(1);
    expect(useSearchStore.getState().searchResults.map(email => email.subject)).toEqual(['kept snapshot']);
  });

  it('surfaces an incomplete available index as building before the fallback scan arrives', async () => {
    const run = await startSearch('invoice');
    const coverage = { indexed: 20, total: 100, complete: false, matched: 4, shown: 4 };
    progress(run, 1, { localMode: 'index', fallbackReason: 'building', coverage });

    expect(useSearchStore.getState().searchFallback).toBe('building');
    expect(useSearchStore.getState().searchIndexCoverage).toEqual(coverage);
  });

  it('cancels a previous query and ignores its late frames', async () => {
    const oldRun = await startSearch('old query');
    const newRun = await startSearch('new query');

    progress(oldRun, 1, { rows: [result(11, 'stale')] });
    progress(newRun, 1, { rows: [result(12, 'current')] });

    expect(harness.cancelMailSearch).toHaveBeenCalledWith(oldRun.request.searchId);
    expect(newRun.request.searchId).not.toBe(oldRun.request.searchId);
    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toEqual(['current']);
  });

  it('restarts the acknowledged search after a daemon reconnect and ignores the lost run', async () => {
    const lostRun = await startSearch('invoice');
    progress(lostRun, 1, { rows: [result(20, 'before restart')] });

    await lostRun.onReconnect?.();

    expect(harness.started).toHaveLength(2);
    const restartedRun = harness.started[1];
    expect(harness.cancelMailSearch).toHaveBeenCalledWith(lostRun.request.searchId);
    expect(restartedRun.request.query).toBe('invoice');
    progress(lostRun, 2, { rows: [result(21, 'stale after restart')] });
    progress(restartedRun, 1, { rows: [result(22, 'current after restart')] });

    expect(useSearchStore.getState().activeSearchId).toBe(restartedRun.request.searchId);
    expect(useSearchStore.getState().searchResults.map(row => row.subject)).toEqual(['current after restart']);
  });

  it('keeps account-local message identity and dedupes copies by normalized Message-ID', async () => {
    const run = await startSearch('same message');
    progress(run, 1, { rows: [
      result(100, 'archive copy', { _accountId: 'acct-1', _mailbox: 'Archive', messageId: '<same@example.test>', source: 'local' }),
      result(7, 'inbox copy', { _accountId: 'acct-1', _mailbox: 'INBOX', messageId: 'same@example.test', source: 'local' }),
      result(7, 'other account copy', { _accountId: 'acct-2', _mailbox: 'INBOX', messageId: 'same@example.test', source: 'local' }),
    ] });

    expect(useSearchStore.getState().searchResults).toHaveLength(2);
    expect(useSearchStore.getState().searchResults.map(row => [row._accountId, row._mailbox])).toEqual([
      ['acct-1', 'INBOX'],
      ['acct-2', 'INBOX'],
    ]);
  });
  // A search row is in `searchResults` and in no list the flag paths map, so
  // marking a message read — by hand, or by opening it — left its search row
  // bold until the query was run again.
  it('repaints a result row when its message is marked read', async () => {
    const run = await startSearch('flag repaint');
    progress(run, 1, { rows: [
      result(7, 'the opened hit', { _accountId: 'acct-1', _mailbox: 'Archive', messageId: '<a@example.test>', source: 'local', flags: [] }),
      result(7, 'another folder, same uid', { _accountId: 'acct-1', _mailbox: 'INBOX', messageId: '<b@example.test>', source: 'local', flags: [] }),
    ] });

    patchFlags(
      [{ accountId: 'acct-1', mailbox: 'Archive', uid: 7 }],
      flags => [...(flags || []), '\\Seen'],
    );

    const rows = useSearchStore.getState().searchResults;
    expect(rows.find(r => r.subject === 'the opened hit').flags).toEqual(['\\Seen']);
    // The uid alone is not the key: the other folder's message is untouched.
    expect(rows.find(r => r.subject === 'another folder, same uid').flags).toEqual([]);
  });

  // The repaint used to touch `searchResults` alone. The next frame of a
  // running search rebuilds it from the rows the lanes delivered, which still
  // held the flags the hit was found with, so a message opened (and marked
  // read) while the search streamed turned bold again.
  it('a read mark survives the next frame of the running search', async () => {
    const run = await startSearch('flag survives');
    progress(run, 1, { lane: 'local', localMode: 'index', replaceIndexAccountId: 'acct-1', rows: [
      result(7, 'indexed hit', { _accountId: 'acct-1', _mailbox: 'Archive', messageId: '<a@example.test>', source: 'local', flags: [] }),
    ] });
    progress(run, 2, { lane: 'server', rows: [
      result(9, 'server hit', { _accountId: 'acct-1', _mailbox: 'INBOX', messageId: '<s@example.test>', source: 'server-search', flags: [] }),
    ] });

    const markRead = flags => [...(flags || []), '\\Seen'];
    patchFlags([{ accountId: 'acct-1', mailbox: 'Archive', uid: 7 }], markRead);
    patchFlags([{ accountId: 'acct-1', mailbox: 'INBOX', uid: 9 }], markRead);

    progress(run, 3, { lane: 'server', rows: [
      result(11, 'a later arrival', { _accountId: 'acct-1', _mailbox: 'INBOX', messageId: '<l@example.test>', source: 'server-search', flags: [] }),
    ] });

    const rows = useSearchStore.getState().searchResults;
    expect(rows.find(r => r.subject === 'indexed hit').flags).toEqual(['\\Seen']);
    expect(rows.find(r => r.subject === 'server hit').flags).toEqual(['\\Seen']);
    expect(rows.find(r => r.subject === 'a later arrival').flags).toEqual([]);
  });

  // Same for a verdict the reader learned after the search ran: it is patched
  // into the rows the lanes delivered, or the next frame paints it away.
  it('a verdict learned after the search survives the next frame', async () => {
    const run = await startSearch('verdict survives');
    progress(run, 1, { rows: [
      result(7, 'scanned hit', { _accountId: 'acct-1', _mailbox: 'INBOX', messageId: '<v@example.test>', source: 'local', flags: [] }),
    ] });

    patchVerdict('acct-1-INBOX-7', { _linkAlert: 'red' });
    progress(run, 2, { lane: 'server', rows: [
      result(8, 'another arrival', { _accountId: 'acct-1', _mailbox: 'INBOX', messageId: '<w@example.test>', source: 'server-search', flags: [] }),
    ] });

    const rows = useSearchStore.getState().searchResults;
    expect(rows.find(r => r.subject === 'scanned hit')._linkAlert).toBe('red');
  });

  // A row that names no folder is not a row this can key: the uid alone would
  // match a different message in every other folder.
  it('leaves an unstamped row alone rather than guessing', async () => {
    const run = await startSearch('unstamped');
    progress(run, 1, { rows: [result(7, 'no folder on it', { messageId: '<c@example.test>', flags: [] })] });

    patchFlags(
      [{ accountId: 'acct-1', mailbox: 'INBOX', uid: 7 }],
      flags => [...(flags || []), '\\Seen'],
    );

    expect(useSearchStore.getState().searchResults[0].flags).toEqual([]);
  });

  it('leaves the results identical when nothing matched', async () => {
    const run = await startSearch('no match');
    progress(run, 1, { rows: [result(7, 'hit', { _accountId: 'acct-1', _mailbox: 'INBOX', flags: [] })] });
    const before = useSearchStore.getState().searchResults;

    patchFlags([{ accountId: 'acct-9', mailbox: 'INBOX', uid: 7 }], () => ['\\Seen']);

    expect(useSearchStore.getState().searchResults).toBe(before);
  });

  it('sends typed operators over the panel filters without touching the panel', async () => {
    const run = await startSearch('from:bob to:ann@x.test is:unread has:attachment after:2026-09-01 before:2026-09-10 invoice -paid -"weekly digest"', {
      sender: 'alice@example.test', folder: 'current',
    });

    expect(run.request).toMatchObject({
      query: 'invoice',
      sender: 'bob',
      to: 'ann@x.test',
      unread: true,
      exclude: ['paid', 'weekly digest'],
      hasAttachments: true,
      dateFrom: Date.parse('2026-09-01T00:00:00Z') / 1000,
      dateTo: Date.parse('2026-09-09T23:59:59Z') / 1000,
    });
    expect(useSearchStore.getState().searchFilters).toEqual({
      ...DEFAULT_FILTERS, sender: 'alice@example.test', folder: 'current',
    });
  });

  it('sends no operator fields when the query has none', async () => {
    const run = await startSearch('invoice', { sender: 'alice@example.test' });
    expect(run.request).toMatchObject({ sender: 'alice@example.test', to: null, unread: null, exclude: [], subject: null, starred: null });
  });

  it('sends subject: and is:starred to the daemon', async () => {
    const run = await startSearch('subject:"March report" is:starred memo');
    expect(run.request).toMatchObject({ query: 'memo', subject: 'March report', starred: true });
  });

  it('sends the panel\'s Starred filter', async () => {
    const run = await startSearch('invoice', { starred: true });
    expect(run.request).toMatchObject({ query: 'invoice', starred: true });
  });

  it('starts a search on the panel\'s Starred filter alone', async () => {
    const run = await startSearch('', { starred: true });
    expect(useSearchStore.getState().searchActive).toBe(true);
    expect(run).toBeTruthy();
    expect(run.request).toMatchObject({ query: '', starred: true });
  });

  it('clears the Starred filter with the search', async () => {
    useSearchStore.setState({ searchFilters: { ...DEFAULT_FILTERS, starred: true } });
    useSearchStore.getState().clearSearch();
    expect(useSearchStore.getState().searchFilters).toEqual({ ...DEFAULT_FILTERS, folder: 'all' });
  });

  it.each([['is:unread'], ['is:starred'], ['subject:lunch'], ['to:ann@x.test'], ['-paid'], ['in:sent']])('%s alone starts a search', async (query) => {
    const run = await startSearch(query);
    expect(run).toBeTruthy();
    expect(run.request.query).toBe('');
  });

  it('in:sent scopes the targets to each account\'s Sent, not just the open one', async () => {
    await startSearch('in:sent invoice');
    expect(harness.buildSearchTargets).toHaveBeenCalledWith(
      harness.mailState,
      harness.settingsState,
      expect.objectContaining({ folder: 'Sent', everyAccount: true }),
    );
  });

  it('in: a named folder stays one account\'s folder', async () => {
    await startSearch('in:Projects invoice');
    const filters = harness.buildSearchTargets.mock.calls.at(-1)[2];
    expect(filters.folder).toBe('Projects');
    expect(filters.everyAccount).toBeUndefined();
  });
});

// The Starred built-in view is a saved view like any other: its rows arrive
// through `showRows` (see its own doc comment) and sit in `searchResults`
// until the view is reopened. A flag change reaches them only through
// `patchEverywhere` — nothing here re-filters the list by `\Flagged` — so an
// unstarred row stays on screen, just repainted, until the next `showRows`
// (the sidebar's reload of the view) leaves it out.
describe('a view keeps a row it no longer matches until it is reloaded', () => {
  beforeEach(resetHarness);

  it('an unstarred row stays visible, shown unstarred, until the view reloads', () => {
    useSearchStore.getState().showRows([
      result(7, 'Starred message', { _accountId: 'acct-1', _mailbox: 'INBOX', messageId: '<7@x.test>', flags: ['\\Flagged'] }),
    ]);
    expect(useSearchStore.getState().searchResults).toHaveLength(1);

    // The flag core's repaint of search rows (patchSearchFlags in
    // messageMutations.js), not a re-run of the view.
    patchFlags(
      [{ accountId: 'acct-1', mailbox: 'INBOX', uid: 7 }],
      flags => flags.filter(f => f !== '\\Flagged'),
    );

    const stillThere = useSearchStore.getState().searchResults;
    expect(stillThere).toHaveLength(1);
    expect(stillThere[0].flags).not.toContain('\\Flagged');

    // The view is reopened (or the sidebar's reload) and the daemon no longer
    // hands back a message that stopped matching — only now does it drop out.
    useSearchStore.getState().showRows([]);
    expect(useSearchStore.getState().searchResults).toHaveLength(0);
  });
});

describe('narrowing a search by tag', () => {
  const tagged = (uid, extra = {}) => result(uid, `subject ${uid}`, {
    _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<${uid}@example.test>`, ...extra,
  });

  beforeEach(() => {
    useTagStore.setState({ tags: [{ id: 't1', name: 'Receipts', color: '', position: 0, count: 0 }], byRow: {} });
  });

  it('sends the daemon the text without the tag filter', async () => {
    const run = await startSearch('invoice tag:Receipts');
    expect(run.request.query).toBe('invoice');
  });

  it('runs on a tag alone, with no text at all', async () => {
    const run = await startSearch('tag:Receipts');
    expect(run).toBeTruthy();
    expect(run.request.query).toBe('');
  });

  it('keeps only the rows that carry the tag', async () => {
    const run = await startSearch('invoice tag:Receipts');
    harness.daemonCall.mockResolvedValueOnce({ tags: [['t1'], []] });
    await progress(run, 1, { rows: [tagged(1), tagged(2)], terminal: 'complete' });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(useSearchStore.getState().searchResults.map(row => row.uid)).toEqual([1]);
  });

  it('drops every row when the tag names nothing', async () => {
    const run = await startSearch('invoice tag:Nothing');
    await progress(run, 1, { rows: [tagged(1)], terminal: 'complete' });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(useSearchStore.getState().searchResults).toEqual([]);
  });
});

describe('narrowing a search by a custom field', () => {
  const row = (uid) => result(uid, `subject ${uid}`, {
    _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<${uid}@x.test>`,
  });

  beforeEach(() => {
    useFieldStore.setState({
      fields: { 'acct-1': [{ id: 'f1', scope: 'acct-1', name: 'Priority', kind: 'select', options: [], position: 0 }] },
      byRow: {},
    });
  });

  it('sends the daemon the text without the field term', async () => {
    const run = await startSearch('invoice field:Priority=hi');
    expect(run.request.query).toBe('invoice');
  });

  it('keeps only the rows holding that value', async () => {
    const run = await startSearch('invoice field:Priority=hi');
    harness.daemonCall.mockResolvedValueOnce({ values: [{ f1: 'hi' }, { f1: 'lo' }] });
    await progress(run, 1, { rows: [row(1), row(2)], terminal: 'complete' });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(useSearchStore.getState().searchResults.map(r => r.uid)).toEqual([1]);
  });

  it('a field named alone keeps whatever has any value for it', async () => {
    const run = await startSearch('invoice field:Priority');
    harness.daemonCall.mockResolvedValueOnce({ values: [{ f1: 'lo' }, {}] });
    await progress(run, 1, { rows: [row(1), row(2)], terminal: 'complete' });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(useSearchStore.getState().searchResults.map(r => r.uid)).toEqual([1]);
  });

  it('drops every row when no field has that name', async () => {
    const run = await startSearch('invoice field:Nothing=hi');
    await progress(run, 1, { rows: [row(1)], terminal: 'complete' });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(useSearchStore.getState().searchResults).toEqual([]);
  });
});

// A search hit is a row the list derivation never saw, so the warnings that
// derivation paints (impersonating name, Reply-To elsewhere, a link or tracker
// verdict remembered from an earlier read) never reached it: the same message
// wore its shields in the folder and none in the results.
describe('search rows carry the list\'s safety verdicts', () => {
  beforeEach(resetHarness);
  // The verdicts are the daemon's (`body.verdicts`, src-core body_scan): the
  // hit's key and sender fields go over, the answer is patched onto it.
  const answerVerdicts = (verdict) => harness.daemonCall.mockImplementation(async (method, p) => (
    method === 'body.verdicts' ? { rows: Object.fromEntries(p.rows.map(r => [r.id, verdict(r)])), trackers: {} } : undefined));
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));

  it('asks for the verdicts of a hit and paints them on it', async () => {
    answerVerdicts(r => (r.key === 'acct-1-Archive-7'
      ? { _senderAlert: 'red', _replyToMismatch: { replyToDomain: 'elsewhere.test' }, _linkAlert: 'red', _trackerInfo: { count: 1, vendors: ['Mailchimp'] } }
      : {}));
    useSearchStore.getState().showRows([
      result(7, 'Invoice', {
        _accountId: 'acct-1', _mailbox: 'Archive', messageId: '<7@x.test>',
        from: { name: 'billing@paypal.com', address: 'scam@evil.test' },
        replyTo: [{ address: 'collect@elsewhere.test' }],
      }),
    ]);
    await settle();
    const asked = harness.daemonCall.mock.calls.filter(([m]) => m === 'body.verdicts').map(([, p]) => p);
    expect(asked.flatMap(p => p.rows)).toContainEqual(expect.objectContaining({
      key: 'acct-1-Archive-7',
      from: { name: 'billing@paypal.com', address: 'scam@evil.test' },
      replyTo: [{ name: null, address: 'collect@elsewhere.test' }],
    }));
    const [hit] = useSearchStore.getState().searchResults;
    expect(hit._senderAlert).toBe('red');
    expect(hit._replyToMismatch).toBeTruthy();
    expect(hit._linkAlert).toBe('red');
    expect(hit._trackerInfo).toEqual({ count: 1, vendors: ['Mailchimp'] });
  });

  it('paints a streamed hit too', async () => {
    answerVerdicts(r => (r.key === 'acct-1-INBOX-8' ? { _senderAlert: 'yellow' } : {}));
    const run = await startSearch('invoice');
    progress(run, 1, {
      rows: [result(8, 'Invoice', { _accountId: 'acct-1', _mailbox: 'INBOX', from: { name: 'paypal.com', address: 'x@evil.test' } })],
    });
    await settle();
    expect(useSearchStore.getState().searchResults[0]._senderAlert).toBe('yellow');
  });

  it('patches an open hit with a verdict learned after the search ran', () => {
    useSearchStore.getState().showRows([result(9, 'Deal', { _accountId: 'acct-1', _mailbox: 'INBOX' })]);
    patchVerdict('acct-1-INBOX-9', { _linkAlert: 'yellow' });
    expect(useSearchStore.getState().searchResults[0]._linkAlert).toBe('yellow');
  });
});
