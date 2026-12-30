// @vitest-environment jsdom
// A folder with folders under it lists them all on the desktop. On the phone the same tap went to the
// desktop's own loader, which found no password on the account and opened nothing.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useViewStore } from '../../stores/viewStore';
import { openFolder } from '../../services/workflows/loadSubtree';
// As the app starts: the desktop's actions first, then the phone's over them.
import '../../services/workflows/bindStoreActions';
import { connectPhone } from '../workspace';

const box = (path, more = {}) => ({ path, name: path.split('/').at(-1), delimiter: '/', specialUse: null, noselect: false, total: 0, unseen: 0, ...more });
const TREE = [box('INBOX'), box('Clients'), box('Clients/A'), box('Clients/B'), box('Clients/Closed', { noselect: true }), box('Other')];
let held;
let calls;
const upTo = (n, from = 0) => Array.from({ length: n }, (_, i) => from + n - i);

beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  held = {};
  calls = [];
  window.__TAURI__.core.invoke = async (command, args) => {
    calls.push([args?.method, args?.params]);
    if (args?.method === 'mobile.folders.list') return { folders: TREE };
    if (args?.method === 'mobile.messages.thread') return { rows: [] };
    if (args?.method === 'mobile.messages.page') {
      const { accountId, folder, cursor, limit } = args.params;
      const all = held[folder] || [];
      const rest = cursor ? all.filter((uid) => uid < cursor.uid) : all;
      const rows = rest.slice(0, limit);
      return { rows: rows.map((uid) => ({ accountId, folder, uid, dateMs: uid * 1000, subject: `${folder} ${uid}`, from: { name: 'S', address: 's@x.y' }, seen: true })),
        total: all.length, synced: true, nextCursor: rest.length > rows.length ? { uid: rows.at(-1) } : null };
    }
    return invoke(command, args);
  };
  phone.setState({ init: vi.fn() });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  await connectPhone();
});

const s = () => mail.getState();
const places = () => s().emails.map((e) => `${e._mailbox} ${e.uid}`);
beforeEach(async () => {
  held = { Clients: [3, 1], 'Clients/A': [4, 1], 'Clients/B': upTo(250), Other: [9] };
  await s().activateAccount(s().accounts[0].id, 'INBOX');
  calls.length = 0;
});
// A read that ends late can be overtaken by a refresh: the list is whole once nothing is on its way.
const open = async (path = 'Clients') => {
  await openFolder(s().activeAccountId, path);
  await vi.waitFor(() => expect(s().emails.length).toBeGreaterThan(0));
};

it('lists a folder with the folders under it, the same uid in two of them included', async () => {
  held['Clients/B'] = [2];
  await open();
  expect(s().activeMailbox).toBe('Clients');
  expect(s().mailboxScope).toEqual({ root: 'Clients', paths: ['Clients', 'Clients/A', 'Clients/B'] });
  expect(places()).toEqual(['Clients/A 4', 'Clients 3', 'Clients/B 2', 'Clients 1', 'Clients/A 1']);
  expect(s().sortedEmails).toHaveLength(5);
  expect(s()).toMatchObject({ totalEmails: 5, loading: false, hasMoreEmails: false });
});

it('pages past the first rows, and a refresh keeps what was read and takes out what is gone', async () => {
  await open();
  expect(s().emails).toHaveLength(104);
  await s().loadMoreEmails();
  await s().loadMoreEmails();
  expect(s().emails).toHaveLength(254);
  held['Clients/B'] = upTo(251).filter((uid) => uid !== 5);
  await s().loadEmails();
  expect(places()).toContain('Clients/B 251');
  expect(places()).toContain('Clients/B 1');
  expect(places()).not.toContain('Clients/B 5');
  expect(s().mailboxScope?.root).toBe('Clients');
});

it('asks for new mail in each of the folders, and names the account on screen once', async () => {
  await open();
  const asked = calls.filter(([method]) => method === 'mobile.sync.refresh').map(([, p]) => p.folder);
  expect(asked).toEqual(['Clients', 'Clients/A', 'Clients/B']);
  const shown = calls.filter(([method]) => method === 'mobile.app.state').at(-1)[1];
  expect(shown.accountId).toBe(s().activeAccountId);
  expect(shown).not.toHaveProperty('shownAccountIds');
});

it('leaves the branch when another folder opens', async () => {
  await open();
  await open('Other');
  expect(s().mailboxScope).toBeNull();
  expect(places()).toEqual(['Other 9']);
});

// ── Faults read in code 2026-12-30 ──
it('moves a folder, and asks for a delete for good, through the engine', async () => {
  const accountId = s().activeAccountId;
  const sent = () => calls.filter(([m]) => m?.startsWith('mobile.folders.') && m !== 'mobile.folders.list');
  await s().moveFolder('Clients/A', 'Other');
  await s().moveFolder('Clients/A', null);
  await s().deleteFolder('Other');
  await s().deleteFolder('Other', { permanent: true });
  expect(sent()).toEqual([
    ['mobile.folders.move', { accountId, path: 'Clients/A', parent: 'Other' }],
    ['mobile.folders.move', { accountId, path: 'Clients/A', parent: undefined }],
    ['mobile.folders.delete', { accountId, path: 'Other', permanent: undefined }],
    ['mobile.folders.delete', { accountId, path: 'Other', permanent: true }],
  ]);
});

it('offers a star and a read mark back, and only what changed', async () => {
  const kinds = () => calls.filter(([m]) => m === 'mobile.actions.apply').map(([, p]) => [p.kind, p.uids]);
  held.Other = [9, 8];
  await s().activateAccount(s().activeAccountId, 'Other');
  const [first] = s().emails;
  const { selectionKey } = await import('../../stores/slices/unifiedHelpers');
  await s().toggleFlagged(selectionKey(first, s()));
  expect(s().undo).toMatchObject({ labelKey: 'undo.starred', labelParams: { count: 1 }, canUndo: true });
  await s().runUndo();
  expect(kinds()).toEqual([['flag', [first.uid]], ['unflag', [first.uid]]]);
  // The reverse is no change of its own to undo.
  expect(s().undo).toBeNull();
  calls.length = 0;
  await s().markEmailReadStatus(selectionKey(first, s()), false);
  expect(s().undo).toMatchObject({ labelKey: 'undo.markedUnread' });
  await s().runUndo();
  expect(kinds()).toEqual([['unseen', [first.uid]], ['seen', [first.uid]]]);
  // Already read: nothing to take back.
  await s().markEmailReadStatus(selectionKey(first, s()), true);
  expect(s().undo).toBeNull();
});
