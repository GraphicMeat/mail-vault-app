// @vitest-environment jsdom
// A saved view listed the mails of one conversation as separate rows. Its answer now brings the
// rest of each conversation (`threadRows`): threaded with the rows, never listed or counted.
import { beforeEach, expect, it, vi } from 'vitest';

const daemonCall = vi.hoisted(() => vi.fn());
vi.mock('../../services/daemonClient', () => ({ daemonCall, DaemonError: class DaemonError extends Error {} }));

const { useMailStore } = await import('../mailStore');
const { useSearchStore } = await import('../searchStore');
const { searchedRows } = await import('../searchRows');
const { useViewStore, __resetViewCountsForTests } = await import('../viewStore');
const { emailKey } = await import('../slices/unifiedHelpers');
const { buildThreads, threadRowMembers, threadCustodyEmail } = await import('../../utils/emailParser');
const { groupByRecipient } = await import('../../utils/recipientGroups');

const VIEW = { id: 'v1', name: 'vmi.lt', def: { query: 'vmi' } };
const row = (mailbox, uid, id, references = [], extra = {}) => ({
  uid, _accountId: 'a', _mailbox: mailbox, subject: 'Audit', messageId: id, references, flags: ['\\Seen'],
  date: new Date(Date.UTC(2026, 0, uid)).toISOString(), from: { address: 'vida@vmi.lt' }, to: [{ address: 'me@x.test' }], ...extra,
});
const ask = row('INBOX', 1, '<ask@x>');
const mine = row('Sent', 2, '<mine@x>', ['<ask@x>'], { from: { address: 'me@x.test' }, to: [{ address: 'vida@vmi.lt' }] });
const answer = row('INBOX', 3, '<answer@x>', ['<ask@x>', '<mine@x>']);
const other = row('INBOX', 9, '<other@x>', [], { subject: 'Else' });
const elsewhere = row('Archive', 4, '<fwd@x>', ['<ask@x>'], { flags: [] });

const views = () => useViewStore.getState();
const found = () => useSearchStore.getState();
const ids = rows => rows.map(r => r.messageId).sort();
const threads = () => [...buildThreads(searchedRows(found())).values()];
let pages;

beforeEach(async () => {
  pages = [{ rows: [answer], threadRows: [ask, mine] }, { rows: [ask, other], threadRows: [answer, mine] }];
  daemonCall.mockReset().mockImplementation(async (method, p) => {
    if (method === 'views.counts') return { v1: 3 };
    if (method === 'views.folders') return { available: true, folders: [] };
    if (method !== 'views.evaluate') return {};
    const at = p.cursor?.[0] ?? 0;
    return { available: true, total: 3, cursor: at + 1 < pages.length ? [at + 1] : null, ...pages[at] };
  });
  __resetViewCountsForTests();
  useMailStore.setState({ accounts: [{ id: 'a', email: 'me@x.test' }], activeAccountId: 'a', activeMailbox: 'INBOX',
    unreadOnly: false, unreadKeep: new Set(), selectedEmailId: null, selectedEmailIds: new Set(), selectedEmailSnapshots: new Map(),
    deleteTombstones: new Set(), _cancelSelection: () => {} });
  useViewStore.setState({ views: [VIEW], counts: {}, unreadCounts: {}, activeViewId: null, activeFolderKey: null, viewFolders: [], unavailableReason: null, loading: false });
  await views().openView(VIEW);
});

it('threads a view\'s rows with the rest of their conversations and lists only its own', () => {
  expect(ids(found().searchResults)).toEqual(['<answer@x>']);
  expect(threads()).toHaveLength(1);
  expect(threads()[0].messageCount).toBe(3);
  expect(ids(threadRowMembers(threads()[0].emails))).toEqual(['<answer@x>']);
});

it('counts a message once a later page lists it as a row, not as context', async () => {
  await views().loadMore();
  expect(ids(found().searchResults)).toEqual(['<answer@x>', '<ask@x>', '<other@x>']);
  expect(ids(found().searchThreadRows)).toEqual(['<mine@x>']);
  await views().refreshOpenView();
  expect(ids(found().searchThreadRows)).toEqual(['<mine@x>']);
  // Two ticked mails of one thread are one conversation.
  useMailStore.getState().setSelection(['a:INBOX:1', 'a:INBOX:3'].map(String), found().searchResults);
  expect(useMailStore.getState().getSelectionSummary()).toEqual({ threads: 1, emails: 2 });
});

it('drops a deleted message from the threads and keeps it out', async () => {
  found().removeSearchResults?.([emailKey(mine)]);
  useMailStore.setState({ deleteTombstones: new Set([emailKey(mine)]) });
  await views().refreshOpenView();
  expect(ids(searchedRows(found()))).toEqual(['<answer@x>', '<ask@x>']);
});

it('leaves the threads behind for a search and a view that could not answer', async () => {
  daemonCall.mockResolvedValue({ available: false, reason: 'rebuilding' });
  await views().openView(VIEW);
  expect(found().searchThreadRows).toBeNull();
});

it('reads a thread\'s state from the view\'s own mail', () => {
  found().showRows([answer], [ask, elsewhere]);
  const [thread] = threads();
  expect(thread.unreadCount).toBe(0);
  expect(threadCustodyEmail(thread).messageId).toBe('<answer@x>');
  const { heads } = groupByRecipient([{ type: 'thread', thread }], {});
  expect([...heads.values()][0].address).toBe('me@x.test');
});
