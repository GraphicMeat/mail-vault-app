// All Inboxes and a mail only the vault holds, its server copy proven gone. An account's restore
// window is the list as drawn, vault rows included: painted into `emails`, such a mail was derived
// as a server row, which hid the vault's own row and its "only copy" mark for good.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { serverUids } from '../../../stores/slices/serverUids';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}
vi.stubGlobal('navigator', { onLine: true });

// `account|folder` -> rows: the server rows' cache, and the vault's records.
const disk = new Map();
const vault = new Map();
let vaultReads = true;
const copies = (from, id, box) => (from.get(`${id}|${box}`) || []).map(row => ({ ...row }));
const vaultUids = (id, box) => new Set((vault.get(`${id}|${box}`) || []).map(row => row.uid));

vi.mock('../../db', () => ({
  getCachedMailboxes: vi.fn().mockResolvedValue([{ path: 'INBOX' }, { path: 'Archive' }]),
  getCachedMailboxEntry: vi.fn().mockResolvedValue(null),
  getEmailHeadersMeta: vi.fn().mockResolvedValue(null),
  getEmailHeadersPartial: async (id, box) => { const emails = copies(disk, id, box); return { emails, totalEmails: emails.length }; },
  getVaultUidSets: async (id, box) => (vaultReads ? { saved: vaultUids(id, box), archived: vaultUids(id, box) } : null),
  readLocalEmailIndex: async (id, box) => (vaultReads ? copies(vault, id, box) : null),
  getLocalEmails: async () => null,
  getArchivedEmails: vi.fn().mockResolvedValue([]),
  saveEmailHeaders: vi.fn().mockResolvedValue(undefined),
  queueOp: vi.fn().mockResolvedValue(1),
  clearOps: vi.fn().mockResolvedValue(undefined),
  listCachedUids: vi.fn(),
  getEmailHeadersByUids: vi.fn(),
}));
vi.mock('../../api', () => ({
  vaultApplyFlags: vi.fn().mockResolvedValue({}),
  fetchMailboxes: vi.fn().mockResolvedValue([]),
  // The daemon lists (and stores) IMAP/JMAP folders: the server's answer, as fetchMailboxes was before.
  loadMailboxes: vi.fn().mockResolvedValue({ mailboxes: [], source: 'server', suspectEmpty: false, changed: true }),
}));
vi.mock('../../authUtils', () => ({
  ensureFreshToken: (a) => Promise.resolve(a),
  resolveServerAccount: (id, account) => Promise.resolve({ ok: true, account }),
  hasValidCredentials: () => true,
}));
vi.mock('../../graphConfig', () => ({
  isGraphAccount: () => false,
  graphFoldersToMailboxes: () => [],
  graphMessageToEmail: (m) => m,
  isPersonalMicrosoftEmail: () => false,
}));
vi.mock('../../../stores/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({
      hiddenAccounts: {}, setLastMailbox: vi.fn(), setUnreadForAccount: vi.fn(), getLastMailbox: () => 'INBOX',
      unreadPerAccount: {},
    }),
  },
}));
vi.mock('../../transport', () => ({
  getDaemonHealth: () => ({ alive: false }),
  send: async (method, params) => {
    if (method === 'get_app_data_dir') return '/synthetic';
    if (method === 'folders.status' && params?.op === 'refresh') return { rows: [] };
    if (method === 'folders.status' && params?.op === 'invalidate') return { invalidated: true };
    throw new Error(`unexpected native transport method: ${method}`);
  },
}));
vi.mock('../../syncProbe', () => ({
  mailboxIsUnchanged: vi.fn(), markVerified: vi.fn(), invalidate: vi.fn(),
}));
vi.mock('../../syncService', () => ({
  syncNow: vi.fn(), waitForSync: vi.fn(), toSyncAccount: (a) => a, watchAccount: vi.fn(), unwatchAccount: vi.fn(),
}));

// The real cache manager and unified folder cache: the windows under test are module state in them.
const { useMailStore } = await import('../../../stores/mailStore');
await import('../bindStoreActions');
const { saveRestoreDescriptor, invalidateRestoreDescriptors } = await import('../../cacheManager');
const { clearUnifiedFolders } = await import('../unifiedFolderCache');
const { _buildRestoreDescriptor } = await import('../../../stores/slices/unifiedHelpers');
const { _resetArchivedGroupsForTest, setArchivedGroup } = await import('../../../stores/slices/messageListSlice');

const A = { id: 'acct-1', email: 'one@mock.test', password: 'pw' };
const B = { id: 'acct-2', email: 'two@mock.test', password: 'pw' };
const row = (account, uid, mailbox = 'INBOX') => ({
  uid, subject: `Msg ${uid}`, flags: [], date: new Date(1_700_000_000_000 + uid * 1000).toISOString(),
  _accountId: account.id, _accountEmail: account.email, _mailbox: mailbox,
});
const gold = (account, uid) => ({ ...row(account, uid), _origin: 'local', source: 'local', isLocal: true, isArchived: true, serverAbsent: true });
const store = () => useMailStore.getState();
const settle = () => new Promise(r => setTimeout(r, 60));
const shown = (account, uid) => store().sortedEmails.find(e => e._accountId === account.id && e.uid === uid);

/** An account's own INBOX on screen: the cache's rows and the vault's. */
function openInbox(account) {
  const locals = copies(vault, account.id, 'INBOX');
  const keys = new Set(locals.map(e => `${account.id}:INBOX:${e.uid}`));
  setArchivedGroup(account.id, 'INBOX', vaultUids(account.id, 'INBOX'));
  const emails = copies(disk, account.id, 'INBOX').filter(e => !locals.some(l => l.uid === e.uid));
  useMailStore.setState({
    accounts: [A, B], activeAccountId: account.id, activeMailbox: 'INBOX', mailboxes: [{ path: 'INBOX' }, { path: 'Archive' }],
    unifiedInbox: false, unifiedGroup: null, unifiedFolder: 'INBOX', viewMode: 'all',
    emails, localEmails: locals, sentEmails: [], savedEmailIds: keys, archivedEmailIds: keys,
    serverUids: serverUids(new Set(emails.map(e => e.uid)), { complete: false }), deleteTombstones: new Set(),
    totalEmails: emails.length, loading: false, loadingProgress: null, selectedEmail: null, selectedThread: null,
    loadSentHeaders: vi.fn(),
  });
  store().updateSortedEmails();
}

/** Every source the mail was drawn with in the All Inboxes folder while `run` went on, null for a list without it. */
async function watch(account, uid, run, folder = 'INBOX') {
  const seen = new Set();
  const stop = useMailStore.subscribe((s, prev) => {
    if (s.sortedEmails === prev.sortedEmails || !s.sortedEmails.length) return;
    if (s.activeMailbox !== 'UNIFIED' || s.unifiedFolder !== folder) return;
    seen.add(shown(account, uid)?.source ?? null);
  });
  await run();
  await settle();
  stop();
  return [...seen];
}

beforeEach(() => {
  invalidateRestoreDescriptors(A.id);
  invalidateRestoreDescriptors(B.id);
  clearUnifiedFolders();
  _resetArchivedGroupsForTest();
  vaultReads = true;
  disk.clear();
  vault.clear();
  disk.set(`${A.id}|INBOX`, [row(A, 2), row(A, 1)]);
  disk.set(`${A.id}|Archive`, [row(A, 90, 'Archive')]);
  disk.set(`${B.id}|INBOX`, [row(B, 4), row(B, 3)]);
  disk.set(`${B.id}|Archive`, []);
});

describe('a mail only the vault holds, in All Inboxes', () => {
  it('stays the only copy when All Inboxes is opened from its account', async () => {
    vault.set(`${A.id}|INBOX`, [gold(A, 5)]);
    openInbox(A);
    expect(shown(A, 5).source).toBe('local-only');
    expect(await watch(A, 5, () => store().setUnifiedInbox(true))).toEqual(['local-only']);
    expect(store().emails.some(e => e.uid === 5)).toBe(false);
    expect(store().sortedEmails.map(e => e.uid)).toEqual([5, 4, 3, 2, 1]);
  });

  it('stays the only copy in the window of an account that is not the open one', async () => {
    vault.set(`${B.id}|INBOX`, [gold(B, 5)]);
    openInbox(B);
    saveRestoreDescriptor(_buildRestoreDescriptor(store()));
    openInbox(A);
    expect(await watch(B, 5, () => store().setUnifiedInbox(true))).toEqual(['local-only']);
  });

  it('stays the only copy over a refresh', async () => {
    vault.set(`${A.id}|INBOX`, [gold(A, 5)]);
    openInbox(A);
    await store().setUnifiedInbox(true);
    await settle();
    expect(await watch(A, 5, () => store().loadUnifiedInbox(null, 'INBOX'))).not.toContain('server');
    expect(shown(A, 5).source).toBe('local-only');
  });

  it('stays the only copy when the folder is switched away and back, and shows in no other', async () => {
    vault.set(`${A.id}|INBOX`, [gold(A, 5)]);
    openInbox(A);
    await store().setUnifiedInbox(true);
    await settle();
    expect(await watch(A, 5, () => store().switchUnifiedFolder('Archive'), 'Archive')).toEqual([null]);
    expect(await watch(A, 5, () => store().switchUnifiedFolder('INBOX'))).toEqual(['local-only']);
    // Both folders are painted from the unified cache by now.
    expect(await watch(A, 5, () => store().switchUnifiedFolder('Archive'), 'Archive')).toEqual([null]);
  });

  it('stays in the list, marked, when the vault cannot be read, past the rows it opens with too', async () => {
    vault.set(`${A.id}|INBOX`, [gold(A, 5)]);
    openInbox(A);
    saveRestoreDescriptor(_buildRestoreDescriptor(store()));
    disk.set(`${B.id}|INBOX`, Array.from({ length: 60 }, (_, i) => row(B, 160 - i)));
    openInbox(B);
    saveRestoreDescriptor(_buildRestoreDescriptor(store()));
    vaultReads = false;
    await store().setUnifiedInbox(true);
    await settle();
    expect(shown(A, 5)?.source).toBe('local-only');
  });

  it('is the server\'s row again once the cache holds it: a window is no proof', async () => {
    vault.set(`${A.id}|INBOX`, [gold(A, 5)]);
    openInbox(A);
    disk.set(`${A.id}|INBOX`, [row(A, 5), row(A, 2), row(A, 1)]);
    await store().setUnifiedInbox(true);
    await settle();
    expect(shown(A, 5).source).toBe('server');
    expect(store().sortedEmails.filter(e => e._accountId === A.id && e.uid === 5)).toHaveLength(1);
  });
});
