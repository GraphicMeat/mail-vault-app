// @vitest-environment jsdom
// A view listed its newest 500 messages and no more, under a total nothing on
// screen could reach ("415 of 445 loaded"), and after a delete it kept that
// total while the deleted messages' copies in other folders took their place.
import { beforeEach, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

const daemonCall = vi.hoisted(() => vi.fn());
vi.mock('../../services/daemonClient', () => ({ daemonCall, DaemonError: class DaemonError extends Error {} }));

const { useMailStore } = await import('../mailStore');
const { useSearchStore } = await import('../searchStore');
const { useViewStore, otherCopies, __resetViewCountsForTests } = await import('../viewStore');
const { useViewTotal } = await import('../../hooks/useViewTotal');
const { vaultTails } = await import('../../services/vaultWrites');
const { pruneSearchResults } = await import('../../services/workflows/messageMutations');

const VIEW = { id: 'v1', name: 'GitHub', def: { query: 'github' } };
const row = uid => ({
  uid, _accountId: 'a', _mailbox: 'INBOX', subject: `m${uid}`, messageId: `<${uid}@x>`, date: new Date(Date.UTC(2026, 0, 1) + uid * 60_000).toISOString(), flags: [],
});
let held;
const views = () => useViewStore.getState();
const uids = () => useSearchStore.getState().searchResults.map(r => r.uid);
const asked = () => daemonCall.mock.calls.filter(([method]) => method === 'views.evaluate').map(([, p]) => p);
const header = () => renderHook(() => useViewTotal()).result.current;

beforeEach(async () => {
  held = Array.from({ length: 1234 }, (_, i) => row(1234 - i));
  daemonCall.mockReset().mockImplementation(async (method, p) => {
    const gone = new Set(p?.accounts?.[0]?.gone?.INBOX || []);
    const listed = held.filter(r => !gone.has(r.uid));
    if (method === 'views.counts') return { v1: listed.length };
    if (method === 'views.folders') return { available: true, folders: [] };
    if (method !== 'views.evaluate') return {};
    const from = p.cursor?.[0] ?? 0;
    // The daemon answers 2000 rows at most (query.rs MAX_LIMIT), however many it is asked for.
    const to = from + Math.min(p.limit ?? 500, 2000);
    return { available: true, rows: listed.slice(from, to), total: listed.length, cursor: to < listed.length ? [to] : null };
  });
  __resetViewCountsForTests();
  useMailStore.setState({ accounts: [{ id: 'a', email: 'me@x.test' }], activeAccountId: 'a', activeMailbox: 'INBOX',
    unreadOnly: false, unreadKeep: new Set(), selectedEmailId: null, deleteTombstones: new Set(), _cancelSelection: () => {} });
  useViewStore.setState({ views: [VIEW], counts: {}, unreadCounts: {}, activeViewId: null, activeFolderKey: null, viewFolders: [], unavailableReason: null, loading: false });
  await views().openView(VIEW);
});

it('lists every message, a page at a time, and then has no total beside its rows', async () => {
  expect([uids().length, header()]).toEqual([500, 1234]);
  expect(await views().loadMore()).toBe(true);
  expect([uids().length, header()]).toEqual([1000, 1234]);
  await views().loadMore();
  expect(uids()).toEqual(held.map(r => r.uid));
  expect(header()).toBeUndefined();
  expect(await views().loadMore()).toBe(false);
});

it('asks for one page at a time, and drops it when the view was run again', async () => {
  const [first, second] = [views().loadMore(), views().loadMore()];
  const again = views().refreshOpenView();
  expect([await first, await second, await again]).toEqual([false, false, true]);
  expect(uids()).toHaveLength(500);
  expect(views().loadingMore).toBe(false);
});

it('runs again as far down as it was scrolled', async () => {
  await views().loadMore();
  await views().refreshOpenView();
  expect(asked().at(-1).limit).toBe(1000);
  expect(uids()).toHaveLength(1000);
  await views().loadMore();
  expect(uids()).toHaveLength(1234);
});

it('keeps every row when it runs again past what the daemon answers at once', async () => {
  held = Array.from({ length: 5000 }, (_, i) => row(5000 - i));
  await views().openView(VIEW);
  while (uids().length < 3500) await views().loadMore();
  held.unshift(row(5001));
  expect(await views().refreshOpenView()).toBe(true);
  expect(uids()).toEqual(held.slice(0, 3500).map(r => r.uid));
  await views().loadMore();
  expect(uids()).toEqual(held.slice(0, 4000).map(r => r.uid));
});

it('keeps the rows it has when a page of the run fails', async () => {
  held = Array.from({ length: 5000 }, (_, i) => row(5000 - i));
  await views().openView(VIEW);
  while (uids().length < 3500) await views().loadMore();
  const answer = daemonCall.getMockImplementation();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  daemonCall.mockImplementation(async (method, p) => {
    if (method === 'views.evaluate' && p.cursor) throw new Error('down');
    return answer(method, p);
  });
  expect(await views().refreshOpenView()).toBe(false);
  expect(uids()).toHaveLength(3500);
});

it('knows a page\'s field values before its rows are grouped by them', async () => {
  const byField = { ...VIEW, def: { query: 'github', group: 'field:f1' } };
  useViewStore.setState({ views: [byField] });
  const answer = daemonCall.getMockImplementation();
  const asks = [];
  let hold = null;
  daemonCall.mockImplementation(async (method, p) => {
    if (method !== 'fields.values') return answer(method, p);
    asks.push([p.items.length, uids().length]);
    await hold;
    return { values: p.items.map(() => ({ f1: 'x' })) };
  });
  await views().openView(byField);
  await views().loadMore();
  // Asked for with the first 500 rows still the only ones on screen.
  expect(asks.at(-1)).toEqual([500, 500]);
  expect(uids()).toHaveLength(1000);
  // Run again while the values are on their way: that page is dropped.
  let go;
  hold = new Promise(resolve => { go = resolve; });
  const more = views().loadMore();
  await vi.waitFor(() => expect(asks.at(-1)).toEqual([234, 1000]));
  views().closeView();
  go();
  expect(await more).toBe(false);
  expect([uids().length, views().loadingMore]).toEqual([0, false]);
});

it('counts a deleted message off at once, listed or not', async () => {
  // Select all names messages past the rows too.
  const doomed = held.slice(0, 700).map(({ uid }) => ({ accountId: 'a', mailbox: 'INBOX', uid }));
  await pruneSearchResults(doomed);
  await vi.waitFor(() => expect([uids().length, views().foundTotal]).toEqual([0, 534]));
});

it('counts a message once however many of its copies go', async () => {
  const at = (mailbox, uid, messageId) => ({ accountId: 'a', mailbox, uid, messageId });
  await pruneSearchResults([
    // Listed, with its copy in All Mail; not listed, two copies; not listed, no Message-ID.
    at('INBOX', 1234, '<1234@x>'), at('All Mail', 9, '1234@x'),
    at('INBOX', 5, '<5@x>'), at('All Mail', 10, '<5@x>'), at('INBOX', 6, null),
  ]);
  await vi.waitFor(() => expect(views().foundTotal).toBe(1231));
});

it('has the daemon\'s own number again when the message it counted off is still in the view', async () => {
  // Its copy in another folder stands in for it: the view holds as many as before.
  daemonCall.mockImplementation((answer => async (method, p) => answer(method, { ...p, accounts: [] }))(daemonCall.getMockImplementation()));
  await vi.waitFor(() => expect(views().counts).toEqual({ v1: 1234 }));
  await pruneSearchResults([{ accountId: 'a', mailbox: 'INBOX', uid: 1234, messageId: '<1234@x>' }]);
  await vi.waitFor(() => expect(views().foundTotal).toBe(1233));
  await views().refreshCounts();
  await vi.waitFor(() => expect(views().foundTotal).toBe(1234));
  // Once: the next count of the same number runs nothing again.
  const runs = asked().length;
  await views().refreshCounts();
  expect(asked()).toHaveLength(runs);
});

it('names the copies a message has in other folders', async () => {
  daemonCall.mockResolvedValue({ copies: [{ accountId: 'a', mailbox: '[Gmail]/All Mail', uid: 9, messageId: '<1@x>', source: 'local', identityPending: true, copyOf: { mailbox: 'INBOX', uid: 1 } },
    { accountId: 'a', mailbox: 'Work', uid: 4, jmapId: 'e1', nativeIdentity: { uidValidity: 7 }, copyOf: { mailbox: 'INBOX', uid: 1 } }], unproved: 2 });
  const { rows, unproved } = await otherCopies([{ accountId: 'a', mailbox: 'INBOX', uid: 1 }]);
  expect(unproved).toBe(2);
  expect(rows).toEqual([
    expect.objectContaining({ _accountId: 'a', _mailbox: '[Gmail]/All Mail', uid: 9, messageId: '<1@x>', identityPending: true, copyOf: { mailbox: 'INBOX', uid: 1 } }),
    // What the copy was proved by goes with it: the delete is bound to it.
    expect.objectContaining({ uid: 4, _jmapId: 'e1', nativeIdentity: { uidValidity: 7 } }),
  ]);
  expect(daemonCall).toHaveBeenLastCalledWith('views.copies', expect.objectContaining({ messages: [{ accountId: 'a', mailbox: 'INBOX', uid: 1 }] }));
  daemonCall.mockRejectedValue(new Error('down'));
  expect(await otherCopies([{ accountId: 'a', mailbox: 'INBOX', uid: 1 }])).toEqual({ rows: [], unproved: 0, unchecked: true });
});

// The re-run answers from what the vault held when it was asked. A mark made
// here meanwhile was painted over by it, and nothing ran the view once more.
const flagsOf = uid => useSearchStore.getState().searchResults.find(r => r.uid === uid)?.flags;
const mark = uid => useSearchStore.setState(state => ({ searchResults: state.searchResults.map(r => (r.uid === uid ? { ...r, flags: ['\\Seen'] } : r)) }));

it('keeps a flag set while it runs again', async () => {
  const again = views().refreshOpenView();
  mark(1234);
  expect(await again).toBe(true);
  expect(flagsOf(1234)).toEqual(['\\Seen']);
  expect(flagsOf(1233)).toEqual([]);
});

it('runs again only after the flags set before it are in the vault', async () => {
  let written;
  vaultTails.set('a|INBOX', new Promise(done => { written = done; }));
  mark(1234);
  const again = views().refreshOpenView();
  const opened = views().openView(VIEW);
  await opened;
  expect(flagsOf(1234), 'opening a view does not wait').toEqual([]);
  held = held.map(r => (r.uid === 1234 ? { ...r, flags: ['\\Seen'] } : r));
  vaultTails.clear();
  written();
  await again;
  await vi.waitFor(() => expect(flagsOf(1234)).toEqual(['\\Seen']));
});
