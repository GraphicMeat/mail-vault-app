// A delete the native worker refuses for want of identity (a row cached before
// the identity existed, a search hit) is proved from the header cache, or after
// a resync of its mailbox, and runs again.
import { it, expect, vi, beforeEach } from 'vitest';
vi.mock('../../rowVerdicts', async (original) => ({
  ...(await original()),
  annotateRowAlerts: (rows) => rows,
}));
const native = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock('../../BulkOperationManager.js', async (original) => ({
  ...(await original()),
  bulkOperationManager: { start: (...a) => native.start(...a) },
}));
// No message here has a copy in another folder.
vi.mock('../../../stores/viewStore', async (original) => ({
  ...(await original()),
  otherCopies: async () => ({ rows: [], unproved: 0 }),
}));
import {
  ACCOUNT,
  prime,
  serverMsg,
  useMailStore,
  purgeEverywhere,
  purgeEverywhereReporting,
  mockSyncNow,
  mockWaitForSync,
  mockGetEmailHeadersByUids,
  mockGetEmailHeadersMeta,
  mockSearch,
} from './purgeEverywhereHarness';
import { retryAfterResync } from '../purgeResync.js';
import { captureBulkScope } from '../../bulkSelection';
import '../bindStoreActions';

const MAILBOX = 'INBOX.Spam';
// The selection key of a row of the open folder: account, folder and uid.
const k = (uid) => `${ACCOUNT.id}:${MAILBOX}:${uid}`;
const identity = { accountId: ACCOUNT.id, mailbox: MAILBOX, uidValidity: 1, originHash: 'A' };
// What an old cache hands the list: no native identity on the row.
const bare = (uid) => serverMsg(uid);
const refused = (hint, lastError = 'errors.bulkIdentityUncertain') => ({
  accountId: hint.accountId, mailbox: hint.mailbox, uid: hint.uid,
  proof: null, refused: true, skipped: false, needsResync: true, lastError,
  server: 'pending', local: 'pending', mirror: 'pending',
});
const done = (hint) => ({
  ...refused(hint), refused: false, needsResync: false, lastError: undefined,
  proof: { kind: 'server' }, server: 'complete', local: 'complete',
});
const counts = (deleted, failed, needsResync) => ({ deleted, failed, queuedBackup: 0, needsResync });
// The worker refuses a hint with no identity, and runs one that carries it.
function worker(lastError) {
  native.start.mockImplementation(async ({ scope }) => {
    const ok = scope.targetHints.every((hint) => hint.nativeIdentity);
    return {
      status: 'complete',
      result: ok ? counts(scope.keys.length, 0, 0) : counts(0, scope.keys.length, 1),
      outcomes: scope.targetHints.map((hint) => ({
        hint, target: ok ? done(hint) : refused(hint, lastError),
      })),
    };
  });
}
beforeEach(() => {
  native.start.mockReset();
  worker();
  prime({ emails: [bare(1), bare(2)] });
  useMailStore.setState({
    selectedEmailSnapshots: new Map(), selectedEmailIds: new Set(), error: null,
    undo: null, mailboxScope: null, localFolders: {},
  });
  mockGetEmailHeadersMeta.mockResolvedValue({ uidValidity: 1, nativeIdentity: identity });
  mockGetEmailHeadersByUids.mockImplementation(async (_a, _m, uids) => uids.map(bare));
});

it('re-proves the refused row from the header cache by Message-ID and deletes it', async () => {
  const result = await purgeEverywhere([k(1)]);
  expect(mockSyncNow).not.toHaveBeenCalled();
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(native.start.mock.calls[1][0].scope.targetHints[0]).toMatchObject({
    uid: 1, messageId: 'm1@mock', nativeIdentity: { originHash: 'A' },
  });
  expect(result).toEqual(counts(1, 0, 0));
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
});

it('resyncs the mailbox when the cache cannot prove the row, then deletes it', async () => {
  mockGetEmailHeadersMeta.mockResolvedValueOnce({ uidValidity: 1, nativeIdentity: null });
  const result = await purgeEverywhere([k(1)]);
  expect(mockSyncNow).toHaveBeenCalledTimes(1);
  expect(mockSyncNow.mock.calls[0][1]).toBe(MAILBOX);
  expect(mockWaitForSync).toHaveBeenCalledWith(7, expect.any(Number));
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(native.start.mock.calls[1][0].scope.targetHints[0]).toMatchObject({
    uid: 1, messageId: 'm1@mock', nativeIdentity: { originHash: 'A' },
  });
  expect(result).toEqual(counts(1, 0, 0));
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
});

// A search hit past the cached window: the cache holds no row for its uid, so
// the folder's identity stands in. The worker checks UIDVALIDITY and the
// Message-ID at that uid on the server before it deletes anything.
it('proves a search hit the cache never held by its folder identity', async () => {
  mockGetEmailHeadersByUids.mockResolvedValue([]);
  const result = await purgeEverywhere([k(1)]);
  expect(mockSyncNow).not.toHaveBeenCalled();
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(native.start.mock.calls[1][0].scope.targetHints[0]).toMatchObject({
    uid: 1, messageId: 'm1@mock', nativeIdentity: identity,
  });
  expect(result).toEqual(counts(1, 0, 0));
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
});

it('never retries a row whose Message-ID changed under the uid', async () => {
  mockGetEmailHeadersByUids.mockResolvedValue([{ ...bare(1), messageId: 'stranger@mock' }]);
  const result = await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(1);
  // Counted as changed on the server: not a server failure, and no resync helps.
  expect(result).toEqual({ ...counts(0, 0, 0), changed: 1 });
  expect(useMailStore.getState().emails.map((e) => e.uid).sort()).toEqual([1, 2]);
});

// The verdict callers key on: a uid the cache shows holding another message is
// refused as changed, not left looking like a wait for identity.
it('files a uid the cache shows holding another message as changed', async () => {
  mockGetEmailHeadersByUids.mockResolvedValue([{ ...bare(1), messageId: 'stranger@mock' }]);
  const hint = { accountId: ACCOUNT.id, mailbox: MAILBOX, uid: 1, nativeIdentity: null,
    messageIdPresent: true, messageId: 'm1@mock', graphId: null, jmapId: null };
  const operation = { result: counts(0, 1, 1), outcomes: [{ hint, target: refused(hint) }] };
  const judged = await retryAfterResync(operation, { accountId: ACCOUNT.id, mailbox: MAILBOX, keys: [k(1)], targetHints: [hint] });
  expect(judged.outcomes[0].target.lastError).toBe('errors.bulkIdentityChanged');
  expect(mockSyncNow).not.toHaveBeenCalled();
  expect(native.start).not.toHaveBeenCalled();
});

// A refusal still unproved after the resync is queued (messageMutations
// `_purgeQueueable`): the row stays gone and a later replay tries again.
it('keeps the refusal queued when the resync fails', async () => {
  mockGetEmailHeadersMeta.mockResolvedValue({ uidValidity: 1, nativeIdentity: null });
  mockWaitForSync.mockResolvedValue({ success: false });
  const result = await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ queued: 1 });
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
});

// Spam often carries no Message-ID. A row cached before native identity is
// proved by the cache row at its uid showing the same message (subject, date,
// sender), bound to the folder's generation; the worker deletes a uid with no
// expected Message-ID only under that generation.
const noMid = (uid, extra = {}) => ({ ...bare(uid), messageId: undefined, ...extra });
it('deletes a row with no Message-ID once the cache shows the same message at its uid', async () => {
  prime({ emails: [noMid(1), bare(2)] });
  mockGetEmailHeadersByUids.mockImplementation(async (_a, _m, uids) => uids.map((uid) => noMid(uid)));
  const result = await purgeEverywhereReporting([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(native.start.mock.calls[1][0].scope.targetHints[0]).toMatchObject({ uid: 1, nativeIdentity: { originHash: 'A' } });
  expect(result).toMatchObject(counts(1, 0, 0));
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
  expect(useMailStore.getState().error).toBeNull();
});

it('resyncs first when the cache cannot prove a row with no Message-ID', async () => {
  prime({ emails: [noMid(1), bare(2)] });
  mockGetEmailHeadersMeta.mockResolvedValueOnce({ uidValidity: 1, nativeIdentity: null });
  mockGetEmailHeadersByUids.mockImplementation(async (_a, _m, uids) => uids.map((uid) => noMid(uid)));
  const result = await purgeEverywhere([k(1)]);
  expect(mockSyncNow).toHaveBeenCalledTimes(1);
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject(counts(1, 0, 0));
});

it('proves a row that lost its Message-ID field by the cached row, dates spelled apart', async () => {
  prime({ emails: [noMid(1), bare(2)] });
  mockGetEmailHeadersByUids.mockImplementation(async (_a, _m, uids) => uids.map((uid) => ({
    ...bare(uid), date: Date.parse('2026-08-01T10:00:00Z'), from: { address: 'THEM@mock.test' },
  })));
  const result = await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(native.start.mock.calls[1][0].scope.targetHints[0]).toMatchObject({ uid: 1, messageId: 'm1@mock', nativeIdentity: { originHash: 'A' } });
  expect(result).toMatchObject(counts(1, 0, 0));
});

it('proves a no-Message-ID message deleted from the reader', async () => {
  const open = noMid(1);
  prime({ emails: [bare(2)] });
  useMailStore.setState({ selectedEmail: open });
  mockGetEmailHeadersByUids.mockImplementation(async (_a, _m, uids) => uids.map((uid) => noMid(uid)));
  // What the reader (ThreadView) hands the purge: a scope captured from the open row.
  const result = await purgeEverywhere([k(1)], { scope: captureBulkScope([k(1)], useMailStore.getState(), [open]) });
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject(counts(1, 0, 0));
});

it('never proves a row with no Message-ID by another message at its uid', async () => {
  prime({ emails: [noMid(1), bare(2)] });
  mockGetEmailHeadersByUids.mockImplementation(async (_a, _m, uids) => uids.map((uid) => noMid(uid, { subject: 'Other' })));
  await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(useMailStore.getState().emails.map((e) => e.uid).sort()).toEqual([1, 2]);
});

it('never proves a row with no Message-ID by its folder identity alone', async () => {
  prime({ emails: [noMid(1), bare(2)] });
  mockGetEmailHeadersByUids.mockResolvedValue([]);
  await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(1);
});

it('does not resync when the worker saw the identity change', async () => {
  worker('errors.bulkIdentityChanged');
  await purgeEverywhere([k(1)]);
  expect(mockSyncNow).not.toHaveBeenCalled();
  expect(native.start).toHaveBeenCalledTimes(1);
});

it('does not retry when the resynced cache still carries no identity', async () => {
  mockGetEmailHeadersByUids.mockImplementation(async (_a, _m, uids) => uids.map(bare));
  mockGetEmailHeadersMeta.mockResolvedValue({ uidValidity: 1, nativeIdentity: null });
  const result = await purgeEverywhere([k(1)]);
  expect(mockSyncNow).toHaveBeenCalledTimes(1);
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ queued: 1 });
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
});

// The search Rokas ran in All Inboxes: vault-lane hits across two accounts
// whose server copies already left INBOX (a delete to Trash earlier, another
// client). Each is a body-cache copy: no native identity, not archived. Delete
// everywhere on them lands; nothing is reported.
it('deletes vault-lane search hits across accounts in All Inboxes without a warning', async () => {
  const OTHER = { id: '22222222-2222-4222-8222-222222222222', email: 'two@mock.test' };
  const hit = (account, uid) => ({
    ...serverMsg(uid), _accountId: account.id, _mailbox: 'INBOX', vaultDir: 'INBOX',
    isLocal: true, source: 'local', isArchived: false,
  });
  const hits = [hit(ACCOUNT, 581), hit(ACCOUNT, 585), hit(OTHER, 31712)];
  useMailStore.setState({
    accounts: [ACCOUNT, OTHER], activeMailbox: 'UNIFIED', emails: [], sentEmails: [], localEmails: [],
    selectedEmailIds: new Set(), selectedEmailSnapshots: new Map(),
  });
  mockSearch.searchResults = hits;
  mockGetEmailHeadersByUids.mockResolvedValue([]);
  mockGetEmailHeadersMeta.mockImplementation(async (accountId, mailbox) => ({
    uidValidity: 1, nativeIdentity: { accountId, mailbox, uidValidity: 1, originHash: 'A' },
  }));
  useMailStore.getState().setEmailsSelected(hits, true);
  expect(useMailStore.getState().selectedEmailIds.size).toBe(3);
  const result = await useMailStore.getState().purgeSelectedEverywhere();
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(native.start.mock.calls[1][0].scope.keys).toHaveLength(3);
  expect(result).toMatchObject({ deleted: 3, failed: 0, needsResync: 0 });
  expect(useMailStore.getState().error).toBeNull();
});

// Field report: an All Inboxes search hit (vault INBOX copy; its server copy
// already moved to Trash) opened in the reader. Delete everywhere must reach
// the worker with that copy's own hint, not drop it before sending.
it('sends a reader delete of an All Inboxes vault search hit to the worker', async () => {
  const hit = {
    ...serverMsg(31871), _accountId: ACCOUNT.id, _mailbox: 'INBOX', vaultDir: 'INBOX',
    isLocal: true, source: 'local', isArchived: true,
  };
  useMailStore.setState({
    accounts: [ACCOUNT], activeMailbox: 'UNIFIED', emails: [], sentEmails: [], localEmails: [],
    selectedEmailIds: new Set(), selectedEmailSnapshots: new Map(), selectedEmail: hit,
  });
  mockSearch.searchResults = [hit];
  mockGetEmailHeadersByUids.mockResolvedValue([]);
  mockGetEmailHeadersMeta.mockImplementation(async (accountId, mailbox) => ({
    uidValidity: 1, nativeIdentity: { accountId, mailbox, uidValidity: 1, originHash: 'A' },
  }));
  const state = useMailStore.getState();
  const key = (await import('../../../stores/slices/unifiedHelpers')).selectionKey(hit, state);
  await purgeEverywhere([key], { scope: captureBulkScope([key], state, [hit]) });
  expect(native.start).toHaveBeenCalled();
  expect(native.start.mock.calls[0][0].scope.targetHints).toEqual([
    expect.objectContaining({ accountId: ACCOUNT.id, mailbox: 'INBOX', uid: 31871, messageId: 'm31871@mock' }),
  ]);
});

// The corner panel already said the run was done: a second run must not start its bar over.
it('runs the retry after a resync outside the corner panel', async () => {
  mockGetEmailHeadersMeta.mockResolvedValue({ uidValidity: 1, nativeIdentity: identity });
  await purgeEverywhere([k(1), k(2)]);
  expect(native.start.mock.calls.map(([run]) => !!run.panel)).toEqual([true, false]);
});
