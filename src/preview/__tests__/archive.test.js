// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';

// The phone build ports these two modules (vite.mobile.config.js).
vi.mock('../../services/transport', () => import('../transport'));
vi.mock('../../services/daemonClient', () => import('../transport'));

// The desktop's archive, unarchive and Delete everywhere workflows run on the phone as they are:
// each must end in the engine (mobile.archive.*, mobile.actions.apply), and the list must show
// what the engine's archive holds.
const LOCAL = 0xC0000000;
const at = { accountId: 'a1', folder: 'INBOX' };
const key = uid => `a1:INBOX:${uid}`;
const row = uid => ({ accountId: 'a1', uid, seen: true, dateMs: 10000 + (uid % 1000), subject: 's' + uid, fromName: 'Ann', fromAddress: 'ann@example.test' });
let owing = [], mail, workflow, canPutBack, isRowArchived, others = [], reloadAccounts, calls, rows, kept, failing, refuse;

beforeAll(async () => {
  vi.stubEnv('ARIA_PHONE', 'true');
  installMockEngine();
  rows = []; kept = []; calls = []; failing = [];
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    if (command !== 'daemon_rpc') return invoke(command, args);
    const { method, params } = args;
    const own = params?.accountId === 'a1' && params.folder === 'INBOX';
    if (method === 'mobile.messages.page') return { rows: own ? rows : [], total: own ? rows.length : 0, nextCursor: null };
    if (method === 'mobile.archive.list') return { uids: own ? kept : params.accountId === 'a3' && params.folder === 'INBOX' ? others : [] };
    if (method === 'mobile.archive.add') {
      calls.push([method, params]);
      const ok = params.uids.filter(u => !failing.includes(u) && !owing.includes(u));
      kept = [...new Set([...kept, ...ok])];
      return { archived: ok, queued: params.uids.filter(u => owing.includes(u)), failed: params.uids.filter(u => failing.includes(u)).map(uid => ({ uid, error: 'GONE' })) };
    }
    if (method === 'mobile.archive.remove') {
      calls.push([method, params]);
      if (refuse) throw { code: 'INTERNAL', message: 'deleted bin: full' };
      kept = kept.filter(u => !params.uids.includes(u));
      rows = rows.filter(r => r.uid < LOCAL || !params.uids.includes(r.uid));
      return { removed: params.uids.length };
    }
    if (method === 'mobile.actions.apply') {
      calls.push([method, params]);
      if (['delete', 'purge'].includes(params.kind)) rows = rows.filter(r => !params.uids.includes(r.uid));
      return { queued: 1, skipped: [] };
    }
    return invoke(command, args);
  };
  mail = (await import('../../stores/mailStore')).useMailStore;
  workflow = await import('../../services/workflows/messageMutations');
  ({ isRowArchived } = await import('../../utils/quickActionFacts'));
  ({ canPutBack } = await import('../../stores/slices/putBack'));
  (await import('../../mobile/store')).useMobileStore.setState({ init: vi.fn(), appState: vi.fn() });
  (await import('../../stores/viewStore')).useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  await import('../../services/workflows/bindStoreActions');
  const workspace = await import('../workspace');
  reloadAccounts = workspace.reloadAccounts;
  await workspace.connectPhone();
});
beforeEach(async () => {
  vi.stubEnv('ARIA_PHONE', 'true');
  kept = [2, LOCAL + 1];
  failing = [];
  owing = [];
  refuse = false;
  others = [];
  rows = [row(1), row(2), row(LOCAL + 1)];
  await reloadAccounts('a1');
  calls = [];
  mail.setState({ error: null, bulkSaveProgress: null });
});
afterEach(() => vi.unstubAllEnvs());

const shown = uid => mail.getState().sortedEmails.find(e => e.uid === uid);

it('shows what the archive holds: kept mail as archived, mail the server lost as the only copy', () => {
  const { archivedEmailIds } = mail.getState();
  expect(archivedEmailIds.has(key(2))).toBe(true);
  expect(archivedEmailIds.has(key(1))).toBe(false);
  expect(mail.getState().sortedEmails).toHaveLength(3);
  expect(shown(1).isArchived).toBeFalsy();
  expect(shown(2)).toMatchObject({ isArchived: true, source: 'server' });
  expect(shown(LOCAL + 1)).toMatchObject({ isArchived: true, source: 'local-only' });
});

it('Archive keeps the message through the engine', async () => {
  await workflow.saveEmailsLocally([shown(1)]);
  expect(calls).toEqual([['mobile.archive.add', { ...at, uids: [1] }]]);
  expect(shown(1).isArchived).toBe(true);
  expect(mail.getState().bulkSaveProgress).toMatchObject({ completed: 1, errors: 0, active: false });
});

// The phone's All Inboxes names a folder, not 'UNIFIED', and the message need not be the active
// account's: the open mail, its row and the other accounts' marks all follow.
const marks = () => [...mail.getState().archivedEmailIds].sort();
const opened = async uid => { await mail.getState().selectEmail(key(uid), null, null, null, shown(uid)); return mail.getState().selectedEmail; };
it.each(['a1', 'a3'])('marks a message archived and back in All Inboxes, with %s active', async active => {
  others = [7];
  await reloadAccounts(active);
  await mail.getState().setUnifiedInbox(true, null);
  const before = marks();
  expect(before).toContain('a3:INBOX:7');
  const email = await opened(1);
  await mail.getState().saveEmailsLocally([email]);
  expect(marks()).toEqual([...before, key(1)].sort());
  expect(shown(1).isArchived).toBe(true);
  expect(isRowArchived(mail.getState().selectedEmail, mail.getState())).toBe(true);
  const again = await opened(1);
  await mail.getState().removeLocalEmail(1, { accountId: again._accountId, mailbox: again._mailbox });
  expect(marks()).toEqual(before);
  expect(shown(1).isArchived).toBeFalsy();
  expect(isRowArchived(await opened(1), mail.getState())).toBe(false);
});

it('marks a message archived in a search, whatever folder is behind it', async () => {
  const found = { ...shown(1) };
  await reloadAccounts('a3');
  const { useSearchStore } = await import('../../stores/searchStore');
  useSearchStore.setState({ searchActive: true, searchResults: [found] });
  await vi.waitFor(() => expect(marks()).toContain(key(2)));
  await mail.getState().saveEmailsLocally([found]);
  expect(marks()).toContain(key(1));
  useSearchStore.setState({ searchActive: false, searchResults: [] });
});

it('Archive leaves out a message the server no longer has, and keeps the rest', async () => {
  rows = [row(1), row(3)];
  kept = [];
  failing = [3];
  await reloadAccounts('a1');
  await workflow.saveEmailsLocally([shown(1), shown(3)]);
  expect(shown(1).isArchived).toBe(true);
  expect(mail.getState().bulkSaveProgress).toMatchObject({ total: 1, completed: 1, errors: 0 });
});

it('Archive with no answer from the server is queued by the engine, not an error', async () => {
  owing = [1];
  await workflow.saveEmailsLocally([shown(1)]);
  expect(calls).toHaveLength(1);
  expect(shown(1).isArchived).toBeFalsy();
  expect(mail.getState().bulkSaveProgress).toMatchObject({ total: 1, completed: 0, errors: 0, queued: 1 });
});

it('Unarchive drops the kept copy, one message or several', async () => {
  await workflow.removeLocalEmail(key(2));
  expect(calls).toEqual([['mobile.archive.remove', { ...at, uids: [2] }]]);
  expect(shown(2).isArchived).toBeFalsy();
  await workflow.removeLocalEmails([key(LOCAL + 1)]);
  expect(calls.at(-1)).toEqual(['mobile.archive.remove', { ...at, uids: [LOCAL + 1] }]);
  expect(shown(LOCAL + 1)).toBeUndefined();
});

it('says so when Unarchive is refused, and keeps the row', async () => {
  refuse = true;
  await expect(workflow.removeLocalEmails([key(LOCAL + 1)])).rejects.toBeTruthy();
  expect(shown(LOCAL + 1)).toBeTruthy();
});

it('Delete everywhere purges in the engine', async () => {
  const result = await workflow.purgeEverywhere([key(2), key(1)]);
  expect(calls).toEqual([['mobile.actions.apply', { ...at, uids: [2, 1], kind: 'purge' }]]);
  expect(result).toMatchObject({ deleted: 2, failed: 0 });
  expect(mail.getState().sortedEmails.map(e => e.uid)).toEqual([LOCAL + 1]);
});

it('does not offer Put back on server, which the engine does not have', () => {
  expect(canPutBack(shown(LOCAL + 1), mail.getState())).toBe(false);
});
