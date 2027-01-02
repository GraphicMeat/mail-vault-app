// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useSearchStore } from '../../stores/searchStore';
import { useSettingsStore as settings } from '../../stores/settingsStore';
import { useNotesStore } from '../../stores/notesStore';
import { useViewStore } from '../../stores/viewStore';
import { publishVisibleMail } from '../../utils/visibleMail';
import { connectPhone, reloadAccounts } from '../workspace';
import { daemonCall } from '../../services/daemonClient';

// The phone build ports these two modules (vite.mobile.config.js).
vi.mock('../../services/transport', () => import('../transport'));
vi.mock('../../services/daemonClient', () => import('../transport'));

const current = mail.getState;
const key = (uid, account = 'a1') => account + ':INBOX:' + uid;
const row = (uid, seen, accountId = 'a1') => ({
  accountId, uid, seen, dateMs: 10000 + uid * 100, subject: accountId + ' ' + uid,
});
let rows = [];
let release;
let fail;
let applied = [];
let noBody = null;
let gone = null;
let screens = [];
let searching = [];
// What a search and a view hold, when a test says.
let found = null;
// Holds the engine's answers to a method until released: `{ [method]: promise }`.
let stalled = {};

// Use the production phone bindings, including the native refresh that follows
// a delete. Only the engine controls which rows come back on the next page.
beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    if (command === 'daemon_rpc') {
      const { method, params } = args;
      if (['mobile.search.server', 'mobile.search.cancel'].includes(method)) searching.push([method.slice(14), params.searchId]);
      await stalled[method];
      if (method === 'mobile.message.body' && params.uid === 4) return {
        html: '<img src="cid:logo@x">', attachments: [{ section: '2', mime: 'image/png', contentId: '<logo@x>', size: 3 }],
      };
      if (method === 'mobile.message.body' && noBody) throw noBody;
      if (method === 'mobile.message.body' && params.uid === gone) return { gone: true };
      if (method === 'mobile.message.inlineImages') return { images: { 'logo@x': 'data:image/png;base64,UE5H' }, pending: {}, missing: [] };
      if (method === 'mobile.messages.page') {
        const page = rows.filter(r => params.folder === 'INBOX' && params.accountId === r.accountId);
        return { rows: page, total: page.length, nextCursor: null };
      }
      if (method === 'mobile.app.state') screens.push(params);
      if (found && (method === 'mobile.views.evaluate' || method.startsWith('mobile.search.')))
        return { available: true, rows: found, total: found.length, cursor: null };
      if (method === 'mobile.messages.thread') return { rows: rows.filter(r => r.uid === params.uid && params.folder === 'Sent').map(r => ({ ...r, folder: 'Sent' })) };
      if (method === 'mobile.actions.apply') applied.push([params.kind, params.folder, params.uids]);
      if (method === 'mobile.actions.apply' && ['delete', 'move'].includes(params.kind)) {
        if (fail === true || fail === params.accountId) return { skipped: params.uids };
        rows = rows.filter(r => params.accountId !== r.accountId || !params.uids.includes(r.uid));
        return { queued: params.uids.length, skipped: [] };
      }
      if (method === 'mobile.actions.apply' && params.kind === 'seen') {
        rows = rows.map(r => params.accountId === r.accountId && params.uids.includes(r.uid) ? { ...r, seen: true } : r);
        return { queued: params.uids.length, skipped: [] };
      }
    }
    return invoke(command, args);
  };
  useMobileStore.setState({ init: vi.fn(), appState: vi.fn() });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  await connectPhone();
});

beforeEach(async () => {
  fail = false;
  // Nothing of the test before still waits.
  await current().runUndo();
  current().clearUndo();
  applied = [];
  rows = [row(5, false), row(4, true), row(3, true), row(2, true), row(1, false)];
  settings.setState({ markAsReadMode: 'manual', afterDeleteSelect: 'next', afterDeleteSameAccount: false });
  await reloadAccounts();
  await current().selectEmail(key(3));
});
afterEach(() => {
  vi.useRealTimers();
  release?.();
  release = null;
  stalled = {};
});

it('marks the newly opened message read without clearing a selection made during the delay', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  settings.setState({ markAsReadMode: 'delay', markAsReadDelay: 2, afterDeleteSelect: 'nextUnread' });
  await current().deleteEmailFromServer(key(3));
  expect(current().selectedEmailId).toBe(key(1));
  expect(current().emails.find(e => e.uid === 1).seen).toBe(false);
  const selected = [key(2), key(4)];
  current().setSelection(selected, current().emails);
  await vi.advanceTimersByTimeAsync(2000);
  expect(current().emails.find(e => e.uid === 1).seen).toBe(true);
  expect(current().selectedEmailIds).toEqual(new Set(selected));
  await current().markSelectedAsRead();
  expect(current().selectedEmailIds.size).toBe(0);
});

it.each([
  ['none', null], ['next', 2], ['previous', 4], ['nextUnread', 1], ['previousUnread', 5],
])('opens the intended message after deletion with %s', async (mode, uid) => {
  settings.getState().setAfterDeleteSelect(mode);
  await current().deleteEmailFromServer(3, { accountId: 'a1', mailboxOverride: 'INBOX' });
  expect(current().selectedEmailId).toBe(uid ? key(uid) : null);
  expect(current().selectedEmail?.uid ?? null).toBe(uid);
  expect(current().emails.some(e => e.uid === 3)).toBe(false);
});

it.each([
  [true, key(1)], [false, key(3, 'g1')],
])('uses the same-account preference (%s) in a bulk delete with duplicate UIDs', async (same, next) => {
  rows.push({ ...row(3, false, 'g1'), dateMs: 10250 });
  await reloadAccounts();
  await current().selectEmail(key(3));
  settings.getState().setAfterDeleteSameAccount(same);
  current().setSelection([key(3), key(2)], current().emails);
  await current().deleteSelectedFromServer();
  expect(current().selectedEmailId).toBe(next);
  expect(current().emails).toContainEqual(expect.objectContaining({ _accountId: 'g1', uid: 3 }));
});

it('uses the filtered search order, skips removed rows and falls back at the edge', async () => {
  const shown = current().emails.filter(e => [3, 5].includes(e.uid));
  useSearchStore.getState().showRows(shown);
  release = publishVisibleMail({ ordered: shown });
  await current().deleteEmailFromServer(key(3));
  expect(current().selectedEmailId).toBe(key(5));
  expect(useSearchStore.getState().searchResults.map(row => row.uid)).toEqual([5]);
});

it('keeps the remaining thread open instead of switching to the neighbouring message', async () => {
  const emails = current().emails.filter(e => [1, 3].includes(e.uid));
  mail.setState({ selectedThread: { emails, lastEmail: emails[0] }, selectedEmail: null });
  await current().deleteEmailFromServer(key(3));
  expect(current().selectedThread?.emails.map(row => row.uid)).toEqual([1]);
  expect(current().selectedEmailId).toBe(key(1));
});

it('leaves the reader alone when another message is removed', async () => {
  await current().deleteEmailFromServer(key(2));
  expect(current().selectedEmailId).toBe(key(3));
});

// ── Undo ── A move gives a message a new uid in the other folder, so there is no way back from the
// engine's side: the change waits for the toast to end instead, with its rows already gone.
const uids = () => current().emails.map(e => e.uid);
const toastEnds = async () => { await vi.advanceTimersByTimeAsync(8000); };

it.each([
  ['delete', () => current().deleteEmailFromServer(key(2)), 'undo.deleted', { count: 1 }],
  ['move', () => current().moveEmails([key(2)], 'Work/Clients'), 'undo.moved', { count: 1, folder: 'Clients' }],
])('offers Undo for a %s, which never reaches the server if it is taken', async (kind, run, labelKey, labelParams) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await run();
  expect(uids()).toEqual([5, 4, 3, 1]);
  expect(current().totalEmails).toBe(4);
  expect(current().undo).toMatchObject({ canUndo: true, labelKey, labelParams });
  await current().runUndo();
  expect(uids()).toEqual([5, 4, 3, 2, 1]);
  await toastEnds();
  expect(applied).toEqual([]);

  await run();
  await toastEnds();
  expect(applied).toEqual([[kind, 'INBOX', [2]]]);
  expect(uids()).toEqual([5, 4, 3, 1]);
  expect(current().undo).toBeNull();
});

it('waits for the answer while the phone asks whether to undo', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await current().deleteEmailFromServer(key(2));
  mail.setState({ undoAsking: true });
  await toastEnds();
  expect(applied).toEqual([]);
  expect(current().undo).toMatchObject({ canUndo: true });
  mail.setState({ undoAsking: false });
  await vi.advanceTimersByTimeAsync(1000);
  expect(applied).toEqual([['delete', 'INBOX', [2]]]);
});

it('sends what waits when the next delete comes, the app is left or the account goes', async () => {
  await current().deleteEmailFromServer(key(2));
  await current().deleteEmailFromServer(key(1));
  expect(applied).toEqual([['delete', 'INBOX', [2]]]);
  expect(uids()).toEqual([5, 4, 3]);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(applied).toHaveLength(2));
  hidden.mockRestore();
  await current().deleteEmailFromServer(key(5));
  await current().removeAccount('nobody').catch(() => {});
  expect(applied).toHaveLength(3);
});

it('brings the message back and says so when the engine refuses the delete', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fail = true;
  mail.setState({ error: null });
  await current().deleteEmailFromServer(key(2));
  expect(uids()).not.toContain(2);
  await toastEnds();
  expect(uids()).toContain(2);
  expect(current().error).toBeTruthy();
});

it('deletes from Trash at once: nothing there can be taken back', async () => {
  mail.setState({ accountMailboxes: { ...current().accountMailboxes, a1: [{ path: 'INBOX', specialUse: '\\Trash' }] } });
  await current().deleteEmailFromServer(key(2));
  expect(applied).toEqual([['delete', 'INBOX', [2]]]);
  expect(current().undo).toBeNull();
});

// The reader swaps a `cid:` image for its part's bytes (replaceCidUrls), so they have to be there.
it('opens a message with the images its body embeds', async () => {
  await current().selectEmail(key(4));
  await vi.waitFor(() => expect(current().selectedEmail.attachments[0].content).toBe('UE5H'));
  expect(current().selectedEmail.uid).toBe(4);
});

// ── Open by place ── Insights, Notes to Self and Go to name a message by its account, folder and uid,
// in a folder that is not the one on screen.
it('opens a message by its place, in a folder that is not on screen', async () => {
  const at = { accountId: 'a1', mailbox: 'Sent', uid: 2 };
  await current().selectEmail(2, 'local-only', 'Sent', { ...at, header: at });
  expect(current().selectedEmail).toMatchObject({ uid: 2, _accountId: 'a1', _mailbox: 'Sent', subject: 'a1 2' });
  expect(current().loadingEmail).toBe(false);
  // Its reader acts on it though no list holds it.
  await current().markEmailReadStatus(current().selectedEmailId, true);
  expect(applied).toEqual([['seen', 'Sent', [2]]]);
});

it('opens a message of the open folder by its uid alone', async () => {
  await current().selectEmail(4, 'server', 'INBOX');
  expect(current().selectedEmailId).toBe(key(4));
  // A contact's mail and a notification (openNotificationTarget) name no folder.
  await current().selectEmail(5);
  expect(current().selectedEmailId).toBe(key(5));
});

// The reader shows `_bodyError` with Try again; without it a mail that never arrived read
// "No content", as an empty one does.
it('says a message could not be loaded, and loads it when asked again', async () => {
  noBody = { code: 'INTERNAL', message: 'TIMEOUT' };
  await current().selectEmail(key(5));
  noBody = null;
  expect(current().selectedEmail).toMatchObject({ uid: 5, _bodyError: 'The server took too long to answer. Try again.', _bodyGone: false });
  expect(current().loadingEmail).toBe(false);
  await current().selectEmail(key(5), 'server');
  expect(current().selectedEmail._bodyError).toBeUndefined();
});

it('says a message was removed elsewhere, with nothing to try again', async () => {
  gone = 5;
  await current().selectEmail(key(5));
  gone = null;
  expect(current().selectedEmail).toMatchObject({ uid: 5, _bodyGone: true });
  expect(current().selectedEmail._bodyError).toBeTruthy();
});

it('says so when the message a place names is gone', async () => {
  const at = { accountId: 'a1', mailbox: 'Sent', uid: 99 };
  await expect(current().selectEmail(99, 'server', 'Sent', { ...at, header: at })).rejects.toThrow();
});

it('sends both of two deletes made at the same moment', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await Promise.all([current().deleteEmailFromServer(key(1)), current().deleteEmailFromServer(key(2))]);
  await toastEnds();
  expect(applied.flatMap(([, , sent]) => sent).sort()).toEqual([1, 2]);
});

// A note is every copy of it, in Sent and in the Inbox, and no list need hold them: one delete, one Undo.
it('deletes every copy of a note, and Undo keeps them all', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const card = { key: 'n', accountId: 'a1', copies: [{ accountId: 'a1', mailbox: 'INBOX', uid: 2 }, { accountId: 'a1', mailbox: 'Sent', uid: 9 }] };
  const board = () => useNotesStore.setState({ isOpen: false, cards: [card], accounts: [{ accountId: 'a1', knownMailboxes: ['INBOX', 'Sent'] }] });
  board();
  await useNotesStore.getState().deleteCard(card);
  expect(useNotesStore.getState().cards).toEqual([]);
  expect(current().undo).toMatchObject({ canUndo: true, labelParams: { count: 2 } });
  await current().runUndo();
  await toastEnds();
  expect(applied).toEqual([]);

  board();
  await useNotesStore.getState().deleteCard(card);
  await toastEnds();
  expect(applied).toEqual([['delete', 'INBOX', [2]], ['delete', 'Sent', [9]]]);
});

// ── Nothing waits ── The row goes on the tap: not after the engine reads the list again, not after the
// delete before it is sent, not after the open message's body.
const stall = (method) => {
  let resolve;
  stalled[method] = new Promise((r) => { resolve = r; });
  return () => { delete stalled[method]; resolve(); };
};

it.each([
  ['delete', () => current().deleteEmailFromServer(key(2))],
  ['move', () => current().moveEmails([key(2)], 'Work/Clients')],
])('a %s takes the row off the list before the engine lists the folder again', async (_, run) => {
  const answer = stall('mobile.messages.page');
  const done = run();
  await new Promise(r => setTimeout(r));
  expect(uids()).toEqual([5, 4, 3, 1]);
  expect(current().totalEmails).toBe(4);
  answer();
  await done;
  expect(uids()).toEqual([5, 4, 3, 1]);
});

it('a second delete does not wait for the first to be sent, and neither row comes back', async () => {
  await current().deleteEmailFromServer(key(2));
  const answer = stall('mobile.actions.apply');
  const done = current().deleteEmailFromServer(key(1));
  await new Promise(r => setTimeout(r));
  expect(uids()).toEqual([5, 4, 3]);
  const seen = [];
  const stop = mail.subscribe(s => seen.push(...s.emails.map(e => e.uid)));
  answer();
  await done;
  await vi.waitFor(() => expect(applied).toEqual([['delete', 'INBOX', [2]]]));
  await new Promise(r => setTimeout(r, 20));
  stop();
  expect(seen).not.toContain(2);
  expect(seen).not.toContain(1);
  expect(uids()).toEqual([5, 4, 3]);
});

// The engine fills a row's snippet from its body, so the message still to be downloaded has none.
it.each([['First line'], [undefined]])('shows the message while its body loads (preview: %s), so its Delete is there', async (snippet) => {
  rows = rows.map(r => ({ ...r, snippet }));
  await reloadAccounts();
  const answer = stall('mobile.message.body');
  const opened = current().selectEmail(key(2));
  await vi.waitFor(() => expect(current().selectedEmail).toMatchObject({ uid: 2, text: snippet || '', _bodyLoading: true }));
  expect(current().loadingEmail).toBe(false);
  answer();
  await opened;
  expect(current().selectedEmail._bodyLoading).toBeUndefined();
});

// ── The list between two reads ── A refresh reads the first page again; until it answers, the list is
// what it was.
it('never empties the list when a second delete comes before the first has read it again', async () => {
  const sizes = [];
  const stop = mail.subscribe(s => sizes.push(s.emails.length));
  const answer = stall('mobile.messages.page');
  const first = current().deleteEmailFromServer(key(2));
  await new Promise(r => setTimeout(r));
  const second = current().deleteEmailFromServer(key(1));
  await new Promise(r => setTimeout(r));
  expect(uids()).toEqual([5, 4, 3]);
  expect(current().totalEmails).toBe(3);
  answer();
  await Promise.all([first, second]);
  stop();
  expect(Math.min(...sizes)).toBe(3);
  expect(uids()).toEqual([5, 4, 3]);
});

it('keeps the list when reading it again fails', async () => {
  stalled['mobile.messages.page'] = Promise.reject(new Error('disk'));
  stalled['mobile.messages.page'].catch(() => {});
  await current().deleteEmailFromServer(key(2));
  await current().markEmailReadStatus(key(1), true);
  expect(uids()).toEqual([5, 4, 3, 1]);
  await current().deleteEmailFromServer(key(1));
  expect(uids()).toEqual([5, 4, 3]);
});

it('drops an older page asked for before the list was read again', async () => {
  const answer = stall('mobile.messages.page');
  const read = current().loadEmails();
  const more = current().loadMoreEmails();
  rows = rows.filter(r => r.uid !== 5);
  answer();
  await Promise.all([read, more]);
  expect(uids()).toEqual([4, 3, 2, 1]);
  expect(current().loadingMore).toBe(false);
});

// ── What the reader shows ── A change made while the body is on its way stays.
it.each([
  ['its body arrives', null],
  ['its body fails', { code: 'INTERNAL', message: 'TIMEOUT' }],
])('keeps a star and a read mark made before %s', async (_, error) => {
  const answer = stall('mobile.message.body');
  const opened = current().selectEmail(key(1));
  await current().toggleFlagged(key(1));
  await current().markEmailReadStatus(key(1), true);
  noBody = error;
  await vi.waitFor(() => expect(current().selectedEmail._bodyLoading).toBe(true));
  expect(current().selectedEmail).toMatchObject({ flagged: true, seen: true });
  answer();
  await opened;
  noBody = null;
  expect(current().selectedEmail).toMatchObject({ uid: 1, flagged: true, seen: true });
  expect(current().selectedEmail.flags).toEqual(expect.arrayContaining(['\\Flagged', '\\Seen']));
});

// ── A search or a view run while the Undo toast shows ──
it('a search and a view leave out what waits for its Undo to end', async () => {
  found = [row(2, true), row(4, true)].map(r => ({ ...r, folder: 'INBOX' }));
  await current().deleteEmailFromServer(key(2));
  useSearchStore.setState({ searchQuery: 'a1' });
  await useSearchStore.getState().performSearch();
  expect(useSearchStore.getState().searchResults.map(r => r.uid)).toEqual([4]);
  const view = await daemonCall('views.evaluate', { viewId: 'v', accounts: [{ accountId: 'a1', address: 'a@x' }] });
  expect(view.rows.map(r => r.uid)).toEqual([4]);
  expect(view.total).toBe(1);
  const all = await daemonCall('views.evaluate', { viewId: 'v', accounts: [], members: true });
  expect(all.members.map(r => r.uid)).toEqual([4]);
  found = null;
});

it('a pause in typing stays out of the recent searches, and an emptied box finds nothing', async () => {
  found = [{ ...row(4, true), folder: 'INBOX' }];
  const recent = () => settings.getState().searchHistory;
  settings.setState({ searchHistory: [] });
  const store = useSearchStore.getState;
  store().setSearchQuery('a1');
  await store().performSearch({ recordHistory: false });
  await store().restartSearch();
  expect([store().searchResults.map(r => r.uid), recent()]).toEqual([[4], []]);
  await store().performSearch();
  expect(recent()).toEqual(['a1']);
  store().setSearchQuery('');
  await store().performSearch({ recordHistory: false });
  expect([store().searchActive, store().searchResults]).toEqual([false, []]);
  found = null;
});

it('Cancel or a new phrase ends the folder searches still running, and a finished one is left alone', async () => {
  found = [{ ...row(4, true), folder: 'INBOX' }];
  const store = useSearchStore.getState;
  stalled = { 'mobile.search.server': new Promise(done => { release = done; }) };
  searching = [];
  const started = async n => vi.waitFor(() => expect(new Set(searching.filter(([m]) => m === 'server').map(([, id]) => id)).size).toBe(n));
  const ids = () => [...new Set(searching.filter(([m]) => m === 'server').map(([, id]) => id))];
  const ended = () => searching.filter(([m]) => m === 'cancel').map(([, id]) => id);
  store().setSearchQuery('first');
  const runs = [store().performSearch()];
  await started(1);
  store().setSearchQuery('second');
  runs.push(store().performSearch());
  await started(2);
  expect(ended()).toEqual([ids()[0]]);
  store().clearSearch();
  expect(ended()).toEqual(ids());
  release();
  await Promise.all(runs);
  expect(store().searchActive).toBe(false);
  stalled = {};
  store().setSearchQuery('third');
  await store().performSearch();
  store().clearSearch();
  expect(ended()).toHaveLength(2);
  found = null;
});

it('a view\'s total drops with the deleted row, and Undo brings both back', async () => {
  found = [row(2, true), row(4, true)].map(r => ({ ...r, folder: 'INBOX' }));
  useViewStore.setState({ views: [{ id: 'v', def: {} }] });
  await useViewStore.getState().openView('v');
  // More of it than the page on screen: the header shows the total.
  useViewStore.setState({ foundTotal: 90, moreCursor: { date: 1, rowId: 1 } });
  await current().deleteEmailFromServer(key(2));
  expect([useSearchStore.getState().searchResults.map(r => r.uid), useViewStore.getState().foundTotal]).toEqual([[4], 89]);
  await current().runUndo();
  await vi.waitFor(() => expect(useSearchStore.getState().searchResults.map(r => r.uid).sort()).toEqual([2, 4]));
  expect(useViewStore.getState()).toMatchObject({ activeViewId: 'v', foundTotal: 2 });
  useViewStore.getState().closeView();
  found = null;
});

// The system suspends the app within seconds: what the engine must know goes first.
it('says the app was left once the delete is handed over, not after the list is read again', async () => {
  await current().deleteEmailFromServer(key(2));
  screens = [];
  const answer = stall('mobile.messages.page');
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  await new Promise(r => setTimeout(r, 20));
  expect(screens.map(p => p.foreground)).toEqual([false]);
  expect(applied).toEqual([['delete', 'INBOX', [2]]]);
  hidden.mockRestore();
  answer();
});

it('deletes in the other accounts when one of them no longer has its message', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  rows.push(row(3, false, 'g1'));
  await reloadAccounts();
  fail = 'a1';
  mail.setState({ error: null });
  current().setSelection([key(3), key(3, 'g1')], current().emails);
  await current().deleteSelectedFromServer();
  await toastEnds();
  expect(applied).toHaveLength(2);
  expect(current().sortedEmails.map(e => e._accountId + ':' + e.uid)).not.toContain('g1:3');
  expect(current().error).toBe('Some messages could not be changed');
});
