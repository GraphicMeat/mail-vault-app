/**
 * saveEmailsLocally archives each row where the row says it lives.
 *
 * "Archive All" on a thread opened from All Inboxes used to fail every
 * message: the workflow read the mailbox off the view — the placeholder
 * 'UNIFIED', which no server has — and the account off whichever one was
 * activated last. The row itself names its account and folder, so the run is
 * one `archive_emails` per (account, mailbox), and the view's placeholder never
 * reaches a server. The same rule sends a Sent copy merged into an INBOX list
 * to the Sent folder instead of archiving INBOX's message under its uid.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { serverUids } from '../../../stores/slices/serverUids';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}

const mockTauriInvoke = vi.fn();
const mockGetSavedEmailIds = vi.fn();
const mockGetArchivedEmailIds = vi.fn();
const mockReadLocalEmailIndex = vi.fn();
const mockQueueOp = vi.fn();
const mockClearOps = vi.fn();

// Task 3.1: messageMutations.js now archives through transport.js's `send`
// instead of a raw `window.__TAURI__.core.invoke`. `archive_emails` is not
// DAEMON_OWNED yet, so the real `send` would fall through to its own
// `tauriInvoke`, whose lazily-populated module-level `invoke` never gets set
// in this jsdom module graph (transport.js loads before `window.__TAURI__` is
// set below) - reroute only `archive_emails` to the same mock the rest of this
// file already asserts against; every other command (`maildir_store` etc.,
// already DAEMON_OWNED) keeps going through the real `send`.
vi.mock('../../transport.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    send: (cmd, args) => (cmd === 'archive_emails' ? mockTauriInvoke(cmd, args) : actual.send(cmd, args)),
  };
});

vi.mock('../../db', () => ({
  isEmailSaved: vi.fn().mockResolvedValue(false),
  archiveEmail: vi.fn().mockResolvedValue(undefined),
  // The registry read the callers use now, derived from the two getters
  // above so every test's per-case values still drive it (null archived =
  // the whole read unknown).
  getVaultUidSets: async (...a) => {
    const archived = await mockGetArchivedEmailIds(...a);
    if (archived == null) return null;
    return { saved: (await mockGetSavedEmailIds(...a)) ?? new Set(), archived };
  },
  queueOp: (...a) => mockQueueOp(...a),
  clearOps: (...a) => mockClearOps(...a),
  noteOpFailure: () => {},
  readLocalEmailIndex: (...a) => mockReadLocalEmailIndex(...a),
  getLocalEmails: vi.fn().mockResolvedValue([]),
  getLocalEmailLight: vi.fn().mockResolvedValue(null),
  getEmailHeadersMeta: vi.fn().mockResolvedValue(null),
  getEmailHeadersPartial: vi.fn().mockResolvedValue({ emails: [], totalEmails: 0 }),
  getCachedMailboxEntry: vi.fn().mockResolvedValue(null),
  getArchivedEmails: vi.fn().mockResolvedValue([]),
  deleteLocalEmail: vi.fn().mockResolvedValue(undefined),
  saveEmailHeaders: vi.fn().mockResolvedValue(undefined),
  saveEmails: vi.fn().mockResolvedValue(undefined),
  initDB: vi.fn().mockResolvedValue(undefined),
  getAccounts: vi.fn().mockResolvedValue([]),
  ensureAccountsInFile: vi.fn().mockResolvedValue(undefined),
  saveMailboxes: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../api', () => ({
  fetchEmail: vi.fn(),
  appendLocalIndex: vi.fn().mockResolvedValue(undefined),
  fetchEmailLight: vi.fn().mockResolvedValue(null),
  updateEmailFlags: vi.fn().mockResolvedValue(undefined),
  removeFromLocalIndex: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../authUtils', () => ({
  hasValidCredentials: () => true,
  ensureFreshToken: (a) => Promise.resolve(a),
  resolveServerAccount: (id, account) => Promise.resolve({ ok: true, account }),
}));

vi.mock('../../attachmentUtils', () => ({ hasRealAttachments: () => false }));

vi.mock('../../graphConfig', () => ({
  isGraphAccount: () => false,
  graphMessageToEmail: (m) => m,
}));

vi.mock('../../cacheManager', () => ({
  getRestoreDescriptor: vi.fn().mockReturnValue(null),
  saveRestoreDescriptor: vi.fn(),
  invalidateRestoreDescriptors: () => {},
  getAccountCacheMailboxes: () => null,
  listGraphMessages: vi.fn().mockResolvedValue({ headers: [], graphMessageIds: [] }),
  getGraphMessageId: () => null,
  resolveGraphMessageId: async () => null,
  clearGraphIdMap: () => {},
}));

vi.mock('../../../stores/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({
      cacheLimitMB: 128,
      hiddenAccounts: {},
      getLastMailbox: () => 'INBOX',
      emailListStyle: 'default',
      linkAlerts: {},
      linkSafetyEnabled: false,
      setUnreadForAccount: () => {},
    }),
  },
}));

vi.mock('../../safeStorage', () => ({
  safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

// Captured by name so a spec can fire the events Rust would emit mid-run
// (Task 3.3 / R3.2 keying tests below); existing specs never assert on
// `listen` itself, so this is a superset of the old behaviour.
const eventHandlers = {};
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name, cb) => { eventHandlers[name] = cb; return () => {}; }),
}));

const { useMailStore } = await import('../../../stores/mailStore');
await import('../bindStoreActions');
const { saveEmailsLocally, saveSelectedLocally } = await import('../messageMutations.js');

const LUKE = { id: 'luke-id', email: 'luke@mock.test' };
const VADER = { id: 'vader-id', email: 'vader@mock.test' };

const row = (uid, extra = {}) => ({
  uid, messageId: `m${uid}@mock`, subject: `Message ${uid}`, flags: [],
  from: { address: 'partner@example.com' }, date: '2026-08-27T09:00:00Z',
  ...extra,
});

const archiveCalls = () => mockTauriInvoke.mock.calls
  .filter(([cmd]) => cmd === 'archive_emails')
  .map(([, args]) => args);

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of Object.keys(eventHandlers)) delete eventHandlers[k];
  mockTauriInvoke.mockImplementation(async (cmd, args) => (
    cmd === 'archive_emails'
      ? { total: args.uids.length, completed: args.uids.length, errors: 0, active: false }
      : undefined
  ));
  mockGetSavedEmailIds.mockResolvedValue(new Set());
  mockGetArchivedEmailIds.mockResolvedValue(new Set());
  mockReadLocalEmailIndex.mockResolvedValue([]);
  mockQueueOp.mockResolvedValue(1);
  mockClearOps.mockResolvedValue(undefined);
  globalThis.window.__TAURI__ = { core: { invoke: (...a) => mockTauriInvoke(...a) } };

  useMailStore.setState({
    accounts: [LUKE, VADER],
    // vader was activated last; the thread under test is luke's.
    activeAccountId: VADER.id,
    activeMailbox: 'INBOX',
    unifiedInbox: false,
    mailboxScope: null,
    viewMode: 'all',
    emails: [],
    sentEmails: [],
    localEmails: [],
    savedEmailIds: new Set(),
    archivedEmailIds: new Set(),
    serverUids: serverUids([], { complete: false }),
    deleteTombstones: new Set(),
    totalEmails: 0,
    selectedEmailIds: new Set(),
    bulkSaveProgress: null,
    error: null,
    _sortedEmailsFingerprint: '',
  });
});

/** The all-inboxes list: every row stamped with its account and folder. */
const unified = (emails) => useMailStore.setState({
  unifiedInbox: true,
  activeMailbox: 'UNIFIED',
  emails,
  serverUids: serverUids(emails.map(e => e.uid), { complete: false }),
});

describe('saveEmailsLocally — a thread opened from All Inboxes', () => {
  it("archives under the row's own account and folder, never the view's placeholder", async () => {
    const rows = [42, 43, 44].map(uid => row(uid, { _accountId: LUKE.id, _accountEmail: LUKE.email, _mailbox: 'INBOX' }));
    unified(rows);

    await saveEmailsLocally(rows);

    expect(archiveCalls()).toEqual([
      expect.objectContaining({ accountId: LUKE.id, mailbox: 'INBOX', uids: [42, 43, 44] }),
    ]);
    expect(JSON.parse(archiveCalls()[0].accountJson).id).toBe(LUKE.id);
    expect(useMailStore.getState().bulkSaveProgress).toEqual({ total: 3, completed: 3, errors: 0, active: false });
    expect(useMailStore.getState().error).toBeNull();
  });

  it('runs one archive per account when the rows span two', async () => {
    const rows = [
      row(42, { _accountId: LUKE.id, _mailbox: 'INBOX' }),
      row(42, { _accountId: VADER.id, _mailbox: 'INBOX' }),
      row(43, { _accountId: LUKE.id, _mailbox: 'INBOX' }),
    ];
    unified(rows);

    await saveEmailsLocally(rows);

    expect(archiveCalls().map(c => [c.accountId, c.mailbox, c.uids])).toEqual([
      [LUKE.id, 'INBOX', [42, 43]],
      [VADER.id, 'INBOX', [42]],
    ]);
    expect(useMailStore.getState().bulkSaveProgress).toEqual({ total: 3, completed: 3, errors: 0, active: false });
  });

  it("folds that account's archived ids and vault rows into the merged view", async () => {
    mockGetArchivedEmailIds.mockImplementation(async (accountId, mailbox) => (
      accountId === LUKE.id && mailbox === 'INBOX' ? new Set([42]) : new Set()
    ));
    mockReadLocalEmailIndex.mockImplementation(async (accountId) => (accountId === LUKE.id ? [row(42)] : []));
    const rows = [row(42, { _accountId: LUKE.id, _mailbox: 'INBOX' })];
    unified(rows);
    // Another account's archived row is already in the union; it must survive.
    useMailStore.setState({
      archivedEmailIds: new Set([`${VADER.id}:INBOX:7`]),
      localEmails: [row(7, { _accountId: VADER.id, _mailbox: 'INBOX' })],
    });

    await saveEmailsLocally(rows);

    const s = useMailStore.getState();
    expect([...s.archivedEmailIds].sort()).toEqual([`${LUKE.id}:INBOX:42`, `${VADER.id}:INBOX:7`].sort());
    expect(s.localEmails).toEqual([
      expect.objectContaining({ uid: 7, _accountId: VADER.id }),
      expect.objectContaining({ uid: 42, _accountId: LUKE.id, _accountEmail: LUKE.email, _mailbox: 'INBOX' }),
    ]);
  });

  it("archives a ticked selection under each row's account too", async () => {
    const rows = [
      row(42, { _accountId: LUKE.id, _mailbox: 'INBOX' }),
      row(42, { _accountId: VADER.id, _mailbox: 'INBOX' }),
    ];
    unified(rows);
    useMailStore.setState({ selectedEmailIds: new Set([`${LUKE.id}:INBOX:42`, `${VADER.id}:INBOX:42`]) });

    await saveSelectedLocally();

    expect(archiveCalls().map(c => [c.accountId, c.mailbox, c.uids])).toEqual([
      [LUKE.id, 'INBOX', [42]],
      [VADER.id, 'INBOX', [42]],
    ]);
    expect(useMailStore.getState().selectedEmailIds.size).toBe(0);
  });

  // A message the vault already holds is in `emails` and in `localEmails` under
  // one key. Only its location leaves the lookup, and two rows of one key
  // resolve to one location, so which of them wins cannot change what is saved.
  it('a key both the server row and the vault copy hold is saved once, under the view\'s folder', async () => {
    useMailStore.setState({
      emails: [row(42)],
      localEmails: [row(42, { _accountId: VADER.id, _mailbox: 'INBOX' })],
      serverUids: serverUids([42], { complete: false }),
      selectedEmailIds: new Set([42]),
    });

    await saveSelectedLocally();

    expect(archiveCalls().map(c => [c.accountId, c.mailbox, c.uids])).toEqual([[VADER.id, 'INBOX', [42]]]);
  });

  it('queues a failed account without holding up the rest', async () => {
    mockTauriInvoke.mockImplementation(async (cmd, args) => {
      if (cmd !== 'archive_emails') return undefined;
      if (args.accountId === LUKE.id) throw new Error('connection refused');
      return { total: args.uids.length, completed: args.uids.length, errors: 0, active: false };
    });
    const rows = [
      row(42, { _accountId: LUKE.id, _mailbox: 'INBOX' }),
      row(42, { _accountId: VADER.id, _mailbox: 'INBOX' }),
    ];
    unified(rows);

    await saveEmailsLocally(rows);

    expect(useMailStore.getState().bulkSaveProgress).toEqual({ total: 2, completed: 1, errors: 0, queued: 1, active: false });
    expect(mockClearOps.mock.calls.map(([o]) => o.accountId)).toEqual([VADER.id]);
  });
});

describe("saveEmailsLocally — a single folder's list", () => {
  it('archives untagged rows in the folder on screen', async () => {
    const rows = [row(1), row(2)];
    useMailStore.setState({ emails: rows });

    await saveEmailsLocally(rows);

    expect(archiveCalls()).toEqual([
      expect.objectContaining({ accountId: VADER.id, mailbox: 'INBOX', uids: [1, 2] }),
    ]);
    expect(mockGetArchivedEmailIds).toHaveBeenCalledWith(VADER.id, 'INBOX');
  });

  it("sends a merged Sent copy to the Sent folder and keeps its uid out of the folder's archived set", async () => {
    mockGetArchivedEmailIds.mockImplementation(async (accountId, mailbox) => (
      mailbox === 'INBOX' ? new Set([1]) : new Set([6])
    ));
    const rows = [row(1), row(6, { _fromSentFolder: true, _mailbox: 'Sent' })];
    useMailStore.setState({ emails: [rows[0]], sentEmails: [rows[1]] });

    await saveEmailsLocally(rows);

    expect(archiveCalls().map(c => [c.accountId, c.mailbox, c.uids])).toEqual([
      [VADER.id, 'INBOX', [1]],
      [VADER.id, 'Sent', [6]],
    ]);
    // INBOX's own message 6 is a different message; nothing was archived under it.
    const { archivedEmailIds } = useMailStore.getState();
    expect(archivedEmailIds.has(`${VADER.id}:INBOX:1`)).toBe(true);
    expect(archivedEmailIds.has(`${VADER.id}:INBOX:6`)).toBe(false);
  });

  it('skips a row whose location it cannot resolve rather than guessing a folder', async () => {
    // A foreign account's row with no folder tag: no folder is known for it.
    await saveEmailsLocally([row(9, { _accountId: LUKE.id })]);

    expect(archiveCalls()).toEqual([]);
    expect(useMailStore.getState().bulkSaveProgress).toBeNull();
  });
});

// Task 3.3 (R3.2 / N3): `archive-progress` carries no accountId/mailbox today
// and `_archiveGroup`'s listener paints any event's `lastUid` as long as the
// group it was called for is the account/mailbox on screen (`paintsIds`) -
// it never checks which run actually produced the event. A scheduled backup
// emits the same event stream (`archive::run_with_backup`), so a backup uid
// for a completely different account can land in the active account's
// archived-id set. `lastUid` itself is already camelCase at base (explicit
// `#[serde(rename = "lastUid")]`), so a pure case-reading RED would pass
// today; this is the genuine RED for this consumer - the missing keying.
describe('saveEmailsLocally - archive-progress is keyed by operation (R3.2 / N3)', () => {
  it("does not paint a concurrent backup run's lastUid into this group's archived ids", async () => {
    // Unified view: `_foldVaultGroup`'s spans branch MERGES the DB read into
    // the store's archivedEmailIds instead of overwriting it (the single-
    // folder branch overwrites, which would hide the event-painted state
    // behind the DB mock regardless of this fix). A merge preserves whatever
    // the event listener painted, so this is the shape that actually proves
    // the listener itself did not paint the stray uid.
    mockGetArchivedEmailIds.mockImplementation(async (accountId, mailbox) => (
      accountId === LUKE.id && mailbox === 'INBOX' ? new Set([99]) : new Set()
    ));
    mockTauriInvoke.mockImplementation(async (cmd, args) => {
      if (cmd !== 'archive_emails') return undefined;
      // The events Rust emits mid-run, before the command's own reply
      // resolves: one legitimately belonging to this group, one stray from
      // a scheduled backup on an unrelated account.
      eventHandlers['archive-progress']?.({
        payload: {
          total: 1, completed: 1, errors: 0, active: true, lastUid: 99,
          operation: 'archive', accountId: args.accountId, mailbox: args.mailbox,
        },
      });
      eventHandlers['archive-progress']?.({
        payload: {
          total: 1, completed: 1, errors: 0, active: true, lastUid: 555,
          operation: 'backup', accountId: 'someone-elses-account', mailbox: 'Other',
        },
      });
      return { total: args.uids.length, completed: args.uids.length, errors: 0, active: false };
    });

    const rows = [row(99, { _accountId: LUKE.id, _mailbox: 'INBOX' })];
    unified(rows);

    await saveEmailsLocally(rows);

    const { archivedEmailIds } = useMailStore.getState();
    expect(archivedEmailIds.has(`${LUKE.id}:INBOX:99`)).toBe(true);
    expect(archivedEmailIds.has(`${LUKE.id}:INBOX:555`)).toBe(false);
  });
});

// Archiving never ends in an error: what the server would not give now is
// journalled and finished by the replay.
describe('saveEmailsLocally - a message that could not be read', () => {
  const [a, b] = [row(1), row(2)];
  const progress = () => useMailStore.getState().bulkSaveProgress;
  const owed = { op: 'archive', accountId: VADER.id, mailbox: 'INBOX' };
  const answer = (fn) => mockTauriInvoke.mockImplementation(async (cmd, args) => (cmd === 'archive_emails' ? fn(args) : undefined));

  it('journals before it asks, tries again quietly and clears what landed', async () => {
    let tries = 0;
    answer(({ uids }) => {
      expect(mockQueueOp).toHaveBeenCalledWith({ ...owed, uids: [1] });
      if (++tries === 1) {
        eventHandlers['archive-progress']({ payload: { total: 1, completed: 0, errors: 1, operation: 'archive', accountId: VADER.id, mailbox: 'INBOX' } });
        expect(progress()).toMatchObject({ errors: 0, active: true });
        return { total: 1, completed: 0, errors: 1, lastError: 'connection lost' };
      }
      return { total: uids.length, completed: uids.length, errors: 0 };
    });
    await saveEmailsLocally([a]);
    expect(tries).toBe(2);
    expect(progress()).toEqual({ total: 1, completed: 1, errors: 0, active: false });
    expect(mockClearOps).toHaveBeenCalledWith({ ...owed, uids: [1] });
  });

  it('keeps what never landed queued, and asks again only for that', async () => {
    mockGetArchivedEmailIds.mockResolvedValue(new Set([1]));
    answer(({ uids }) => ({ total: uids.length, completed: uids.includes(1) ? 1 : 0, errors: 1, lastError: 'connection lost' }));
    await saveEmailsLocally([a, b]);
    expect(archiveCalls().map(c => c.uids).slice(0, 2)).toEqual([[1, 2], [2]]);
    expect(progress()).toEqual({ total: 2, completed: 1, errors: 0, queued: 1, active: false });
    expect(mockClearOps.mock.calls).toEqual([[{ ...owed, uids: [1] }]]);
  });

  it('takes out a message the server no longer has, saying nothing', async () => {
    useMailStore.setState({ emails: [a, b], serverUids: serverUids([1, 2], { complete: true }) });
    mockGetArchivedEmailIds.mockResolvedValue(new Set([1]));
    answer(() => ({ total: 2, completed: 1, errors: 1, gone: [2] }));
    await saveEmailsLocally([a, b]);
    expect(archiveCalls()).toHaveLength(1);
    expect(progress()).toEqual({ total: 1, completed: 1, errors: 0, active: false });
    expect(useMailStore.getState().emails.map(e => e.uid)).toEqual([1]);
    expect(mockClearOps).toHaveBeenCalledWith({ ...owed, uids: [1, 2] });
  });

  it('asks nothing while offline: it waits for the link', async () => {
    const { useConnectivityStore } = await import('../../../stores/connectivityStore');
    useConnectivityStore.setState({ online: false });
    try {
      answer(() => ({ total: 1, completed: 0, errors: 1, lastError: 'offline' }));
      await saveEmailsLocally([a]);
      expect(archiveCalls()).toHaveLength(1);
      expect(progress()).toEqual({ total: 1, completed: 0, errors: 0, queued: 1, active: false });
    } finally {
      useConnectivityStore.setState({ online: true });
    }
  });

  it('Cancel takes the queued archive back', async () => {
    answer(() => { useMailStore.setState({ bulkSaveProgress: null }); return { total: 1, completed: 0, errors: 1 }; });
    await saveEmailsLocally([a]);
    expect(archiveCalls()).toHaveLength(1);
    expect(progress()).toBeNull();
    expect(mockClearOps).toHaveBeenCalledWith({ ...owed, uids: [1] });
  });
});
