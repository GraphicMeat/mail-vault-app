// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { oauthReauth, oauthSwitchToImap } from '../../mobile/oauth';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useAutoTagStore } from '../../stores/autoTagStore';
import { useTagStore } from '../../stores/tagStore';
import { useViewStore } from '../../stores/viewStore';
import { connectPhone } from '../workspace';

vi.mock('../../mobile/oauth', () => ({ oauthSignIn: vi.fn(), oauthReauth: vi.fn(), oauthSwitchToImap: vi.fn(), cancelOAuth: vi.fn() }));

let raw, engine;
beforeAll(async () => {
  engine = installMockEngine();
  const core = window.__TAURI__.core, { invoke } = core;
  raw = (await invoke('daemon_rpc', { method: 'mobile.accounts.list', params: {} })).accounts;
  core.invoke = async (command, args) => {
    if (args?.method === 'mobile.accounts.list') return { accounts: raw };
    if (args?.method === 'mobile.messages.page') return { rows: [], total: 0, nextCursor: null, synced: true };
    return invoke(command, args);
  };
  phone.setState({ init: vi.fn(), accounts: raw });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  await connectPhone();
});
beforeEach(() => { vi.clearAllMocks(); });

const graph = () => { raw = raw.map(a => (a.id === 'g1' ? { ...a, kind: 'graph', provider: 'microsoft', oauth: true } : a)); };
const row = () => mail.getState().accounts.find(a => a.id === 'g1');

it('moves an Outlook account from Graph to IMAP and shows it over IMAP', async () => {
  graph();
  const { reloadAccounts } = await import('../workspace');
  await reloadAccounts();
  expect(row().oauth2Transport).toBe('graph');
  const open = mail.getState().activeAccountId;
  oauthSwitchToImap.mockImplementation(async () => {
    raw = raw.map(a => (a.id === 'g1' ? { ...a, kind: 'imap' } : a));
    return { ok: true, account: raw.find(a => a.id === 'g1') };
  });
  expect(await mail.getState().nativeSwitchToImap('g1')).toMatchObject({ ok: true });
  expect(oauthSwitchToImap).toHaveBeenCalledWith('g1');
  expect(row().oauth2Transport).toBe('imap');
  expect(mail.getState().activeAccountId).toBe(open);
});

it('signs an account in again', async () => {
  oauthReauth.mockResolvedValue({ ok: true, account: raw.find(a => a.id === 'g1') });
  expect(await mail.getState().nativeReconnect('g1')).toMatchObject({ ok: true });
  expect(oauthReauth).toHaveBeenCalledWith('g1');
});

it('shows a tag the engine put on a message by a rule at once', async () => {
  useTagStore.setState({ byRow: { 'g1|INBOX|7': [] } });
  engine.emit('mobile.tags.assigned', { tagId: 't1', items: [{ accountId: 'g1', folder: 'INBOX', uid: 7 }] });
  await vi.waitFor(() => expect(useTagStore.getState().byRow['g1|INBOX|7']).toEqual(['t1']));
});

it('follows a rule going through older mail', () => {
  const run = () => useAutoTagStore.getState().backfills.r1;
  engine.emit('mobile.autoTags.progress', { batchId: 'b', ruleId: 'r1', processed: 1, total: 3, matched: 1, done: false });
  expect(run()).toMatchObject({ processed: 1, done: false });
  engine.emit('mobile.autoTags.progress', { batchId: 'b', ruleId: 'r1', processed: 3, total: 3, matched: 1, assigned: 1, done: true });
  expect(run()).toMatchObject({ processed: 3, done: true });
});
