// @vitest-environment jsdom
// The list pages its mail, and a conversation can reach further back than the pages read so far: an
// opened one shows all the engine lists of it.
import { beforeAll, expect, it, vi } from 'vitest';
import { installMockEngine } from '../../mobile/__tests__/fixtures/mockEngine';
import { useMobileStore as phone } from '../../mobile/store';
import { useMailStore as mail } from '../../stores/mailStore';
import { useSearchStore as search } from '../../stores/searchStore';
import { useViewStore } from '../../stores/viewStore';
import { useSettingsStore as settings } from '../../stores/settingsStore';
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

it('opens a row whose older messages are not loaded as its conversation', async () => {
  stored = [row(1), row(9)];
  await mail.getState().setUnifiedInbox(true);
  // The page holds the newest alone, so the list draws one message.
  const page = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => (args?.method === 'mobile.messages.page'
    ? { rows: args.params.accountId === 'a1' && args.params.folder === 'INBOX' ? [row(9)] : [], total: 2, nextCursor: { uid: 9 }, synced: true }
    : page(command, args));
  try {
    await mail.getState().loadEmails();
    const [only] = mail.getState().sortedEmails;
    expect(mail.getState().sortedEmails).toHaveLength(1);
    void mail.getState().selectEmail(`${only._accountId}:${only.uid}`, null, only._mailbox, null, only);
    await vi.waitFor(() => { expect(open()).toBeTruthy(); expect(uids()).toEqual([1, 9]); });
    // Without threads each message stands alone.
    mail.getState().closeEmail();
    settings.getState().setThreadMode('flat');
    await mail.getState().selectEmail(`${only._accountId}:${only.uid}`, null, only._mailbox, null, only);
    await new Promise((r) => setTimeout(r, 30));
    expect(open()).toBe(null);
    // A search, and a saved view (one in the store's words), lists messages: a hit opens alone too.
    settings.getState().setThreadMode('expandable');
    mail.getState().closeEmail();
    asked.length = 0;
    search.setState({ searchActive: true, searchResults: [only] });
    await mail.getState().selectEmail(`${only._accountId}:${only.uid}`, null, only._mailbox, null, only);
    await new Promise((r) => setTimeout(r, 30));
    expect(open()).toBe(null);
    expect(mail.getState().selectedEmail.uid).toBe(9);
    expect(asked).toEqual([]);
  } finally {
    search.setState({ searchActive: false, searchResults: [] });
    settings.getState().setThreadMode('expandable');
    window.__TAURI__.core.invoke = page;
  }
});

it('puts the subject an opened encrypted message tells on its row', async () => {
  stored = [row(9, { subject: '[...]' })];
  await mail.getState().setUnifiedInbox(true);
  const engine = window.__TAURI__.core.invoke;
  window.__TAURI__.core.invoke = async (command, args) => (args?.method === 'mobile.message.body'
    ? { text: '4242', subject: 'Salary', smime: { encrypted: 'decrypted', signature: null }, attachments: [] } : engine(command, args));
  try {
    const [only] = mail.getState().sortedEmails;
    expect(only.subject).toBe('[...]');
    await mail.getState().selectEmail(`${only._accountId}:${only.uid}`, null, only._mailbox, null, only);
    await vi.waitFor(() => expect(mail.getState().selectedEmail.subject).toBe('Salary'));
    expect(mail.getState().sortedEmails[0].subject).toBe('Salary');
  } finally { window.__TAURI__.core.invoke = engine; mail.getState().closeEmail(); }
});

it('keeps none of it for the next list', async () => {
  await mail.getState().activateAccount('a1', 'Drafts');
  expect(mail.getState().sentEmails).toEqual([]);
});

it('never asks about a backup drive: a phone has none', async () => {
  await mail.getState().refreshBackedUpUids();
  expect(mail.getState().backupConfigured).toBe(false);
});
