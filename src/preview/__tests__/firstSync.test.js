// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useViewStore } from '../../stores/viewStore';
import { connectPhone, reloadAccounts } from '../workspace';
import { describeConnectionError } from '../../utils/connectionError';

// An account just added: the engine answers its pages from the phone's own table, empty until the
// first pass has fetched the folder (`synced`). The list must not call that folder empty.
let page;
let refreshed;
let folders;
const report = (state, at = Date.now() + 1) =>
  phone.setState(s => ({ syncState: { ...s.syncState, a1: { state, code: null, at } } }));
const loading = () => mail.getState().loading;

beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    if (command === 'daemon_rpc') {
      const { method, params } = args;
      if (method === 'mobile.accounts.list') {
        const reply = await invoke(command, args);
        return { accounts: reply.accounts.filter(a => a.id === 'a1') };
      }
      if (method === 'mobile.messages.page') return { total: page.rows.length, nextCursor: null, ...page };
      if (method === 'mobile.folders.list' && folders) return { folders };
      if (method === 'mobile.accounts.add') return { ok: false, code: 'DUPLICATE', message: 'this account is already added' };
      if (method === 'mobile.sync.refresh') refreshed.push(params);
    }
    return invoke(command, args);
  };
  phone.setState({ init: vi.fn(), appState: vi.fn() });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  page = { rows: [], synced: true };
  refreshed = [];
  await connectPhone();
});

beforeEach(async () => {
  phone.setState({ syncState: {} });
  page = { rows: [], synced: false };
  refreshed = [];
  await reloadAccounts('a1');
});

it('keeps loading until the first pass has fetched the folder', async () => {
  expect(loading()).toBe(true);
  report('syncing');
  await vi.waitFor(() => expect(mail.getState().manualRefreshSpinning).toBe(true));
  expect(loading()).toBe(true);

  page = { rows: [{ accountId: 'a1', uid: 1, seen: false, dateMs: 1000, subject: 'first' }], synced: true };
  report('idle');
  await vi.waitFor(() => expect(mail.getState().emails).toHaveLength(1));
  expect(loading()).toBe(false);
});

it('calls the folder empty once a pass found nothing in it, and on later checks', async () => {
  expect(loading()).toBe(true);
  page = { rows: [], synced: true };
  report('idle');
  await vi.waitFor(() => expect(loading()).toBe(false));

  report('syncing');
  await mail.getState().loadEmails();
  expect(loading()).toBe(false);
});

it('knows of mail older than the phone keeps, so the list does not call the folder empty', async () => {
  page = { rows: [], synced: true, older: 21 };
  report('idle');
  await vi.waitFor(() => expect(mail.getState().olderOnServer).toBe(21));
});

it('stops loading when the first pass fails', async () => {
  expect(loading()).toBe(true);
  report('error');
  await vi.waitFor(() => expect(loading()).toBe(false));
});

it('asks for a folder no pass has fetched, once', async () => {
  await mail.getState().activateAccount('a1', 'Projects');
  await mail.getState().loadEmails();
  expect(refreshed.filter(p => p.folder === 'Projects')).toEqual([{ accountId: 'a1', folder: 'Projects' }]);
});

// The Add Account form shows what this throws (describeConnectionError): the account is here
// already, and no server refused anything.
it('says an account is already added, not that its server cannot be reached', async () => {
  const error = await mail.getState().addAccount({ email: 'a@example.test', password: 'pw', imapHost: 'mail.example.test' }).catch(e => e);
  expect(error.code).toBe('DUPLICATE');
  expect(describeConnectionError(error).message).toMatch(/already on this device/);
});

// A folder fetched once was shown as it was then: a message just sent was not in Sent.
it('checks the server for a folder each time it is opened, and not when its list is read again', async () => {
  refreshed = [];
  page = { rows: [], synced: true };
  await mail.getState().activateAccount('a1', 'Sent');
  expect(refreshed).toEqual([{ accountId: 'a1', folder: 'Sent' }]);
  await mail.getState().loadEmails();
  expect(refreshed).toHaveLength(1);
});

it('asks once for a folder no pass has fetched', async () => {
  refreshed = [];
  await mail.getState().activateAccount('a1', 'Sent');
  expect(refreshed).toEqual([{ accountId: 'a1', folder: 'Sent' }]);
});

// The connection notice's Retry (Sidebar retryConnection).
it('asks the server again when a failed connection is retried', async () => {
  page = { rows: [], synced: true };
  await reloadAccounts('a1');
  refreshed = [];
  await mail.getState().activateAccount('a1', 'INBOX', { _backgroundRefresh: true });
  expect(refreshed).toEqual([{ accountId: 'a1', folder: 'INBOX' }]);
});

// The engine asks a server that refused the password no more until the user's Retry, which has a call
// of its own: a plain refresh answered "refused" from the phone itself, for good.
it('lets a refused password through once when its account is retried', async () => {
  page = { rows: [], synced: true };
  await reloadAccounts('a1');
  const retrySignIn = vi.fn(async () => ({ ok: true }));
  const real = phone.getState();
  phone.setState({ accounts: [{ id: 'a1', authRefused: true }], retrySignIn });
  refreshed = [];
  await mail.getState().activateAccount('a1', 'INBOX', { _backgroundRefresh: true });
  await mail.getState().refreshAllAccounts({ accountId: 'a1' });
  expect(retrySignIn.mock.calls).toEqual([['a1'], ['a1']]);
  expect(refreshed).toEqual([]);
  phone.setState({ accounts: real.accounts, retrySignIn: real.retrySignIn });
});

it('retries the account that failed, not only the folders on screen', async () => {
  page = { rows: [], synced: true };
  await reloadAccounts('a1');
  refreshed = [];
  await mail.getState().refreshAllAccounts({ accountId: 'elsewhere' });
  expect(refreshed).toEqual([{ accountId: 'elsewhere' }]);
});

// The folder list was read once, as the account was added: before its first pass had asked the
// server for it. The drawer showed no folder of that account until the app was started again.
it('lists the folders of a new account once its first pass has them', async () => {
  folders = [];
  await reloadAccounts('a1');
  expect(mail.getState().mailboxes).toEqual([]);
  folders = [{ path: 'INBOX', name: 'INBOX', total: 3, unseen: 1 }, { path: 'Sent', name: 'Sent', total: 2, unseen: 0, specialUse: '\\Sent' }];
  report('syncing');
  report('idle');
  await vi.waitFor(() => expect(mail.getState().mailboxes.map(f => f.path)).toEqual(['INBOX', 'Sent']));
  expect(mail.getState().accountMailboxes.a1).toHaveLength(2);
  expect(mail.getState().folderStatus.a1.INBOX).toMatchObject({ messages: 3, unseen: 1 });
  // The same list again is no change to draw.
  const was = mail.getState().accountMailboxes;
  report('syncing');
  report('idle', Date.now() + 5);
  await new Promise(r => setTimeout(r, 30));
  expect(mail.getState().accountMailboxes).toBe(was);
  folders = null;
});
