import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const harness = vi.hoisted(() => ({
  daemonCall: vi.fn(),
  mailState: null,
  cacheMailboxes: {},
}));

vi.mock('../../services/daemonClient', () => ({
  daemonCall: (...args) => harness.daemonCall(...args),
  DaemonError: class DaemonError extends Error {},
}));
vi.mock('../mailStore', () => ({ useMailStore: { getState: () => harness.mailState } }));
vi.mock('../../services/attachmentExport', async () => {
  const actual = await vi.importActual('../../services/attachmentExport');
  return { ...actual, runAttachmentExport: (_key, start) => start('job-1'), startExportJob: vi.fn(async () => ({})) };
});
vi.mock('../../services/cacheManager', () => ({
  getAccountCacheMailboxes: id => harness.cacheMailboxes[id] || [],
}));

const {
  useViewStore, viewLabel, viewLimitReached, userViewCount, MAX_FREE_VIEWS, effectiveViewConfig, viewPresentationStamp, viewDefaults,
  scheduleViewCountsRefresh, __resetViewCountsForTests, refreshHiddenMembers, viewQueryIsEmpty, viewMessageKey,
} = await import('../viewStore');
const { useViewHideStore } = await import('../viewHideStore');
const { useSettingsStore } = await import('../settingsStore');
const { useSearchStore } = await import('../searchStore.js');
const { useFieldStore } = await import('../fieldStore');

const STARRED = { id: 'builtin-starred', name: '', icon: 'star', position: 1, builtin: 'starred', def: { starred: true } };
const MINE = { id: 'v1', name: 'Receipts', icon: 'tag', position: 3, builtin: null, def: { query: 'invoice' } };

const row = (uid, extra = {}) => ({
  uid, subject: `subject ${uid}`, from: { address: 'ann@x.test' }, date: '2026-09-19T12:00:00Z',
  _accountId: 'acct-1', _mailbox: 'INBOX', messageId: `<${uid}@x.test>`, ...extra,
});

beforeEach(() => {
  harness.daemonCall.mockReset().mockResolvedValue({});
  harness.cacheMailboxes = {
    'acct-1': [{ path: 'INBOX', name: 'INBOX' }, { path: 'Papierkorb', name: 'Papierkorb', specialUse: '\\Trash' }],
  };
  harness.mailState = {
    accounts: [{ id: 'acct-1', email: 'me@x.test' }],
    activeAccountId: 'acct-1',
    activeMailbox: 'INBOX',
    mailboxes: [],
    backedUpKeys: new Set(),
    backedUpScopes: new Set(),
    backupConfigured: false,
    closeEmail: vi.fn(),
    clearSelection: vi.fn(),
  };
  useViewStore.setState({ views: [], counts: {}, activeViewId: null, unavailableReason: null, loading: false });
  useSearchStore.getState().clearSearch();
  useSettingsStore.setState({ hideViewMail: false, hideViewMailViews: null, hideViewMailByMailbox: {}, hideViewMailByAccount: {} });
  useViewHideStore.getState().clear();
  // A count one spec left pending would hold every later count behind it.
  __resetViewCountsForTests();
});

describe('saved views', () => {
  const INBOX = { key: 'inbox', role: 'inbox', name: 'INBOX', count: 2, unread: 1, targets: { 'acct-1': 'INBOX' } };
  const SENT = { key: 'sent', role: 'sent', name: 'Sent', count: 1, unread: 0, targets: { 'acct-1': 'Sent' } };

  it('opens a view at its Inbox: folders first, then the Inbox alone', async () => {
    harness.daemonCall.mockImplementation(async (method) => {
      if (method === 'views.folders') return { available: true, folders: [INBOX, SENT] };
      if (method === 'views.evaluate') return { available: true, rows: [row(1)], total: 1 };
      return {};
    });
    expect(await useViewStore.getState().openView(MINE, { inbox: true })).toBe(true);
    const methods = harness.daemonCall.mock.calls.map(([method]) => method);
    expect(methods.indexOf('views.folders')).toBeLessThan(methods.indexOf('views.evaluate'));
    const evaluate = harness.daemonCall.mock.calls.find(([method]) => method === 'views.evaluate');
    expect(evaluate[1]).toEqual(expect.objectContaining({ viewId: 'v1', folder: { 'acct-1': 'INBOX' } }));
    expect(useViewStore.getState().activeFolderKey).toBe('inbox');
    expect(useViewStore.getState().viewFolders.map(folder => folder.key)).toEqual(['inbox', 'sent']);
  });

  it('marks the Inbox while it is being found, so the view row does not read as the whole view', async () => {
    let answer;
    harness.daemonCall.mockImplementation((method) => method === 'views.folders'
      ? new Promise(resolve => { answer = resolve; })
      : Promise.resolve(method === 'views.evaluate' ? { available: true, rows: [row(1)], total: 1 } : {}));
    const opening = useViewStore.getState().openView(MINE, { inbox: true });
    expect(useViewStore.getState().activeViewId).toBe('v1');
    expect(useViewStore.getState().activeFolderKey).toBe('inbox');
    answer({ available: true, folders: [SENT] });
    await opening;
    expect(useViewStore.getState().activeFolderKey).toBeNull();
  });

  it('opens the whole view when it finds no Inbox mail', async () => {
    harness.daemonCall.mockImplementation(async (method) => {
      if (method === 'views.folders') return { available: true, folders: [SENT] };
      if (method === 'views.evaluate') return { available: true, rows: [row(1)], total: 1 };
      return {};
    });
    expect(await useViewStore.getState().openView(MINE, { inbox: true })).toBe(true);
    const evaluate = harness.daemonCall.mock.calls.find(([method]) => method === 'views.evaluate');
    expect(evaluate[1].folder).toBeUndefined();
    expect(useViewStore.getState().activeFolderKey).toBeNull();
  });

  it('opens the whole view when its folders cannot be read', async () => {
    harness.daemonCall.mockImplementation(async (method) => {
      if (method === 'views.folders') throw new Error('daemon gone');
      if (method === 'views.evaluate') return { available: true, rows: [row(1)], total: 1 };
      return {};
    });
    expect(await useViewStore.getState().openView(MINE, { inbox: true })).toBe(true);
    expect(harness.daemonCall.mock.calls.find(([method]) => method === 'views.evaluate')[1].folder).toBeUndefined();
  });

  // Deleted in the Unified Inbox, then the view opened: the vault still held
  // the copy the index answers from, so the deleted mail came straight back.
  // The tombstone is written the way the delete writes it
  // (messageMutations: `${accountId}|${mailbox}|${realUid}`).
  it('leaves out a message deleted this session when the view opens', async () => {
    harness.mailState.deleteTombstones = new Set(['acct-1|INBOX|2']);
    harness.daemonCall.mockResolvedValueOnce({ available: true, rows: [row(1), row(2)], total: 2 });
    await useViewStore.getState().openView(STARRED);
    expect(useSearchStore.getState().searchResults.map(email => email.uid)).toEqual([1]);
  });

  // The list renders the newest 500 of a view; select-all means every message
  // its badge counts, so the selection asks the daemon for all of them.
  it('selects every member of the open view, past what the list renders', async () => {
    const setSelection = vi.fn();
    harness.mailState.setSelection = setSelection;
    harness.mailState.activeMailbox = 'Archive';
    harness.mailState.deleteTombstones = new Set(['acct-1|INBOX|3']);
    const members = [1, 2, 3, 4].map(uid => ({ accountId: 'acct-1', mailbox: 'INBOX', uid, messageId: `<${uid}@x.test>` }));
    harness.daemonCall.mockImplementation(async (method, params) => {
      if (method !== 'views.evaluate') return {};
      return params.members ? { available: true, total: 4, members } : { available: true, rows: [row(1)], total: 4 };
    });
    await useViewStore.getState().openView(STARRED);
    expect(await useViewStore.getState().selectAllInView()).toBe(3);
    const asked = harness.daemonCall.mock.calls.filter(([, params]) => params?.members);
    expect(asked).toHaveLength(1);
    expect(asked[0][1]).toMatchObject({ viewId: STARRED.id, members: true });
    const [keys, rows] = setSelection.mock.calls[0];
    // Keyed the way the rendered row is, and never a message deleted this session.
    expect(keys).toEqual(['acct-1:INBOX:1', 'acct-1:INBOX:2', 'acct-1:INBOX:4']);
    expect(rows.map(r => r.messageId)).toEqual(['<1@x.test>', '<2@x.test>', '<4@x.test>']);
  });

  it('selects nothing from a members answer that lands after the view changed', async () => {
    const setSelection = vi.fn();
    harness.mailState.setSelection = setSelection;
    let answer;
    const late = new Promise(resolve => { answer = resolve; });
    harness.daemonCall.mockImplementation(async (method, params) => {
      if (method !== 'views.evaluate') return {};
      return params.members ? late : { available: true, rows: [], total: 1 };
    });
    await useViewStore.getState().openView(STARRED);
    const pending = useViewStore.getState().selectAllInView();
    useViewStore.getState().closeView();
    answer({ available: true, total: 1, members: [{ accountId: 'acct-1', mailbox: 'INBOX', uid: 1 }] });
    expect(await pending).toBe(null);
    expect(setSelection).not.toHaveBeenCalled();
  });

  it('loads the views the daemon keeps', async () => {
    harness.daemonCall.mockResolvedValueOnce([STARRED, MINE]);
    await useViewStore.getState().loadViews();
    expect(harness.daemonCall).toHaveBeenCalledWith('views.list', {});
    expect(useViewStore.getState().views).toEqual([STARRED, MINE]);
  });

  it('tells the daemon which folder is this account’s bin', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: true, rows: [], total: 0 });
    await useViewStore.getState().openView(STARRED);
    const [method, params] = harness.daemonCall.mock.calls[0];
    expect(method).toBe('views.evaluate');
    expect(params.viewId).toBe('builtin-starred');
    expect(params.accounts).toEqual([{
      accountId: 'acct-1',
      address: 'me@x.test',
      knownMailboxes: ['INBOX', 'Papierkorb'],
      specialUse: { '\\Trash': 'Papierkorb' },
    }]);
  });

  // "To me" and "not from me" run in the daemon, which only knows what this
  // payload says is the account's own.
  it('tells the daemon every alias the account sends as, besides its login', async () => {
    useSettingsStore.setState({
      sendAsAddresses: { 'acct-1': 'desk@x.test' },
      aliases: { 'acct-1': [{ address: 'desk@x.test', name: 'Desk', source: 'manual' }, { address: 'ME@x.test', name: '', source: 'manual' }, { address: 'sales@x.test', name: '', source: 'provider' }] },
    });
    try {
      harness.daemonCall.mockResolvedValueOnce({ available: true, rows: [], total: 0 });
      await useViewStore.getState().openView(STARRED);
      const [, params] = harness.daemonCall.mock.calls[0];
      expect(params.accounts[0].aliases).toEqual(['desk@x.test', 'sales@x.test']);
    } finally {
      useSettingsStore.setState({ sendAsAddresses: {}, aliases: {} });
    }
  });

  it('shows the rows it got through the list the search already uses', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: true, rows: [row(1), row(2)], total: 2 });
    await useViewStore.getState().openView(STARRED);
    expect(useViewStore.getState().activeViewId).toBe('builtin-starred');
    expect(useSearchStore.getState().searchActive).toBe(true);
    expect(useSearchStore.getState().searchResults.map(r => r.uid)).toEqual([1, 2]);
  });

  /// An index that cannot answer is not an empty view: the reason is kept for
  /// the list to say. It shows no rows either, rather than the folder behind
  /// the view under the view's name.
  it('says the index could not answer, and shows no folder rows under the view', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: false, reason: 'building', rows: [] });
    await useViewStore.getState().openView(STARRED);
    expect(useViewStore.getState().unavailableReason).toBe('building');
    expect(useSearchStore.getState().searchActive).toBe(true);
    expect(useSearchStore.getState().searchResults).toEqual([]);
  });

  // After a relaunch the view opened before the index did: the badges came
  // back with the index, the list stayed on "cannot be shown".
  it('runs a view the closed index could not answer again once the counts come back', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: false, reason: 'unavailable', rows: [] });
    await useViewStore.getState().openView(STARRED);
    expect(useViewStore.getState().unavailableReason).toBe('unavailable');

    harness.daemonCall.mockImplementation(async (method) => {
      if (method === 'views.counts') return { 'builtin-starred': 1 };
      if (method === 'views.evaluate') return { available: true, rows: [row(1)], total: 1 };
      return {};
    });
    await useViewStore.getState().refreshCounts();
    await vi.waitFor(() => expect(useViewStore.getState().unavailableReason).toBeNull());
    expect(useSearchStore.getState().searchResults.map(email => email.uid)).toEqual([1]);
  });

  it('runs an unanswered view again once its folders come back', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: false, reason: 'unavailable', rows: [] });
    await useViewStore.getState().openView(STARRED);

    harness.daemonCall.mockImplementation(async (method) => {
      if (method === 'views.folders') return { available: true, folders: [{ key: 'a|INBOX', name: 'Inbox', count: 1, targets: [] }] };
      if (method === 'views.evaluate') return { available: true, rows: [row(1)], total: 1 };
      return {};
    });
    await useViewStore.getState().refreshFolders();
    await vi.waitFor(() => expect(useViewStore.getState().unavailableReason).toBeNull());
    expect(useSearchStore.getState().searchResults.map(email => email.uid)).toEqual([1]);
  });

  it('does not run a view again while the index still cannot count', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: false, reason: 'unavailable', rows: [] });
    await useViewStore.getState().openView(STARRED);
    harness.daemonCall.mockResolvedValue({});
    await useViewStore.getState().refreshCounts();
    await Promise.resolve();
    expect(harness.daemonCall.mock.calls.filter(([method]) => method === 'views.evaluate')).toHaveLength(1);
  });

  it('shows no folder rows under a view that failed to run', async () => {
    harness.daemonCall.mockRejectedValueOnce(new Error('daemon gone'));
    await useViewStore.getState().openView(STARRED);
    expect(useViewStore.getState().unavailableReason).toBe('error');
    expect(useSearchStore.getState().searchActive).toBe(true);
    expect(useSearchStore.getState().searchResults).toEqual([]);
  });

  it('closing a view puts the mailbox back', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: true, rows: [row(1)], total: 1 });
    await useViewStore.getState().openView(STARRED);
    useViewStore.getState().closeView();
    expect(useViewStore.getState().activeViewId).toBeNull();
    expect(useSearchStore.getState().searchActive).toBe(false);
    expect(useSearchStore.getState().searchResults).toEqual([]);
  });

  it('keeps a count per view', async () => {
    harness.daemonCall.mockResolvedValueOnce({ 'builtin-starred': 4, v1: 0 });
    await useViewStore.getState().refreshCounts();
    expect(harness.daemonCall.mock.calls[0][0]).toBe('views.counts');
    expect(useViewStore.getState().counts).toEqual({ 'builtin-starred': 4, v1: 0 });
  });

  it('asks for unread beside the total and keeps both', async () => {
    useSettingsStore.setState({ viewCountMode: 'unread' });
    harness.daemonCall.mockResolvedValueOnce({ 'builtin-starred': { total: 45, unread: 3 }, v1: { total: 7, unread: 0 } });
    await useViewStore.getState().refreshCounts();
    expect(harness.daemonCall.mock.calls[0]).toEqual(['views.counts', expect.objectContaining({ unread: true })]);
    expect(useViewStore.getState().counts).toEqual({ 'builtin-starred': 45, v1: 7 });
    expect(useViewStore.getState().unreadCounts).toEqual({ 'builtin-starred': 3, v1: 0 });
  });

  it('does not ask for unread when the sidebar shows totals only', async () => {
    useSettingsStore.setState({ viewCountMode: 'total' });
    harness.daemonCall.mockResolvedValueOnce({ v1: 7 });
    await useViewStore.getState().refreshCounts();
    expect(harness.daemonCall.mock.calls[0][1].unread).toBeUndefined();
    expect(useViewStore.getState().counts).toEqual({ v1: 7 });
    useSettingsStore.setState({ viewCountMode: 'unread' });
  });

  it('asks the open view folders for their unread too', async () => {
    useSettingsStore.setState({ viewCountMode: 'both' });
    useViewStore.setState({ activeViewId: 'v1' });
    harness.daemonCall.mockResolvedValueOnce({ available: true, folders: [{ key: 'inbox', name: 'INBOX', count: 4, unread: 2, targets: {} }] });
    await useViewStore.getState().refreshFolders();
    expect(harness.daemonCall.mock.calls[0]).toEqual(['views.folders', expect.objectContaining({ viewId: 'v1', unread: true })]);
    expect(useViewStore.getState().viewFolders[0].unread).toBe(2);
    useSettingsStore.setState({ viewCountMode: 'unread' });
  });

  it('saving a view reloads the list so the sidebar is never stale', async () => {
    harness.daemonCall.mockResolvedValueOnce(MINE).mockResolvedValueOnce([STARRED, MINE]);
    await useViewStore.getState().saveView(MINE);
    expect(harness.daemonCall.mock.calls[0]).toEqual(['views.save', { view: MINE }]);
    expect(useViewStore.getState().views).toEqual([STARRED, MINE]);
  });

  it('turns the search on screen into a view definition', () => {
    useSearchStore.setState({
      searchQuery: 'invoice tag:Receipts',
      searchFilters: { location: 'all', folder: 'current', sender: 'ann@x.test', dateFrom: null, dateTo: null, hasAttachments: true },
    });
    const def = useViewStore.getState().defFromSearch([{ id: 't1', name: 'Receipts' }]);
    expect(def.query).toBe('invoice');
    expect(def.tags).toEqual(['t1']);
    expect(def.sender).toBe('ann@x.test');
    expect(def.hasAttachments).toBe(true);
  });

  /// `from:bob` used to stay in the text; now it is a filter, and a view that
  /// kept only the text would search for nothing but "invoice".
  it('carries typed operators into the view instead of dropping them', () => {
    useSearchStore.setState({
      searchQuery: 'from:bob invoice is:unread has:attachment after:2026-09-01 before:2026-09-10 to:x@y.test in:sent -paid',
      searchFilters: { location: 'all', folder: 'current', sender: 'ann@x.test', dateFrom: null, dateTo: null, hasAttachments: false },
    });
    const def = useViewStore.getState().defFromSearch([]);
    expect(def).toEqual({
      query: 'invoice',
      tags: [],
      sender: 'bob',
      to: 'x@y.test',
      mailboxes: ['Sent'],
      excludeTerms: ['paid'],
      hasAttachments: true,
      unread: true,
      dateFrom: Date.parse('2026-09-01T00:00:00Z') / 1000,
      dateTo: Date.parse('2026-09-09T23:59:59Z') / 1000,
    });
  });

  it('carries is:starred and the panel\'s Starred filter into the view', () => {
    useSearchStore.setState({
      searchQuery: 'is:starred invoice subject:march',
      searchFilters: { location: 'all', folder: 'current', sender: '', dateFrom: null, dateTo: null, hasAttachments: false },
    });
    expect(useViewStore.getState().defFromSearch([])).toMatchObject({ query: 'invoice', starred: true });
    useSearchStore.setState({
      searchQuery: 'invoice',
      searchFilters: { location: 'all', folder: 'current', sender: '', dateFrom: null, dateTo: null, hasAttachments: false, starred: true },
    });
    expect(useViewStore.getState().defFromSearch([])).toMatchObject({ query: 'invoice', starred: true });
  });

  it('a search with no operators saves as it always did', () => {
    useSearchStore.setState({
      searchQuery: 'invoice',
      searchFilters: { location: 'all', folder: 'current', sender: 'ann@x.test', dateFrom: '2026-09-01', dateTo: null, hasAttachments: false },
    });
    expect(useViewStore.getState().defFromSearch([])).toEqual({
      query: 'invoice',
      tags: [],
      sender: 'ann@x.test',
      hasAttachments: false,
      dateFrom: Date.parse('2026-09-01T00:00:00Z') / 1000,
      dateTo: null,
    });
  });

  /// The search counts its end day whole; a view saved from it used to stop
  /// at that day's first second and leave the rest of its mail out.
  it('keeps the whole end day of the search it was saved from', () => {
    useSearchStore.setState({
      searchQuery: 'invoice',
      searchFilters: { location: 'all', folder: 'current', sender: '', dateFrom: null, dateTo: '2026-09-03', hasAttachments: false },
    });
    expect(useViewStore.getState().defFromSearch([]).dateTo).toBe(Date.parse('2026-09-03T23:59:59Z') / 1000);
  });
});

/// A read, a star, a move or a delete changes what a view holds, and the badge
/// beside it only knew the count from when the view was last opened.
describe('the badge counts after a change', () => {
  const countCalls = () => harness.daemonCall.mock.calls.filter(([method]) => method === 'views.counts');

  beforeEach(() => {
    vi.useFakeTimers();
    __resetViewCountsForTests();
    useViewStore.setState({ views: [STARRED, MINE] });
  });
  afterEach(() => {
    __resetViewCountsForTests();
    vi.useRealTimers();
  });

  it('counts once, a beat after the last change of a burst', async () => {
    harness.daemonCall.mockResolvedValue({ 'builtin-starred': 3, v1: 0 });
    scheduleViewCountsRefresh();
    await vi.advanceTimersByTimeAsync(300);
    scheduleViewCountsRefresh();
    scheduleViewCountsRefresh();
    await vi.advanceTimersByTimeAsync(300);
    expect(countCalls()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(countCalls()).toHaveLength(1);
    expect(useViewStore.getState().counts).toEqual({ 'builtin-starred': 3, v1: 0 });
  });

  it('keeps the badges it has when the index cannot answer yet', async () => {
    useViewStore.setState({ counts: { 'builtin-starred': 3, v1: 2 } });
    harness.daemonCall.mockResolvedValue({});
    scheduleViewCountsRefresh();
    await vi.advanceTimersByTimeAsync(1000);
    expect(countCalls()).toHaveLength(1);
    expect(useViewStore.getState().counts).toEqual({ 'builtin-starred': 3, v1: 2 });
  });

  it('returns before the count is asked for', () => {
    expect(scheduleViewCountsRefresh()).toBeUndefined();
    expect(countCalls()).toHaveLength(0);
  });

  it('never runs two counts at once, and counts again for a change made during one', async () => {
    let answer = null;
    harness.daemonCall.mockImplementation(method => (method === 'views.counts'
      ? new Promise(resolve => { answer = resolve; })
      : Promise.resolve({})));
    scheduleViewCountsRefresh();
    await vi.advanceTimersByTimeAsync(1000);
    expect(countCalls()).toHaveLength(1);

    scheduleViewCountsRefresh();
    scheduleViewCountsRefresh();
    await vi.advanceTimersByTimeAsync(5000);
    expect(countCalls()).toHaveLength(1);

    answer({ v1: 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(countCalls()).toHaveLength(2);

    answer({ v1: 2 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(countCalls()).toHaveLength(2);
    expect(useViewStore.getState().counts).toEqual({ v1: 2 });
  });

  // Opening a view, saving one and every tag change asked for a count of
  // their own, past the scheduler: each one evaluates every view over every
  // account, and they stacked on the index the next click waits on.
  it('a direct count while one is running waits for it, and asks once more after', async () => {
    let answer = null;
    harness.daemonCall.mockImplementation(method => (method === 'views.counts'
      ? new Promise(resolve => { answer = resolve; })
      : Promise.resolve({})));
    const first = useViewStore.getState().refreshCounts();
    const second = useViewStore.getState().refreshCounts();
    const third = useViewStore.getState().refreshCounts();
    scheduleViewCountsRefresh();
    await vi.advanceTimersByTimeAsync(1000);
    expect(countCalls()).toHaveLength(1);

    answer({ v1: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(countCalls()).toHaveLength(2);
    answer({ v1: 2 });
    await Promise.all([first, second, third]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(countCalls()).toHaveLength(2);
    expect(useViewStore.getState().counts).toEqual({ v1: 2 });
  });

  it('asks nothing while no view is loaded', async () => {
    useViewStore.setState({ views: [] });
    scheduleViewCountsRefresh();
    await vi.advanceTimersByTimeAsync(5000);
    expect(countCalls()).toHaveLength(0);
  });
});

/// Field values arriving one rendered row at a time would group every row as
/// "no value" and then reshuffle the list under the reader.
describe('the open view after new mail', () => {
  const evaluateCalls = () => harness.daemonCall.mock.calls.filter(([method]) => method === 'views.evaluate');
  const answer = (counts, rows) => harness.daemonCall.mockImplementation(async (method) => {
    if (method === 'views.counts') return counts;
    if (method === 'views.evaluate') return { available: true, rows, total: rows.length };
    if (method === 'views.folders') return { available: true, folders: [] };
    return {};
  });

  beforeEach(() => {
    useViewStore.setState({ views: [STARRED, MINE] });
    useSearchStore.getState().showRows([row(1)]);
    useViewStore.setState({ activeViewId: 'v1', counts: { v1: 1 }, loading: false, activeFolderKey: null, viewFolders: [] });
  });

  it('runs the open view again when its count changes, and shows the new mail in place', async () => {
    answer({ v1: 2 }, [row(2), row(1)]);
    await useViewStore.getState().refreshCounts();
    await vi.waitFor(() => expect(evaluateCalls()).toHaveLength(1));
    expect(evaluateCalls()[0][1]).toEqual(expect.objectContaining({ viewId: 'v1' }));
    await vi.waitFor(() => expect(useSearchStore.getState().searchResults.map(email => email.uid)).toEqual([2, 1]));
    expect(useViewStore.getState().loading).toBe(false);
    expect(useViewStore.getState().activeViewId).toBe('v1');
  });

  it('leaves the open view alone when its count is the same', async () => {
    answer({ v1: 1 }, [row(1)]);
    await useViewStore.getState().refreshCounts();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(evaluateCalls()).toHaveLength(0);
  });

  it('runs it again once, not again for the count its own run asks for', async () => {
    answer({ v1: 2 }, [row(2), row(1)]);
    await useViewStore.getState().refreshCounts();
    await vi.waitFor(() => expect(evaluateCalls()).toHaveLength(1));
    await useViewStore.getState().refreshCounts();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(evaluateCalls()).toHaveLength(1);
  });
});

describe('a view grouped by a custom field', () => {
  const GROUPED = { id: 'v2', name: 'By priority', icon: 'tag', position: 4, builtin: null, def: { group: 'field:f1' } };
  let loadRowValues;

  beforeEach(() => {
    loadRowValues = useFieldStore.getState().loadRowValues;
  });
  afterEach(() => {
    // Replacing a store action outlives the test that did it.
    useFieldStore.setState({ loadRowValues });
  });

  it('has the values before the rows are shown', async () => {
    const order = [];
    useFieldStore.setState({
      loadRowValues: vi.fn(async (rows) => {
        order.push(['values', rows.map(({ email }) => email.uid), useSearchStore.getState().searchActive]);
      }),
    });
    harness.daemonCall
      .mockResolvedValueOnce({ available: true, rows: [row(1), row(2)], total: 2 })
      .mockResolvedValueOnce({});

    expect(await useViewStore.getState().openView(GROUPED)).toBe(true);
    // Asked for every row, and asked before the list showed any of them.
    expect(order).toEqual([['values', [1, 2], false]]);
    expect(useSearchStore.getState().searchResults.map(r => r.uid)).toEqual([1, 2]);
  });

  it('opens the view even when the values will not load', async () => {
    useFieldStore.setState({ loadRowValues: vi.fn(async () => { throw new Error('no daemon'); }) });
    harness.daemonCall
      .mockResolvedValueOnce({ available: true, rows: [row(1)], total: 1 })
      .mockResolvedValueOnce({});

    expect(await useViewStore.getState().openView(GROUPED)).toBe(true);
    expect(useSearchStore.getState().searchResults.map(r => r.uid)).toEqual([1]);
  });

  it('leaves the values alone for a view that groups by nothing', async () => {
    useFieldStore.setState({ loadRowValues: vi.fn(async () => {}) });
    harness.daemonCall.mockResolvedValueOnce({ available: true, rows: [row(1)], total: 1 });
    await useViewStore.getState().openView(MINE);
    expect(useFieldStore.getState().loadRowValues).not.toHaveBeenCalled();
  });
});

describe('what a view is called', () => {
  const t = key => ({ 'views.builtin.starred': 'Starred' }[key] || key);

  it('translates a starter by its builtin id', () => {
    expect(viewLabel(STARRED, t)).toBe('Starred');
  });

  it('keeps a name the user typed over the starter it came from', () => {
    expect(viewLabel({ ...STARRED, name: 'Pinned' }, t)).toBe('Pinned');
  });

  it('uses the name of a view the user made', () => {
    expect(viewLabel(MINE, t)).toBe('Receipts');
  });

  it('clears the search box it is replacing', async () => {
    useSearchStore.setState({
      searchQuery: 'invoice',
      searchFilters: { location: 'all', folder: 'current', sender: 'ann@x.test', dateFrom: null, dateTo: null, hasAttachments: true },
    });
    harness.daemonCall.mockResolvedValueOnce({ available: true, rows: [row(1)], total: 1 });
    await useViewStore.getState().openView(STARRED);
    expect(useSearchStore.getState().searchQuery).toBe('');
    expect(useSearchStore.getState().searchFilters.sender).toBe('');
    expect(useSearchStore.getState().searchFilters.hasAttachments).toBe(false);
  });

  it('a view opened while another was still loading wins', async () => {
    let releaseFirst;
    harness.daemonCall
      .mockReturnValueOnce(new Promise(resolve => { releaseFirst = resolve; }))
      .mockResolvedValueOnce({ available: true, rows: [row(2)], total: 1 });
    const first = useViewStore.getState().openView(STARRED);
    const second = await useViewStore.getState().openView(MINE);
    releaseFirst({ available: true, rows: [row(1)], total: 1 });
    await first;
    expect(second).toBe(true);
    expect(useViewStore.getState().activeViewId).toBe('v1');
    expect(useSearchStore.getState().searchResults.map(r => r.uid)).toEqual([2]);
  });

  // The list draws a skeleton while a view runs; a view closed mid-run must
  // not leave the next mailbox behind one.
  it('closing a view while it is still running leaves nothing loading', async () => {
    let release;
    harness.daemonCall.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const opening = useViewStore.getState().openView(STARRED);
    expect(useViewStore.getState().loading).toBe(true);
    useViewStore.getState().closeView();
    expect(useViewStore.getState().loading).toBe(false);
    release({ available: true, rows: [row(1)], total: 1 });
    await opening;
    expect(useViewStore.getState().loading).toBe(false);
  });

  // The list's header counts the view; the run that just happened is the
  // freshest number there is, ahead of the badge count it asks for after.
  it('keeps the total the view just ran with as its count', async () => {
    harness.daemonCall.mockImplementation(method => (method === 'views.evaluate'
      ? Promise.resolve({ available: true, rows: [row(1)], total: 76 })
      : new Promise(() => {})));
    await useViewStore.getState().openView(STARRED);
    expect(useViewStore.getState().counts['builtin-starred']).toBe(76);
  });

  it('refreshes the counts once the view it opened has run', async () => {
    harness.daemonCall
      .mockResolvedValueOnce({ available: true, rows: [], total: 0 })
      .mockResolvedValueOnce({ 'builtin-starred': 7 });
    await useViewStore.getState().openView(STARRED);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(harness.daemonCall.mock.calls.map(([method]) => method)).toContain('views.counts');
  });

  it('sends the complete view order to the daemon', async () => {
    const first = { ...STARRED, position: 0 };
    const second = { ...MINE, position: 1 };
    useViewStore.setState({ views: [first, second] });
    harness.daemonCall.mockResolvedValue({});
    await useViewStore.getState().reorderViews(['v1', 'builtin-starred']);
    expect(harness.daemonCall).toHaveBeenCalledWith('views.reorder', { ids: ['v1', 'builtin-starred'] });
  });

  it('a view that ran is re-run after it is edited', async () => {
    useViewStore.setState({ views: [MINE], activeViewId: 'v1' });
    harness.daemonCall
      .mockResolvedValueOnce(MINE)
      .mockResolvedValueOnce([MINE])
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ available: true, rows: [], total: 0 });
    await useViewStore.getState().saveView({ ...MINE, name: 'Unpaid' });
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(harness.daemonCall.mock.calls.map(([method]) => method)).toContain('views.evaluate');
  });
});

/// The cap lives in one place because there are two doors: the + on the Views
/// page and "save this search as a view". Hiding a button is never the guard.
describe('how many views a plan keeps', () => {
  const NEEDS_REPLY = { id: 'builtin-needs-reply', name: '', icon: 'reply', position: 0, builtin: 'needs-reply', def: {} };
  const ATTACHMENTS = { id: 'builtin-attachments', name: '', icon: 'paperclip', position: 2, builtin: 'attachments', def: {} };
  const STARTERS = [NEEDS_REPLY, STARRED, ATTACHMENTS];
  const full = [...STARTERS, MINE, { ...MINE, id: 'v2' }, { ...MINE, id: 'v3' }];

  it('counts only the views you made, never the three starters', () => {
    expect(MAX_FREE_VIEWS).toBe(3);
    expect(viewLimitReached(STARTERS, false)).toBe(false);
    expect(viewLimitReached(full.slice(0, 5), false)).toBe(false);
    expect(viewLimitReached(full, false)).toBe(true);
    // An edited starter (renamed, say) is still a starter.
    expect(viewLimitReached([{ ...STARRED, name: 'Pinned' }, ...full.slice(3, 5)], false)).toBe(false);
    expect(userViewCount(full)).toBe(3);
    expect(userViewCount(STARTERS)).toBe(0);
  });

  it('never stops a paid account', () => {
    expect(viewLimitReached([...full, { ...MINE, id: 'v3' }], true)).toBe(false);
  });

  it('refuses a new view at the cap, and writes nothing', async () => {
    useViewStore.setState({ views: full });
    harness.daemonCall.mockResolvedValue(full);
    const reply = await useViewStore.getState().createView({ ...MINE, id: 'v9' }, false);
    expect(reply).toEqual({ ok: false, reason: 'limit' });
    expect(harness.daemonCall.mock.calls.map(([method]) => method)).not.toContain('views.save');
  });

  /// A Settings window opens with an empty list. Deciding the cap on what this
  /// window happens to have loaded handed a full account one more view — the
  /// sidebar's + arrives before the first `views.list` has even answered.
  it('asks the daemon what is stored rather than trusting an unloaded list', async () => {
    useViewStore.setState({ views: [] });
    harness.daemonCall.mockResolvedValue(full);
    const reply = await useViewStore.getState().createView({ ...MINE, id: 'v9' }, false);
    expect(reply).toEqual({ ok: false, reason: 'limit' });
    expect(harness.daemonCall.mock.calls[0][0]).toBe('views.list');
    expect(harness.daemonCall.mock.calls.map(([method]) => method)).not.toContain('views.save');
  });

  it('makes the view when there is room', async () => {
    useViewStore.setState({ views: full.slice(0, 5) });
    harness.daemonCall.mockResolvedValue(full.slice(0, 5));
    const reply = await useViewStore.getState().createView({ ...MINE, id: 'v9' }, false);
    expect(reply.ok).toBe(true);
    expect(harness.daemonCall.mock.calls.map(([method]) => method)).toContain('views.save');
  });

  // Picked by id, so a view made after the pick was left out of it, and its mail stayed in the
  // inboxes that hide every other view's.
  it('hides a new view\'s mail wherever views are already hidden', async () => {
    harness.daemonCall.mockResolvedValue([]);
    useSettingsStore.setState({
      hideViewMail: true, hideViewMailViews: ['v1'],
      hideViewMailByAccount: { 'acct-1': ['v2'], 'acct-2': [] },
      hideViewMailByMailbox: { 'acct-1': { INBOX: ['v1'], Work: [] } },
    });
    await useViewStore.getState().createView({ ...MINE, id: 'v9' }, true);
    expect(useSettingsStore.getState()).toMatchObject({
      hideViewMailViews: ['v1', 'v9'],
      hideViewMailByAccount: { 'acct-1': ['v2', 'v9'], 'acct-2': [] },
      hideViewMailByMailbox: { 'acct-1': { INBOX: ['v1', 'v9'], Work: [] } },
    });
  });

  it('leaves the hide alone when no view is picked, or every view is', async () => {
    harness.daemonCall.mockResolvedValue([]);
    for (const pick of [null, []]) {
      useSettingsStore.setState({ hideViewMail: true, hideViewMailViews: pick });
      await useViewStore.getState().createView({ ...MINE, id: 'v9' }, true);
      expect(useSettingsStore.getState().hideViewMailViews).toEqual(pick);
    }
  });
});

describe('the builder preview', () => {
  it('asks the index about a definition that was never saved', async () => {
    harness.daemonCall.mockResolvedValue({ available: true, rows: [row(1)], total: 1 });
    const reply = await useViewStore.getState().previewDef({ starred: true }, 5);
    expect(reply).toMatchObject({ available: true, total: 1 });
    const [method, params] = harness.daemonCall.mock.calls[0];
    expect(method).toBe('views.evaluate');
    expect(params).toMatchObject({ def: { starred: true }, limit: 5 });
    expect(params.viewId).toBeUndefined();
  });

  /// A panel inside Settings must not repaint the mail list behind it.
  it('shows its rows to nobody but itself', async () => {
    harness.daemonCall.mockResolvedValue({ available: true, rows: [row(1)], total: 1 });
    await useViewStore.getState().previewDef({ starred: true });
    expect(useSearchStore.getState().searchActive).toBe(false);
    expect(useViewStore.getState().activeViewId).toBeNull();
  });

  /// Zero is a claim about the mail. An index that could not answer has made
  /// no claim at all.
  it('reports that the index could not answer rather than no matches', async () => {
    harness.daemonCall.mockResolvedValue({ available: false, reason: 'building' });
    const reply = await useViewStore.getState().previewDef({});
    expect(reply).toMatchObject({ available: false, reason: 'building', total: 0 });
  });

  /// Preview runs on its own generation: a keystroke in Settings must not
  /// cancel the view somebody has open on the mail screen.
  it('does not cancel a view that is being opened', async () => {
    useViewStore.setState({ views: [MINE] });
    harness.daemonCall.mockResolvedValue({ available: true, rows: [row(2)], total: 1 });
    const opening = useViewStore.getState().openView(MINE);
    await useViewStore.getState().previewDef({ starred: true });
    expect(await opening).toBe(true);
    expect(useViewStore.getState().activeViewId).toBe('v1');
  });
});

describe('effectiveViewConfig', () => {
  it('resolves override, then saved definition, then the global list mode', () => {
    const view = { id: 'v1', def: { group: 'sender', showTimeline: true } };
    const stamp = viewPresentationStamp(view.def);
    expect(effectiveViewConfig(view, { emailListView: 'list', viewOverrides: {} }))
      .toEqual({ listView: 'explorer', grouping: 'sender', timeline: true, overridden: false });
    expect(effectiveViewConfig(view, { emailListView: 'list', viewOverrides: { v1: { stamp, listView: 'list', timeline: false } } }))
      .toEqual({ listView: 'list', grouping: 'sender', timeline: false, overridden: true });
    expect(effectiveViewConfig(view, { emailListView: 'list', viewOverrides: { v1: { stamp: 'old', listView: 'list' } } }).overridden).toBe(false);
    expect(effectiveViewConfig({ id: 'v2', def: {} }, { emailListView: 'explorer', viewOverrides: {} }).listView).toBe('explorer');
  });
});

// "Reset view" shows when the view looks different from how it was saved,
// not when some choice was ever clicked: picking the saved layout again is
// not a change.
describe('Reset view is honest', () => {
  const view = { id: 'v1', def: { group: 'sender', showTimeline: true } };
  const stamp = viewPresentationStamp(view.def);

  it('is not overridden when every override equals the saved layout', () => {
    const settings = { emailListView: 'list', viewOverrides: { v1: { stamp, listView: 'explorer', grouping: 'sender', timeline: true } } };
    expect(effectiveViewConfig(view, settings).overridden).toBe(false);
  });

  // A view saved with no grouping follows the app's list mode: an override
  // equal to that mode is no change either.
  it('compares against the global list mode a view without grouping follows', () => {
    const plain = { id: 'v2', def: {} };
    const settings = { emailListView: 'explorer', viewOverrides: { v2: { stamp: viewPresentationStamp({}), listView: 'explorer' } } };
    expect(effectiveViewConfig(plain, settings).overridden).toBe(false);
    expect(effectiveViewConfig(plain, { ...settings, emailListView: 'list' }).overridden).toBe(true);
  });

  it('drops a choice set back to the saved layout, and the entry with it', () => {
    useSettingsStore.setState({ viewOverrides: {} });
    const defaults = viewDefaults(view, { emailListView: 'list' });
    const { setViewOverride } = useSettingsStore.getState();
    setViewOverride('v1', stamp, { listView: 'list' }, defaults);
    setViewOverride('v1', stamp, { timeline: false }, defaults);
    expect(useSettingsStore.getState().viewOverrides.v1).toEqual({ stamp, listView: 'list', timeline: false });
    setViewOverride('v1', stamp, { listView: 'explorer' }, defaults);
    expect(useSettingsStore.getState().viewOverrides.v1).toEqual({ stamp, timeline: false });
    setViewOverride('v1', stamp, { timeline: true }, defaults);
    expect(useSettingsStore.getState().viewOverrides.v1).toBeUndefined();
  });
});

describe('mail the views hold, hidden from the mailbox lists', () => {
  const hiddenCalls = () => harness.daemonCall.mock.calls.filter(([method]) => method === 'views.hidden_members');
  const HELD = { available: true, members: { 'acct-1': { INBOX: { uids: [4, 9], unread: 1 } } } };
  const fill = () => useViewHideStore.getState().setMembers(HELD);

  it('asks nothing and knows nothing while the setting is off', async () => {
    fill();
    await refreshHiddenMembers();
    expect(hiddenCalls()).toHaveLength(0);
    expect(useViewHideStore.getState().keys).toBeNull();
  });

  it('asks the daemon for every account and keeps what it answers', async () => {
    harness.daemonCall.mockImplementation(method => Promise.resolve(method === 'views.hidden_members' ? HELD : {}));
    useSettingsStore.setState({ hideViewMail: true });
    await refreshHiddenMembers();
    expect(harness.daemonCall).toHaveBeenCalledWith('views.hidden_members', { accounts: [expect.objectContaining({ accountId: 'acct-1' })] });
    expect([...useViewHideStore.getState().keys]).toEqual(['acct-1|INBOX|4', 'acct-1|INBOX|9']);
    expect(useViewHideStore.getState().unreadByMailbox).toEqual({ 'acct-1|INBOX': 1 });
  });

  it('an index that cannot answer means unknown, so everything shows', async () => {
    fill();
    harness.daemonCall.mockImplementation(method => Promise.resolve(method === 'views.hidden_members' ? { available: false, members: {} } : {}));
    useSettingsStore.setState({ hideViewMail: true });
    await refreshHiddenMembers();
    expect(useViewHideStore.getState().keys).toBeNull();
  });

  // A daemon restarting mid-session is not news about the mail: what the
  // views held a moment ago stays hidden instead of flooding the inbox.
  it('a daemon that throws keeps the last known membership', async () => {
    harness.daemonCall.mockImplementation(method => (method === 'views.hidden_members'
      ? Promise.reject(new Error('gone'))
      : Promise.resolve({})));
    useSettingsStore.setState({ hideViewMail: true });
    // Drain the ask the flip itself made, so the one below runs alone.
    await refreshHiddenMembers();
    fill();
    await refreshHiddenMembers();
    expect(hiddenCalls().length).toBeGreaterThan(0);
    expect([...useViewHideStore.getState().keys]).toEqual(['acct-1|INBOX|4', 'acct-1|INBOX|9']);
  });


  it('turning the setting on asks, turning it off forgets', async () => {
    harness.daemonCall.mockImplementation(method => Promise.resolve(method === 'views.hidden_members' ? HELD : {}));
    useSettingsStore.getState().setHideViewMail(true);
    expect(useSettingsStore.getState().hideViewMail).toBe(true);
    await vi.waitFor(() => expect(useViewHideStore.getState().keys?.size).toBe(2));
    expect(hiddenCalls()).toHaveLength(1);

    useSettingsStore.getState().setHideViewMail(false);
    expect(useViewHideStore.getState().keys).toBeNull();
    expect(hiddenCalls()).toHaveLength(1);
  });

  it('a reply that lands after the setting went off does not hide anything', async () => {
    let answer = null;
    harness.daemonCall.mockImplementation(method => (method === 'views.hidden_members'
      ? new Promise(resolve => { answer = resolve; })
      : Promise.resolve({})));
    // The flip on is the only ask: no second call queues a follow-up that
    // would clear on its own and hide a missing guard.
    useSettingsStore.setState({ hideViewMail: true });
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(1));
    useSettingsStore.setState({ hideViewMail: false });
    answer(HELD);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(hiddenCalls()).toHaveLength(1);
    expect(useViewHideStore.getState().keys).toBeNull();
  });

  it('one call at a time, and one more for every ask made during it', async () => {
    const answers = [];
    harness.daemonCall.mockImplementation(method => (method === 'views.hidden_members'
      ? new Promise(resolve => { answers.push(resolve); })
      : Promise.resolve({})));
    useSettingsStore.setState({ hideViewMail: true });
    const asks = [refreshHiddenMembers(), refreshHiddenMembers(), refreshHiddenMembers(), refreshHiddenMembers()];
    await Promise.resolve();
    expect(hiddenCalls()).toHaveLength(1);

    answers[0]({ available: true, members: {} });
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(2));
    answers[1](HELD);
    await Promise.all(asks);
    expect(hiddenCalls()).toHaveLength(2);
    expect(useViewHideStore.getState().keys.size).toBe(2);
  });

  it('a count that comes back refreshes the membership too', async () => {
    harness.daemonCall.mockImplementation(method => Promise.resolve(
      method === 'views.hidden_members' ? HELD : method === 'views.counts' ? { v1: 2 } : {}));
    useSettingsStore.setState({ hideViewMail: true });
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(1));
    await useViewStore.getState().refreshCounts();
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(2));
  });

  it('asks only about the views the person picked, and again when the pick changes', async () => {
    harness.daemonCall.mockImplementation(method => Promise.resolve(method === 'views.hidden_members' ? HELD : {}));
    useSettingsStore.setState({ hideViewMail: true, hideViewMailViews: ['v1'] });
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(1));
    expect(hiddenCalls()[0][1]).toEqual({ accounts: [expect.objectContaining({ accountId: 'acct-1' })], viewIds: ['v1'] });
    useSettingsStore.getState().setHideViewMailViews(['v1', 'v2']);
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(2));
    expect(hiddenCalls()[1][1].viewIds).toEqual(['v1', 'v2']);
  });

  it('sends each folder\'s own pick, and asks again when one changes', async () => {
    harness.daemonCall.mockImplementation(method => Promise.resolve(method === 'views.hidden_members' ? HELD : {}));
    useSettingsStore.setState({ hideViewMail: true, hideViewMailViews: ['v1'], hideViewMailByMailbox: { 'acct-1': { Work: ['v2'] } } });
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(1));
    expect(hiddenCalls()[0][1]).toEqual({
      accounts: [expect.objectContaining({ accountId: 'acct-1' })], viewIds: ['v1'],
      viewIdsByMailbox: { 'acct-1': { Work: ['v2'] } },
    });
    useSettingsStore.getState().setHideViewMailForMailbox('acct-1', 'INBOX', []);
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(2));
    expect(hiddenCalls()[1][1].viewIdsByMailbox).toEqual({ 'acct-1': { Work: ['v2'], INBOX: [] } });
  });

  it('an empty all-folders pick still asks when a folder picked views of its own', async () => {
    harness.daemonCall.mockImplementation(method => Promise.resolve(method === 'views.hidden_members' ? HELD : {}));
    useSettingsStore.setState({ hideViewMail: true, hideViewMailViews: [], hideViewMailByMailbox: { 'acct-1': { INBOX: ['v1'] } } });
    await refreshHiddenMembers();
    expect(hiddenCalls().length).toBeGreaterThan(0);
    expect(useViewHideStore.getState().keys?.size).toBe(2);
  });

  it('sends each account\'s own pick, and an account pick alone is enough to ask', async () => {
    harness.daemonCall.mockImplementation(method => Promise.resolve(method === 'views.hidden_members' ? HELD : {}));
    useSettingsStore.setState({ hideViewMail: true, hideViewMailViews: [], hideViewMailByAccount: { 'acct-1': ['v2'] } });
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(1));
    expect(hiddenCalls()[0][1]).toEqual({
      accounts: [expect.objectContaining({ accountId: 'acct-1' })], viewIds: [],
      viewIdsByAccount: { 'acct-1': ['v2'] },
    });
    expect(useViewHideStore.getState().keys?.size).toBe(2);
    useSettingsStore.getState().setHideViewMailForAccount('acct-1', ['v1']);
    await vi.waitFor(() => expect(hiddenCalls()).toHaveLength(2));
    expect(hiddenCalls()[1][1].viewIdsByAccount).toEqual({ 'acct-1': ['v1'] });
  });

  it('the picker\'s numbers: each view\'s mail per account and folder, or null when unknown', async () => {
    const MEMBERS = { v1: { 'acct-1': { INBOX: [1, 2] } } };
    harness.daemonCall.mockImplementation(method => Promise.resolve(
      method === 'views.picker_members' ? { available: true, members: MEMBERS } : {}));
    expect(await useViewStore.getState().loadPickerMembers()).toEqual(MEMBERS);
    expect(harness.daemonCall).toHaveBeenCalledWith('views.picker_members', { accounts: [expect.objectContaining({ accountId: 'acct-1' })] });
    harness.daemonCall.mockImplementation(method => Promise.resolve(
      method === 'views.picker_members' ? { available: false, members: {} } : {}));
    expect(await useViewStore.getState().loadPickerMembers()).toBeNull();
    harness.daemonCall.mockImplementation(() => Promise.reject(new Error('gone')));
    expect(await useViewStore.getState().loadPickerMembers()).toBeNull();
  });

  it('keeps the last known picker numbers for the next open; an unknown answer does not blank them', async () => {
    const MEMBERS = { v1: { 'acct-1': { INBOX: [4] } } };
    harness.daemonCall.mockImplementation(method => Promise.resolve(
      method === 'views.picker_members' ? { available: true, members: MEMBERS } : {}));
    await useViewStore.getState().loadPickerMembers();
    expect(useViewStore.getState().pickerMembers).toEqual(MEMBERS);
    harness.daemonCall.mockImplementation(method => Promise.resolve(
      method === 'views.picker_members' ? { available: false, members: {} } : {}));
    await useViewStore.getState().loadPickerMembers();
    expect(useViewStore.getState().pickerMembers).toEqual(MEMBERS);
  });

  it('folders that only hide nothing, over an empty pick, ask nothing', async () => {
    fill();
    useSettingsStore.setState({ hideViewMail: true, hideViewMailViews: [], hideViewMailByMailbox: { 'acct-1': { INBOX: [] } } });
    await refreshHiddenMembers();
    expect(hiddenCalls()).toHaveLength(0);
    expect(useViewHideStore.getState().keys).toBeNull();
  });

  it('an empty pick hides nothing and asks nothing', async () => {
    fill();
    useSettingsStore.setState({ hideViewMail: true, hideViewMailViews: [] });
    await refreshHiddenMembers();
    expect(hiddenCalls()).toHaveLength(0);
    expect(useViewHideStore.getState().keys).toBeNull();
  });

  it('the first count warms the picker numbers once, so the first open shows them at once', async () => {
    useViewStore.setState({ pickerMembers: null });
    const MEMBERS = { v1: { 'acct-1': { INBOX: [4] } } };
    harness.daemonCall.mockImplementation(method => Promise.resolve(method === 'views.counts' ? { v1: 2 }
      : method === 'views.picker_members' ? { available: true, members: MEMBERS } : {}));
    const pickerCalls = () => harness.daemonCall.mock.calls.filter(([method]) => method === 'views.picker_members');
    await useViewStore.getState().refreshCounts();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(useViewStore.getState().pickerMembers).toEqual(MEMBERS);
    await useViewStore.getState().refreshCounts();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(pickerCalls()).toHaveLength(1);
  });

  it('a count while the setting is off asks nothing about membership', async () => {
    harness.daemonCall.mockImplementation(method => Promise.resolve(method === 'views.counts' ? { v1: 2 } : {}));
    await useViewStore.getState().refreshCounts();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(hiddenCalls()).toHaveLength(0);
  });
});

/// The reader pane's builder: an email's distinctive words, added to a view
/// the person already has or made into a new one.
describe('the view builder', () => {
  /// `saveView` asks `views.save`, then `views.list`, then `views.counts`; one
  /// canned reply for all of them would hand the save's answer to the list.
  const daemon = (stored) => {
    harness.daemonCall.mockImplementation(async (method, params) => {
      if (method === 'views.list') return stored;
      if (method === 'views.save') return params.view;
      return {};
    });
  };
  const saved = () => harness.daemonCall.mock.calls.filter(([method]) => method === 'views.save').map(([, params]) => params.view);

  it('adds the words to a view as groups of their own and keeps its other filters', async () => {
    const view = { ...MINE, def: { query: 'quarterly report', starred: true, accounts: ['acct-1'] } };
    useViewStore.setState({ views: [view] });
    daemon([view]);
    const reply = await useViewStore.getState().addTermsToView('v1', ['invoice', 'acme']);
    expect(reply).toEqual({ ok: true, wasEmpty: false });
    expect(saved()).toEqual([{ ...view, def: { query: 'quarterly && report || invoice || acme', starred: true, accounts: ['acct-1'] } }]);
  });

  it('says when the view had no words before', async () => {
    const view = { ...MINE, def: { query: '  ', unread: true } };
    useViewStore.setState({ views: [view] });
    daemon([view]);
    const reply = await useViewStore.getState().addTermsToView('v1', ['invoice']);
    expect(reply).toEqual({ ok: true, wasEmpty: true });
    expect(saved()[0].def).toEqual({ query: 'invoice', unread: true });
  });

  it('reloads the views when this window has not seen the one asked for', async () => {
    useViewStore.setState({ views: [] });
    daemon([MINE]);
    const reply = await useViewStore.getState().addTermsToView('v1', ['acme']);
    expect(reply.ok).toBe(true);
    expect(harness.daemonCall.mock.calls[0][0]).toBe('views.list');
    expect(saved()[0].def.query).toBe('invoice || acme');
  });

  it('saves nothing when every word already stands alone in the view', async () => {
    const view = { ...MINE, def: { query: 'invoice || acme', starred: true } };
    useViewStore.setState({ views: [view] });
    daemon([view]);
    const reply = await useViewStore.getState().addTermsToView('v1', ['Invoice', 'acme']);
    expect(reply).toEqual({ ok: true, wasEmpty: false });
    expect(saved()).toEqual([]);
  });

  it('saves nothing for no words, and still says the view had none', async () => {
    const view = { ...MINE, def: { query: '  ', unread: true } };
    useViewStore.setState({ views: [view] });
    daemon([view]);
    const reply = await useViewStore.getState().addTermsToView('v1', ['', '  ']);
    expect(reply).toEqual({ ok: true, wasEmpty: true });
    expect(saved()).toEqual([]);
  });

  it('writes nothing for a view that is gone', async () => {
    useViewStore.setState({ views: [] });
    daemon([STARRED]);
    const reply = await useViewStore.getState().addTermsToView('v1', ['acme']);
    expect(reply).toEqual({ ok: false, reason: 'missing' });
    expect(saved()).toEqual([]);
  });

  it('tells an empty query from one with words', () => {
    expect(viewQueryIsEmpty({ def: {} })).toBe(true);
    expect(viewQueryIsEmpty({ def: { query: '   ' } })).toBe(true);
    expect(viewQueryIsEmpty({ def: { query: '|| &&' } })).toBe(true);
    expect(viewQueryIsEmpty(null)).toBe(true);
    expect(viewQueryIsEmpty({ def: { query: 'invoice' } })).toBe(false);
  });

  it('makes a view of the words, named after the first, in the email\'s account and folder', async () => {
    useViewStore.setState({ views: [STARRED] });
    daemon([STARRED]);
    const reply = await useViewStore.getState().createViewFromTerms(['invoice', 'net 30'], { accountId: 'acct-1', mailbox: 'INBOX' }, false);
    expect(reply.ok).toBe(true);
    const [view] = saved();
    expect(view).toMatchObject({
      name: 'invoice', builtin: null,
      def: { query: 'invoice || net 30', accounts: ['acct-1'], mailboxes: ['INBOX'] },
    });
    expect(typeof view.id).toBe('string');
    expect(view.id).not.toBe('');
  });

  it('leaves the folder open when none is given', async () => {
    daemon([]);
    await useViewStore.getState().createViewFromTerms(['', 'acme'], { accountId: 'acct-1' }, true);
    const [view] = saved();
    expect(view.name).toBe('acme');
    expect(view.def).toEqual({ query: 'acme', accounts: ['acct-1'], mailboxes: [] });
  });

  it('refuses a new view at the free cap, and writes nothing', async () => {
    const full = [STARRED, MINE, { ...MINE, id: 'v2' }, { ...MINE, id: 'v3' }];
    useViewStore.setState({ views: full });
    daemon(full);
    const reply = await useViewStore.getState().createViewFromTerms(['invoice'], { accountId: 'acct-1', mailbox: null }, false);
    expect(reply).toEqual({ ok: false, reason: 'limit' });
    expect(saved()).toEqual([]);
  });

  it('asks the daemon for an email\'s words where the email lives', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: true, keywords: [{ term: 'invoice', tf: 3, df: 2 }] });
    const reply = await useViewStore.getState().loadKeywords({ uid: 42, _accountId: 'acct-1', _mailbox: 'Archive' });
    expect(harness.daemonCall).toHaveBeenCalledWith('views.keywords', { accountId: 'acct-1', mailbox: 'Archive', uid: 42 });
    expect(reply.keywords[0].term).toBe('invoice');
  });

  it('places an unstamped email in the folder on screen', async () => {
    harness.mailState.activeMailbox = 'Work';
    harness.daemonCall.mockResolvedValueOnce({ available: true, keywords: [] });
    await useViewStore.getState().loadKeywords({ uid: 7 });
    expect(harness.daemonCall).toHaveBeenCalledWith('views.keywords', { accountId: 'acct-1', mailbox: 'Work', uid: 7 });
  });

  it('asks nothing for an email it cannot place', async () => {
    harness.mailState.activeMailbox = 'UNIFIED';
    const reply = await useViewStore.getState().loadKeywords({ uid: 7 });
    expect(reply).toEqual({ available: false, keywords: [] });
    expect(harness.daemonCall).not.toHaveBeenCalled();
  });

  it('lets a missing message fail out loud', async () => {
    harness.daemonCall.mockRejectedValueOnce(new Error('Email UID 9 not found'));
    await expect(useViewStore.getState().loadKeywords({ uid: 9, _accountId: 'acct-1', _mailbox: 'INBOX' })).rejects.toThrow('not found');
  });

  it('asks who and what a word finds across the person\'s accounts', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: true, total: 2, senders: [], subjects: [] });
    const reply = await useViewStore.getState().loadKeywordDetail('invoice');
    const [method, params] = harness.daemonCall.mock.calls[0];
    expect(method).toBe('views.keyword_detail');
    expect(params.term).toBe('invoice');
    expect(params.accounts.map(account => account.accountId)).toEqual(['acct-1']);
    expect(reply.total).toBe(2);
  });
});

describe('who a view takes mail from', () => {
  const daemon = (stored) => {
    harness.daemonCall.mockImplementation(async (method, params) => {
      if (method === 'views.list') return stored;
      if (method === 'views.save') return params.view;
      return {};
    });
  };
  const saved = () => harness.daemonCall.mock.calls.filter(([method]) => method === 'views.save').map(([, params]) => params.view);
  const BILLS = { ...MINE, id: 'bills', name: 'Bills', def: { query: 'invoice', senders: ['servico.lt'], excludeSenders: ['me@x.test'] } };

  it('names a message the way the index keys it', () => {
    expect(viewMessageKey({ messageId: '<abc@x.test>', uid: 4, _mailbox: 'INBOX' })).toBe('abc@x.test');
    expect(viewMessageKey({ messageId: '  <abc@x.test> ', uid: 4, _mailbox: 'INBOX' })).toBe('abc@x.test');
    expect(viewMessageKey({ uid: 4, vaultDir: 'Sent_Items', _mailbox: 'Sent Items' })).toBe('u:Sent_Items:4');
    expect(viewMessageKey({ uid: 4 })).toBeNull();
  });

  it('allows senders: lowercased, deduped, and no longer blocked', async () => {
    useViewStore.setState({ views: [BILLS] });
    daemon([BILLS]);
    const reply = await useViewStore.getState().addSendersToView('bills', ['Bills@Servico.lt', '@servico.lt', ' ', 'me@x.test']);
    expect(reply).toEqual({ ok: true });
    expect(saved()[0].def).toEqual({
      query: 'invoice', senders: ['servico.lt', 'bills@servico.lt', 'me@x.test'], excludeSenders: [],
    });
  });

  it('blocks senders: no longer allowed, every other filter kept', async () => {
    useViewStore.setState({ views: [BILLS] });
    daemon([BILLS]);
    await useViewStore.getState().blockSendersInView('bills', ['servico.lt', 'news@shop.test']);
    expect(saved()[0].def).toEqual({ query: 'invoice', senders: [], excludeSenders: ['me@x.test', 'servico.lt', 'news@shop.test'] });
  });

  it('takes a sender off both lists', async () => {
    useViewStore.setState({ views: [BILLS] });
    daemon([BILLS]);
    await useViewStore.getState().removeSendersFromView('bills', ['me@x.test', 'SERVICO.lt']);
    expect(saved()[0].def).toEqual({ query: 'invoice', senders: [], excludeSenders: [] });
  });

  it('blocks a receiver and lets it back, every other rule kept', async () => {
    useViewStore.setState({ views: [BILLS] });
    daemon([BILLS]);
    expect(await useViewStore.getState().setRecipientBlockedInView('bills', 'Tenant@X.test', true)).toEqual({ ok: true });
    expect(saved()[0].def).toEqual({ ...BILLS.def, excludeRecipients: ['tenant@x.test'] });
    const ruled = { ...BILLS, def: { ...BILLS.def, excludeRecipients: ['tenant@x.test', 'bob@x.test'] } };
    useViewStore.setState({ views: [ruled] });
    harness.daemonCall.mockClear();
    daemon([ruled]);
    await useViewStore.getState().setRecipientBlockedInView('bills', 'tenant@x.test', true);
    expect(saved()).toEqual([]);
    await useViewStore.getState().setRecipientBlockedInView('bills', 'tenant@x.test', false);
    expect(saved()[0].def).toEqual({ ...BILLS.def, excludeRecipients: ['bob@x.test'] });
  });

  it('takes in the account and folder of the email it is added from', async () => {
    const scoped = { ...BILLS, def: { ...BILLS.def, accounts: ['acct-1'], mailboxes: ['INBOX'] } };
    const from = { accountId: 'acct-2', mailbox: 'Work' };
    const wide = { accounts: ['acct-1', 'acct-2'], mailboxes: ['INBOX', 'Work'] };
    useViewStore.setState({ views: [scoped] });
    daemon([scoped]);
    // The sender already has its rule: the view still never read that account.
    await useViewStore.getState().addSendersToView('bills', ['servico.lt'], from);
    expect(saved()[0].def).toEqual({ ...scoped.def, ...wide });
    harness.daemonCall.mockClear();
    useViewStore.setState({ views: [scoped] });
    await useViewStore.getState().addTermsToView('bills', ['invoice'], from);
    expect(saved()[0].def).toEqual({ ...scoped.def, ...wide });
  });

  it('leaves a view of every account and folder that way', async () => {
    useViewStore.setState({ views: [BILLS] });
    daemon([BILLS]);
    await useViewStore.getState().addSendersToView('bills', ['a.test'], { accountId: 'acct-2', mailbox: 'Work' });
    expect(saved()[0].def.accounts).toBeUndefined();
    expect(saved()[0].def.mailboxes).toBeUndefined();
  });

  it('saves nothing when a rule is already as asked', async () => {
    useViewStore.setState({ views: [BILLS] });
    daemon([BILLS]);
    const reply = await useViewStore.getState().addSendersToView('bills', ['servico.lt']);
    expect(reply).toEqual({ ok: true });
    expect(saved()).toEqual([]);
  });

  it('hides every message the accounts sent, once, with one flag', async () => {
    useViewStore.setState({ views: [BILLS] });
    daemon([BILLS]);
    expect(await useViewStore.getState().hideOwnMailInView('bills')).toEqual({ ok: true });
    expect(saved()[0].def).toEqual({ ...BILLS.def, notFromMe: true });
    const hidden = { ...BILLS, def: { ...BILLS.def, notFromMe: true } };
    useViewStore.setState({ views: [hidden] });
    harness.daemonCall.mockClear();
    daemon([hidden]);
    await useViewStore.getState().hideOwnMailInView('bills');
    expect(saved()).toEqual([]);
  });

  it('forgets the messages kept out, and only those', async () => {
    const kept = { ...BILLS, def: { ...BILLS.def, excludeMessages: ['a@x.test', 'b@x.test'] } };
    useViewStore.setState({ views: [kept] });
    daemon([kept]);
    await useViewStore.getState().clearKeptOutMessages('bills');
    expect(saved()[0].def).toEqual({ ...BILLS.def, excludeMessages: [] });
  });

  it('keeps one message out of a view by its key, once', async () => {
    useViewStore.setState({ views: [BILLS] });
    daemon([BILLS]);
    const email = { messageId: '<lease@x.test>', uid: 9, _mailbox: 'INBOX' };
    expect(await useViewStore.getState().keepMessageOutOfView('bills', email)).toEqual({ ok: true });
    expect(saved()[0].def.excludeMessages).toEqual(['lease@x.test']);
    useViewStore.setState({ views: [{ ...BILLS, def: { ...BILLS.def, excludeMessages: ['lease@x.test'] } }] });
    harness.daemonCall.mockClear();
    daemon([BILLS]);
    await useViewStore.getState().keepMessageOutOfView('bills', email);
    expect(saved()).toEqual([]);
  });

  it('refuses a message it cannot key, and a view that is gone', async () => {
    useViewStore.setState({ views: [BILLS] });
    daemon([BILLS]);
    expect(await useViewStore.getState().keepMessageOutOfView('bills', { uid: 3 })).toEqual({ ok: false, reason: 'unkeyed' });
    expect(await useViewStore.getState().addSendersToView('nope', ['a.test'])).toEqual({ ok: false, reason: 'missing' });
    expect(await useViewStore.getState().blockSendersInView('nope', ['a.test'])).toEqual({ ok: false, reason: 'missing' });
    expect(saved()).toEqual([]);
  });

  it('makes a view of senders, named after the first word or else the first sender', async () => {
    daemon([]);
    await useViewStore.getState().createViewFromTerms([], { accountId: 'acct-1', senders: ['Servico.lt', 'servico.lt'] }, true);
    const [view] = saved();
    expect(view.name).toBe('servico.lt');
    expect(view.def).toEqual({ query: '', accounts: ['acct-1'], mailboxes: [], senders: ['servico.lt'] });
    harness.daemonCall.mockClear();
    daemon([]);
    await useViewStore.getState().createViewFromTerms(['utilities'], { accountId: 'acct-1', senders: ['servico.lt'] }, true);
    expect(saved()[0]).toMatchObject({ name: 'utilities', def: { query: 'utilities', senders: ['servico.lt'] } });
  });

  it('asks who sends what a view finds, over every account', async () => {
    harness.daemonCall.mockResolvedValueOnce({ available: true, senders: [{ address: 'a@x.test', name: '', count: 1, own: false }] });
    const reply = await useViewStore.getState().loadViewSenders({ query: 'invoice' });
    const [method, params] = harness.daemonCall.mock.calls[0];
    expect(method).toBe('views.senders');
    expect(params.def).toEqual({ query: 'invoice' });
    expect(params.accounts.map(account => account.accountId)).toEqual(['acct-1']);
    expect(reply.senders).toHaveLength(1);
  });
});

describe('the folders under an open view', () => {
  const SENT = { key: 'sent', role: 'sent', name: 'Sent Items', count: 2, targets: { 'acct-1': 'Sent Items' } };
  const INBOX = { key: 'inbox', role: 'inbox', name: 'INBOX', count: 5, targets: { 'acct-1': 'INBOX' } };
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  const daemon = (folders) => harness.daemonCall.mockImplementation(async (method, params) => {
    if (method === 'views.folders') return { available: true, folders: folders() };
    if (method === 'views.counts') return { 'builtin-starred': 7 };
    if (method === 'views.evaluate') {
      if (params.members) return { available: true, members: [{ accountId: 'acct-1', mailbox: 'Sent Items', uid: 9 }], total: 1 };
      return params.folder ? { available: true, rows: [row(9, { _mailbox: 'Sent Items' })], total: 2 } : { available: true, rows: [row(1)], total: 7 };
    }
    return {};
  });

  it('asks which folders the view finds mail in once it is open', async () => {
    daemon(() => [INBOX, SENT]);
    await useViewStore.getState().openView(STARRED);
    await settle();
    const asked = harness.daemonCall.mock.calls.filter(([method]) => method === 'views.folders');
    expect(asked.length).toBeGreaterThan(0);
    expect(asked[0][1]).toMatchObject({ viewId: STARRED.id });
    expect(asked[0][1].folder).toBeUndefined();
    expect(useViewStore.getState().viewFolders.map(f => f.key)).toEqual(['inbox', 'sent']);
    expect(useViewStore.getState().activeFolderKey).toBeNull();
  });

  it('narrows the view to a folder, and its badge stays the whole view', async () => {
    daemon(() => [INBOX, SENT]);
    await useViewStore.getState().openView(STARRED);
    await settle();
    await useViewStore.getState().openViewFolder('sent');
    const narrowed = harness.daemonCall.mock.calls.filter(([method, params]) => method === 'views.evaluate' && params.folder);
    expect(narrowed.at(-1)[1]).toMatchObject({ viewId: STARRED.id, folder: { 'acct-1': 'Sent Items' } });
    expect(useViewStore.getState().activeFolderKey).toBe('sent');
    expect(useSearchStore.getState().searchResults.map(email => email.uid)).toEqual([9]);
    expect(useViewStore.getState().counts['builtin-starred']).toBe(7);
    // The folder list itself is always the whole view's.
    expect(harness.daemonCall.mock.calls.filter(([method, params]) => method === 'views.folders' && params.folder)).toHaveLength(0);
  });

  it('selects every message of the folder, not of the whole view', async () => {
    daemon(() => [INBOX, SENT]);
    harness.mailState.setSelection = vi.fn();
    await useViewStore.getState().openView(STARRED);
    await settle();
    await useViewStore.getState().openViewFolder('sent');
    await useViewStore.getState().selectAllInView();
    const asked = harness.daemonCall.mock.calls.filter(([, params]) => params?.members);
    expect(asked.at(-1)[1]).toMatchObject({ folder: { 'acct-1': 'Sent Items' } });
  });

  it('a re-run keeps the folder, and asking for all of it shows all of it', async () => {
    daemon(() => [INBOX, SENT]);
    await useViewStore.getState().openView(STARRED);
    await settle();
    await useViewStore.getState().openViewFolder('sent');
    await useViewStore.getState().openView(STARRED.id);
    expect(useViewStore.getState().activeFolderKey).toBe('sent');
    expect(harness.daemonCall.mock.calls.filter(([m]) => m === 'views.evaluate').at(-1)[1].folder).toEqual({ 'acct-1': 'Sent Items' });
    await useViewStore.getState().openView(STARRED, { folder: null });
    expect(useViewStore.getState().activeFolderKey).toBeNull();
    expect(useSearchStore.getState().searchResults.map(email => email.uid)).toEqual([1]);
    // Another view never inherits it.
    await useViewStore.getState().openViewFolder('sent');
    await useViewStore.getState().openView(MINE);
    expect(useViewStore.getState().activeFolderKey).toBeNull();
  });

  it('downloads the attachments of the folder the view is narrowed to', async () => {
    daemon(() => [INBOX, SENT]);
    await useViewStore.getState().openView(STARRED);
    await settle();
    await useViewStore.getState().openViewFolder('sent');
    const started = vi.fn(async () => ({}));
    const { startExportJob } = await import('../../services/attachmentExport');
    vi.mocked(startExportJob).mockImplementation(started);
    await useViewStore.getState().exportAttachments(STARRED.def, '/tmp/out', 'slot');
    expect(started).toHaveBeenCalledWith('views.export_attachments', 'slot',
      expect.objectContaining({ destDir: '/tmp/out', folder: { 'acct-1': 'Sent Items' } }));
  });

  it('drops a folder that empties, and leaves it for the whole view when it was open', async () => {
    let folders = [INBOX, SENT];
    daemon(() => folders);
    await useViewStore.getState().openView(STARRED);
    await settle();
    await useViewStore.getState().openViewFolder('sent');
    folders = [INBOX];
    await useViewStore.getState().refreshCounts();
    await settle();
    expect(useViewStore.getState().viewFolders.map(f => f.key)).toEqual(['inbox']);
    expect(useViewStore.getState().activeFolderKey).toBeNull();
    expect(useSearchStore.getState().searchResults.map(email => email.uid)).toEqual([1]);
  });

  it('keeps no folder of a view that was closed or replaced', async () => {
    let release;
    harness.daemonCall.mockImplementation(async (method, params) => {
      if (method === 'views.folders' && params.viewId === STARRED.id) {
        await new Promise(resolve => { release = resolve; });
        return { available: true, folders: [INBOX, SENT] };
      }
      if (method === 'views.folders') return { available: true, folders: [INBOX] };
      if (method === 'views.evaluate') return { available: true, rows: [], total: 0 };
      return {};
    });
    await useViewStore.getState().openView(STARRED);
    await settle();
    useViewStore.setState({ views: [STARRED, MINE] });
    await useViewStore.getState().openView(MINE);
    await settle();
    release?.();
    await settle();
    expect(useViewStore.getState().viewFolders.map(f => f.key)).toEqual(['inbox']);
    useViewStore.getState().closeView();
    expect(useViewStore.getState().viewFolders).toEqual([]);
  });
});


describe('a view answered from its last rows while the index opens', () => {
  it('shows the last rows and marks them stale until a run answers fresh', async () => {
    harness.daemonCall.mockImplementation(async (method) => {
      if (method === 'views.evaluate') return { available: true, stale: true, rows: [row(1)], total: 1 };
      return {};
    });
    expect(await useViewStore.getState().openView(MINE)).toBe(true);
    expect(useSearchStore.getState().searchResults.map(r => r.uid)).toEqual([1]);
    expect(useViewStore.getState().stale).toBe(true);
    expect(useViewStore.getState().unavailableReason).toBeNull();

    harness.daemonCall.mockImplementation(async (method) => {
      if (method === 'views.evaluate') return { available: true, rows: [row(1), row(2)], total: 2 };
      return {};
    });
    // Counts answered from the same old answers must not rerun it: that
    // would ask again in a loop while the index stays closed. The index
    // opening reruns it (ViewsReindexNotice).
    expect(useViewStore.getState().rerunUnanswered()).toBe(false);
    expect(await useViewStore.getState().openView('v1')).toBe(true);
    expect(useViewStore.getState().stale).toBe(false);
    expect(useSearchStore.getState().searchResults.map(r => r.uid)).toEqual([1, 2]);
  });
});
