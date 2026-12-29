// @vitest-environment jsdom
// The badge beside a view counts unread mail in every folder the view finds.
// The view opens at its Inbox, and the Unread filter used to sift those rows
// alone: "3" in the sidebar, "0 unread" in the list. Badge, filter and header
// are one query over one scope now.
import { beforeEach, expect, it, vi } from 'vitest';

const daemonCall = vi.hoisted(() => vi.fn());
vi.mock('../../services/daemonClient', () => ({ daemonCall, DaemonError: class DaemonError extends Error {} }));

const { useMailStore } = await import('../mailStore');
const { useSearchStore } = await import('../searchStore');
const { useViewStore, __resetViewCountsForTests } = await import('../viewStore');
const { isUnread } = await import('../../utils/emailParser');
const { selectionKey } = await import('../slices/unifiedHelpers');

const VIEW = { id: 'v1', name: 'Aruodas.lt', def: { query: 'aruodas' } };
const mail = (uid, mailbox, seen) => ({
  uid, _accountId: 'a', _mailbox: mailbox, subject: `m${uid}`, messageId: `<${uid}@x>`,
  date: new Date(Date.UTC(2026, 11, uid)).toISOString(), flags: seen ? ['\\Seen'] : [],
});
let held;
const views = () => useViewStore.getState();
const shown = () => useSearchStore.getState().searchResults;
const uids = () => shown().map(row => row.uid).sort();
const settled = () => vi.waitFor(() => expect(views().loading).toBe(false)).then(() => new Promise(r => setTimeout(r, 5)));

beforeEach(async () => {
  // Read and unread in the Inbox and in Archive; uid 5 is kept out of the view.
  held = [mail(1, 'INBOX', true), mail(2, 'INBOX', false), mail(3, 'Archive', false), mail(4, 'Archive', true)];
  daemonCall.mockReset().mockImplementation(async (method, p) => {
    const gone = p?.accounts?.[0]?.gone || {};
    const listed = held.filter(m => !gone[m._mailbox]?.includes(m.uid));
    const unread = listed.filter(isUnread);
    if (method === 'views.counts') return { v1: { total: listed.length, unread: unread.length } };
    if (method === 'views.folders') {
      return { available: true, folders: ['INBOX', 'Archive'].map(name => ({
        key: name === 'INBOX' ? 'inbox' : 'archive', role: name.toLowerCase(), name, targets: { a: name },
        count: listed.filter(m => m._mailbox === name).length, unread: unread.filter(m => m._mailbox === name).length,
      })) };
    }
    if (method === 'views.evaluate') {
      const rows = (p.onlyUnread ? unread : listed).filter(m => !p.folder || p.folder.a === m._mailbox).sort((a, b) => b.uid - a.uid);
      return { available: true, rows: rows.map(m => ({ ...m })), total: rows.length };
    }
    return {};
  });
  __resetViewCountsForTests();
  useMailStore.setState({ accounts: [{ id: 'a', email: 'me@x.test' }], activeAccountId: 'a', activeMailbox: 'INBOX',
    unreadOnly: false, unreadKeep: new Set(), selectedEmailId: null, deleteTombstones: new Set(), _cancelSelection: () => {} });
  useViewStore.setState({ views: [VIEW], counts: {}, unreadCounts: {}, activeViewId: null, activeFolderKey: null, viewFolders: [], unavailableReason: null, loading: false });
  await views().openView(VIEW, { inbox: true });
  await settled();
});

it('lists the unread mail of the whole view, as many as its badge', async () => {
  expect(uids()).toEqual([1, 2]);
  useMailStore.getState().toggleUnreadOnly();
  await settled();
  expect(uids()).toEqual([2, 3]);
  expect(views().unreadCounts.v1).toBe(2);
  expect(views().foundTotal).toBe(2);
  // The list spans the view, so it is not titled after its Inbox.
  expect(views().activeFolderKey).toBeNull();

  useMailStore.getState().toggleUnreadOnly();
  await settled();
  expect(views().activeFolderKey).toBe('inbox');
  expect(uids()).toEqual([1, 2]);
});

it('stays with the badge when a message is read, and keeps the row on screen', async () => {
  useMailStore.getState().toggleUnreadOnly();
  await settled();
  held = held.map(m => (m.uid === 3 ? { ...m, flags: ['\\Seen'] } : m));
  useMailStore.getState().keepVisibleWhileUnreadFiltered([selectionKey(held[2], useMailStore.getState())]);
  useSearchStore.setState({ searchResults: shown().map(m => (m.uid === 3 ? { ...m, flags: ['\\Seen'] } : m)) });
  await views().refreshCounts();
  await settled();
  expect(views().unreadCounts.v1).toBe(1);
  expect(shown().filter(isUnread).map(m => m.uid)).toEqual([2]);
  expect(uids()).toContain(3);

  // Unread again, in a folder the list never showed before.
  held = held.map(m => (m.uid === 4 ? { ...m, flags: [] } : m));
  await views().refreshCounts();
  await settled();
  expect(views().unreadCounts.v1).toBe(2);
  expect(shown().filter(isUnread).map(m => m.uid).sort()).toEqual([2, 4]);
});

it('keeps a folder the user picked, and filters that', async () => {
  await views().openViewFolder('archive');
  await settled();
  useMailStore.getState().toggleUnreadOnly();
  await settled();
  expect(views().activeFolderKey).toBe('archive');
  expect(uids()).toEqual([3]);
});

it('opens a view with the filter already on at all of its unread mail', async () => {
  views().closeView();
  useMailStore.getState().toggleUnreadOnly();
  await views().openView(VIEW, { inbox: true });
  await settled();
  expect(uids()).toEqual([2, 3]);
  expect(views().activeFolderKey).toBeNull();
});

/// Holds the next evaluate until `release(reply)`.
const holdRun = () => {
  const answer = daemonCall.getMockImplementation();
  let release;
  daemonCall.mockImplementation((method, p) => (method === 'views.evaluate'
    ? new Promise((resolve, reject) => { release = ok => (ok ? resolve(answer(method, p)) : reject(new Error('down'))); daemonCall.mockImplementation(answer); })
    : answer(method, p)));
  return () => release;
};

it('claims nothing until the unread run answers', async () => {
  const run = holdRun();
  useMailStore.getState().toggleUnreadOnly();
  expect(views().refiltering).toBe(true);
  expect(views().activeFolderKey).toBe('inbox');
  run()(true);
  await settled();
  expect(views().refiltering).toBe(false);
  expect(views().activeFolderKey).toBeNull();
  expect(uids()).toEqual([2, 3]);
});

it('stays on its folder when the unread run fails, and the next one widens it', async () => {
  const run = holdRun();
  useMailStore.getState().toggleUnreadOnly();
  run()(false);
  await settled();
  expect(views().refiltering).toBe(false);
  expect(views().activeFolderKey).toBe('inbox');
  await views().refreshOpenView();
  expect(views().activeFolderKey).toBeNull();
  expect(uids()).toEqual([2, 3]);
});

it('counts a deleted message no more, though the vault still holds it', async () => {
  useMailStore.getState().toggleUnreadOnly();
  await settled();
  useMailStore.setState({ deleteTombstones: new Set(['a|Archive|3', 'b|INBOX|2']) });
  await views().refreshCounts();
  await settled();
  expect([views().unreadCounts.v1, views().foundTotal, uids()]).toEqual([1, 1, [2]]);
});

it('keeps a message in its place when it is read', async () => {
  useMailStore.getState().toggleUnreadOnly();
  await settled();
  const before = shown().map(m => m.uid);
  const first = shown()[0];
  useMailStore.getState().keepVisibleWhileUnreadFiltered([selectionKey(first, useMailStore.getState())]);
  held = held.map(m => (m.uid === first.uid ? { ...m, flags: ['\\Seen'] } : m));
  await views().refreshOpenView();
  expect(shown().map(m => m.uid)).toEqual(before);
});

it('stays on the whole view the user opened when its count moves', async () => {
  await views().openView(VIEW, { folder: null });
  await settled();
  expect(views().activeFolderKey).toBeNull();
  held = [...held, mail(6, 'INBOX', false)];
  await views().refreshCounts();
  await settled();
  expect(views().activeFolderKey).toBeNull();
  expect(uids()).toEqual([1, 2, 3, 4, 6]);
});

it('leaves nothing waiting when the view closes mid-run', async () => {
  holdRun();
  useMailStore.getState().toggleUnreadOnly();
  expect(views().refiltering).toBe(true);
  views().closeView();
  expect(views().refiltering).toBe(false);
});

it('keeps the Inbox a view opens at when the filter goes on while its folders are asked for', async () => {
  views().closeView();
  // The badge claims nothing past the Inbox, or the view would not open there.
  useViewStore.setState({ unreadCounts: {} });
  const answer = daemonCall.getMockImplementation();
  let folders;
  daemonCall.mockImplementation((method, p) => (method === 'views.folders'
    ? new Promise(resolve => { folders = () => resolve(answer(method, p)); })
    : answer(method, p)));
  const opened = views().openView(VIEW, { inbox: true });
  useMailStore.getState().toggleUnreadOnly();
  daemonCall.mockImplementation(answer);
  folders();
  await opened;
  await settled();
  expect(uids()).toEqual([2, 3]);
  expect(views().activeFolderKey).toBeNull();
  expect(views().viewFolders.map(f => f.key)).toEqual(['inbox', 'archive']);

  useMailStore.getState().toggleUnreadOnly();
  await settled();
  expect(views().activeFolderKey).toBe('inbox');
  expect(uids()).toEqual([1, 2]);
});

it('opens at the whole view when the badge counts unread mail past the Inbox', async () => {
  views().closeView();
  await views().refreshCounts();
  await views().openView(VIEW, { inbox: true });
  await settled();
  expect(views().activeFolderKey).toBeNull();
  expect(uids()).toEqual([1, 2, 3, 4]);
  expect(shown().filter(isUnread)).toHaveLength(views().unreadCounts.v1);

  // All of it read: the view opens at its Inbox again.
  held = held.map(m => ({ ...m, flags: ['\\Seen'] }));
  await views().refreshCounts();
  views().closeView();
  await views().openView(VIEW, { inbox: true });
  await settled();
  expect(views().activeFolderKey).toBe('inbox');
});

it('opens at the Inbox when another folder only repeats its unread mail', async () => {
  views().closeView();
  // Gmail: the unread Inbox mail is in All Mail too, and the badge counts it once.
  useViewStore.setState({ unreadCounts: { v1: 1 } });
  await views().openView(VIEW, { inbox: true });
  await settled();
  expect(views().activeFolderKey).toBe('inbox');
});

it('shows a message as read once it was read on another device, without the filter', async () => {
  await views().refreshCounts();
  await settled();
  const shownFlags = () => shown().find(m => m.uid === 2).flags;
  expect(shownFlags()).toEqual([]);
  held = held.map(m => (m.uid === 2 ? { ...m, flags: ['\\Seen'] } : m));
  await views().refreshCounts();
  await settled();
  expect(shownFlags()).toEqual(['\\Seen']);
});
