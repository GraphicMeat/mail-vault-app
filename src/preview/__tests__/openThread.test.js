// @vitest-environment jsdom
// The list pages its mail, and a conversation can reach further back than the pages read so far: an
// opened one shows all the engine lists of it.
import { beforeAll, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useViewStore } from '../../stores/viewStore';
import { connectPhone } from '../workspace';

vi.mock('../../services/transport', () => import('../transport'));
vi.mock('../../services/daemonClient', () => import('../transport'));

const row = (uid, extra) => ({ accountId: 'a1', uid, seen: true, dateMs: 10000 + uid * 100, subject: 'Plan', messageId: `<${uid}@x>`,
  references: uid > 1 ? ['<1@x>'] : [], fromAddress: 'ann@x.test', ...extra });
let stored = [row(1), row(2, { seen: false }), row(8), row(9)];
const asked = [];
beforeAll(async () => {
  installMockEngine();
  const invoke = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => {
    const p = args?.params;
    if (args?.method === 'mobile.messages.page') {
      const mine = p.accountId === 'a1' && p.folder === 'INBOX' ? stored : [];
      return { rows: mine.slice(-2), total: mine.length, nextCursor: mine.length ? { uid: 8 } : null, synced: true };
    }
    if (args?.method === 'mobile.messages.thread') { asked.push(p); return { rows: stored, threadId: '<1@x>' }; }
    return invoke(command, args);
  };
  phone.setState({ init: vi.fn() });
  useViewStore.setState({ loadViews: async () => {}, refreshCounts: async () => {} });
  await connectPhone();
});

const open = () => mail.getState().selectedThread;
const uids = () => open().emails.map((e) => e.uid);
// EmailList re-reads the open thread from the threads it builds.
const paint = () => mail.getState().syncSelectedThread(mail.getState().getThreads());

it('reads the rest of an opened conversation, and keeps it over a refresh, without listing it', async () => {
  await mail.getState().setUnifiedInbox(true);
  const [thread] = mail.getState().getThreads().values();
  expect(thread.emails.map((e) => e.uid)).toEqual([8, 9]);
  mail.getState().selectThread(thread);
  await vi.waitFor(() => { paint(); expect(uids()).toEqual([1, 2, 8, 9]); });
  expect(asked[0]).toEqual({ accountId: 'a1', folder: 'INBOX', uid: 8 });
  expect(open().unreadCount).toBe(1);
  expect(mail.getState().sortedEmails.map((e) => e.uid)).toEqual([9, 8]);

  // Read and deleted elsewhere meanwhile: a refresh says so.
  stored = [row(2), row(8), row(9)];
  await mail.getState().loadEmails();
  paint();
  expect(uids()).toEqual([2, 8, 9]);
  expect(open().unreadCount).toBe(0);
});

it('keeps none of it for the next list', async () => {
  await mail.getState().activateAccount('a1', 'Drafts');
  expect(mail.getState().sentEmails).toEqual([]);
});

it('never asks about a backup drive: a phone has none', async () => {
  await mail.getState().refreshBackedUpUids();
  expect(mail.getState().backupConfigured).toBe(false);
});
