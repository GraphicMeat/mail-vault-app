// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';

// The phone build ports these two modules (vite.mobile.config.js).
vi.mock('../../services/transport', () => import('../transport'));
vi.mock('../../services/daemonClient', () => import('../transport'));

// The reader's buttons run the desktop flag workflow, not a store action: it must end in the engine.
let mail, online, workflow, applied, skip;
beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    if (command === 'daemon_rpc' && args.method === 'mobile.actions.apply') {
      applied.push(args.params);
      return { queued: skip ? null : 1, skipped: skip ? args.params.uids : [] };
    }
    return invoke(command, args);
  };
  mail = (await import('../../stores/mailStore')).useMailStore;
  online = (await import('../../stores/connectivityStore')).useConnectivityStore;
  workflow = await import('../../services/workflows/messageMutations');
});
beforeEach(() => {
  applied = [];
  skip = false;
  vi.stubEnv('ARIA_PHONE', 'true');
  online.setState({ online: true });
  const row = { uid: 7, _accountId: 'a1', _mailbox: 'INBOX', flags: ['\\Seen'], subject: 's', date: new Date(0).toISOString() };
  mail.setState({ accounts: [{ id: 'a1', email: 'ada@example.test' }], activeAccountId: 'a1', activeMailbox: 'INBOX',
    unifiedInbox: false, emails: [row], sentEmails: [], localEmails: [], error: null });
});
afterEach(() => vi.unstubAllEnvs());

const mark = async (flag, on) => {
  await workflow.applyFlagToKeys([7], flag, on);
  await workflow.flagTailsSettled();
};

it('marks the open message unread through the engine, and Undo marks it read again', async () => {
  await mark('\\Seen', false);
  expect(applied).toEqual([{ accountId: 'a1', folder: 'INBOX', uids: [7], kind: 'unseen' }]);
  expect(mail.getState().emails[0].flags).toEqual([]);
  expect(mail.getState().error).toBeNull();
  await mail.getState().runUndo();
  await workflow.flagTailsSettled();
  expect(applied[1]).toEqual({ accountId: 'a1', folder: 'INBOX', uids: [7], kind: 'seen' });
  expect(mail.getState().error).toBeNull();
});

it('stars through the engine', async () => {
  await mark('\\Flagged', true);
  expect(applied).toEqual([{ accountId: 'a1', folder: 'INBOX', uids: [7], kind: 'flag' }]);
});

it('hands a change made offline to the engine, which queues it', async () => {
  online.setState({ online: false });
  await mark('\\Seen', false);
  expect(applied).toHaveLength(1);
});

it('says so when the engine no longer has the message', async () => {
  skip = true;
  await mark('\\Seen', false);
  expect(applied).toHaveLength(1);
  expect(mail.getState().error).toContain('did not confirm');
});
