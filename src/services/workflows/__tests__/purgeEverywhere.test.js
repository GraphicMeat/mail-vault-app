// Presentation replacement for decisions now covered by the native42-case oracle.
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
const views = vi.hoisted(() => ({ otherCopies: vi.fn(), refreshOpenView: vi.fn() }));
vi.mock('../../../stores/viewStore', () => ({
  otherCopies: (...a) => views.otherCopies(...a),
  scheduleViewCountsRefresh: () => {},
  useViewStore: { getState: () => ({ refreshOpenView: views.refreshOpenView }) },
}));
import {
  ACCOUNT,
  prime,
  serverMsg,
  useMailStore,
  purgeEverywhere,
  purgeEverywhereReporting,
  bulkDeleteFromServer,
  replayPurge,
  hideQueuedDeletes,
  showQueuedRows,
  mockQueueOp,
  mockClearOps,
  mockNoteOpFailure,
  mockReadOps,
  mockDeleteQueueSubmit,
  mockGraphDeleteMessage,
  mockMaildirDeleteMany,
  mockBackupPurgeUids,
  mockSaveEmailHeaders,
  mockRemoveSearchResults,
  mockGetEmailHeadersMeta,
  setDeleteUndo,
  mockRestoreMessages,
  mockSearch,
} from './purgeEverywhereHarness';
import { captureBulkScope } from '../../bulkSelection.js';
import { captureSelectionSnapshot } from '../../headerIdentity.js';
import '../bindStoreActions';
// The selection key of a row of the open folder: account, folder and uid.
const k = (uid, mailbox = 'INBOX.Spam') => `${ACCOUNT.id}:${mailbox}:${uid}`;
const row = (uid) => ({
  ...serverMsg(uid),
  _nativeIdentity: {
    accountId: ACCOUNT.id,
    mailbox: 'INBOX.Spam',
    uidValidity: 1,
    originHash: 'A',
  },
});
// The daemon's final word: the message it found is not the one selected.
const refused = (hint) => ({
  accountId: hint.accountId,
  mailbox: hint.mailbox,
  uid: hint.uid,
  proof: null,
  refused: true,
  skipped: false,
  server: 'pending',
  local: 'pending',
  mirror: 'pending',
  lastError: 'errors.bulkIdentityChanged',
});
function outcome(scope, fail = false) {
  return {
    status: 'complete',
    result: {
      deleted: fail ? 0 : scope.keys.length,
      failed: fail ? scope.keys.length : 0,
      queuedBackup: 0,
      needsResync: 0,
    },
    outcomes: scope.targetHints.map((hint) => ({
      hint,
      target: fail
        ? refused(hint)
        : {
            ...refused(hint),
            refused: false,
            proof: { kind: 'server' },
            server: 'complete',
            local: 'complete',
          },
    })),
  };
}
// A proved copy of row `uid` in the folder All, as `otherCopies` names it.
const copyOf = (uid) => ({ uid: 39 + uid, _accountId: ACCOUNT.id, _mailbox: 'All', accountId: ACCOUNT.id, mailbox: 'All', messageId: `m${uid}@mock`, source: 'local', identityPending: true, copyOf: { mailbox: 'INBOX.Spam', uid } });
beforeEach(() => {
  views.otherCopies.mockReset().mockResolvedValue({ rows: [], unproved: 0 });
  views.refreshOpenView.mockReset();
  native.start
    .mockReset()
    .mockImplementation(async ({ scope }) => outcome(scope));
  prime({ emails: [row(1), row(2)] });
  useMailStore.setState({
    selectedEmailSnapshots: new Map(),
    selectedEmailIds: new Set(),
    error: null,
    undo: null,
    mailboxScope: null,
    localFolders: {},
  });
});
it('starts once with original hints and leaves all mail decisions native', async () => {
  const result = await purgeEverywhere([k(1)]);
  expect(result.deleted).toBe(1);
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(native.start.mock.calls[0][0].scope.targetHints[0]).toMatchObject({
    uid: 1,
    messageId: 'm1@mock',
    nativeIdentity: { originHash: 'A' },
  });
  expect(mockDeleteQueueSubmit).not.toHaveBeenCalled();
  expect(mockGraphDeleteMessage).not.toHaveBeenCalled();
  expect(mockMaildirDeleteMany).not.toHaveBeenCalled();
  expect(mockBackupPurgeUids).not.toHaveBeenCalled();
  expect(mockSaveEmailHeaders).not.toHaveBeenCalled();
});
// "Every copy that can be proved": a view lists a message once, by one of its
// copies, and only that one was deleted. The others took its place in the list.
it('takes the copies in other folders too, hidden at once and told as one message', async () => {
  views.otherCopies.mockResolvedValue({ rows: [copyOf(1)], unproved: 0 });
  const hidden = [];
  native.start.mockImplementation(async ({ scope }) => {
    hidden.push([...useMailStore.getState().deleteTombstones].sort());
    return outcome(scope);
  });
  const result = await purgeEverywhere([k(1)]);
  expect(views.otherCopies).toHaveBeenCalledWith([
    { accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uid: 1, messageId: 'm1@mock', nativeIdentity: expect.objectContaining({ originHash: 'A' }) },
  ]);
  // The message itself first; its copy once the daemon proved it.
  expect(native.start.mock.calls.map(([op]) => op.scope.keys)).toEqual([[k(1)], [k(40, 'All')]]);
  expect(hidden[0]).toEqual([`${ACCOUNT.id}|All|40`, `${ACCOUNT.id}|INBOX.Spam|1`]);
  expect(mockQueueOp.mock.calls.map(([op]) => [op.mailbox, op.uids])).toEqual([['INBOX.Spam', [1]], ['All', [40]]]);
  expect(result).toMatchObject({ deleted: 1, failed: 0 });
  // The open view is run again when the job ends, without a switch away.
  await vi.waitFor(() => expect(views.refreshOpenView).toHaveBeenCalled());
});
it('leaves a copy alone when the message it is of was not proved', async () => {
  views.otherCopies.mockResolvedValue({ rows: [copyOf(1)], unproved: 0 });
  native.start.mockImplementation(async ({ scope }) => outcome(scope, true));
  await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(mockQueueOp.mock.calls.map(([op]) => op.mailbox)).toEqual(['INBOX.Spam']);
  expect(useMailStore.getState().deleteTombstones.size).toBe(0);
});
it('takes the copies of a message that had already left its folder', async () => {
  views.otherCopies.mockResolvedValue({ rows: [copyOf(1)], unproved: 0 });
  native.start.mockImplementationOnce(async ({ scope }) => {
    const run = outcome(scope);
    for (const { target } of run.outcomes) Object.assign(target, { alreadyGone: true, skipped: true, proof: null });
    return run;
  });
  await purgeEverywhere([k(1)]);
  expect(native.start.mock.calls.map(([op]) => op.scope.keys)).toEqual([[k(1)], [k(40, 'All')]]);
});
it('never takes a copy that names another message, or no message of the purge', async () => {
  views.otherCopies.mockResolvedValue({ unproved: 0, rows: [
    { ...copyOf(1), messageId: 'other@mock' },
    { ...copyOf(1), uid: 41, messageId: null },
    { ...copyOf(1), uid: 42, copyOf: undefined },
    { ...copyOf(1), uid: 43, copyOf: { mailbox: 'INBOX.Spam', uid: 2 } },
  ] });
  await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(native.start.mock.calls[0][0].scope.keys).toEqual([k(1)]);
});
it('tells how many possible copies stayed because nothing proved them', async () => {
  views.otherCopies.mockResolvedValue({ rows: [copyOf(1)], unproved: 3 });
  expect(await purgeEverywhere([k(1)])).toMatchObject({ deleted: 1, failed: 0, copiesKept: 3 });
});
it('says so when the copies could not be looked up', async () => {
  views.otherCopies.mockResolvedValue({ rows: [], unproved: 0, unchecked: true });
  expect(await purgeEverywhere([k(1)])).toMatchObject({ deleted: 1, failed: 0, copiesUnchecked: true });
  views.otherCopies.mockResolvedValue({ rows: [], unproved: 0 });
  expect(await purgeEverywhere([k(2)])).not.toHaveProperty('copiesUnchecked');
});
// The vault's own copies: the daemon names the ones it left with each message (`keptTwins`).
it('tells of the vault copies the daemon left, each once and none that went after all', async () => {
  const kept = (...twins) => native.start.mockImplementation(async ({ scope }) => {
    const run = outcome(scope);
    // The daemon's own figure is of one run: the copy below was still there in the first.
    run.result.copiesKept = twins.length;
    for (const { target } of run.outcomes) target.keptTwins = twins;
    return run;
  });
  kept({ mailbox: 'All', uid: 40 }, { mailbox: 'All', uid: 50 });
  views.otherCopies.mockResolvedValue({ rows: [copyOf(1)], unproved: 0 });
  expect(await purgeEverywhere([k(1), k(2)])).toMatchObject({ deleted: 2, copiesKept: 1 });
  // The look-up counted the same copy: not one more.
  prime({ emails: [row(1), row(2)] });
  views.otherCopies.mockResolvedValue({ rows: [], unproved: 1 });
  kept({ mailbox: 'All', uid: 50 });
  expect(await purgeEverywhere([k(1)])).toMatchObject({ copiesKept: 1 });
  prime({ emails: [row(1), row(2)] });
  views.otherCopies.mockResolvedValue({ rows: [copyOf(1)], unproved: 0 });
  kept({ mailbox: 'All', uid: 40 });
  expect(await purgeEverywhere([k(1)])).not.toHaveProperty('copiesKept');
});
it('looks up copies only of the messages the purge acts on', async () => {
  // Row 2 is another message now than the one captured: it is not a target.
  const scope = captureBulkScope([k(1), k(2)], useMailStore.getState());
  prime({ emails: [row(1), { ...row(2), messageId: 'replaced@mock' }] });
  await purgeEverywhere(scope.keys, { scope });
  expect(views.otherCopies.mock.calls[0][0].map(({ uid }) => uid)).toEqual([1]);
});
it('restores the exact refused optimistic row and lifts its tombstone', async () => {
  native.start.mockImplementation(async ({ scope }) => outcome(scope, true));
  await purgeEverywhere([k(1)]);
  // A refusal is the daemon's verdict, not a hiccup: no retry, and nothing
  // stays owed: the journal entry written before the run is cleared.
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(mockClearOps).toHaveBeenCalledWith(expect.objectContaining({ op: 'purge', uids: [1] }));
  expect(
    useMailStore
      .getState()
      .emails.map((e) => e.uid)
      .sort()
  ).toEqual([1, 2]);
  expect(useMailStore.getState().deleteTombstones.size).toBe(0);
});
// A row that outlived the first delete (a ghost the list or the cache put
// back) is deleted again: the daemon finds the message already gone and answers
// a skipped, `alreadyGone` target. That is proof the message is gone, so the row
// stays out of the list instead of being put back as a refused delete.
it('keeps the row gone when the daemon found the message already deleted', async () => {
  native.start.mockImplementation(async ({ scope }) => ({
    status: 'complete',
    result: { deleted: 1, failed: 0, queuedBackup: 0, needsResync: 0 },
    outcomes: scope.targetHints.map((hint) => ({
      hint,
      target: { ...refused(hint), refused: false, skipped: true, alreadyGone: true },
    })),
  }));
  const result = await purgeEverywhere([k(1)]);
  expect(result).toEqual({ deleted: 1, failed: 0, queuedBackup: 0, needsResync: 0 });
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
  expect(useMailStore.getState().deleteTombstones.size).toBe(1);
});
// A uid the server no longer holds (Gmail's Trash expiry, a delete in another
// client) comes back from the daemon as already gone: deleted, with no toast.
it('says nothing about a delete of a message the server no longer held', async () => {
  native.start.mockImplementation(async ({ scope }) => ({
    status: 'complete',
    result: { deleted: 1, failed: 0, queuedBackup: 0, needsResync: 0 },
    outcomes: scope.targetHints.map((hint) => ({
      hint,
      target: { ...refused(hint), refused: false, skipped: true, alreadyGone: true },
    })),
  }));
  await purgeEverywhereReporting([k(1)]);
  expect(useMailStore.getState().error).toBeNull();
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
});
// Another message now holds the uid: refused as changed. The toast says so, not
// that the server failed, and not that a resync would help.
it('reports a refused-as-changed target as changed on the server, not a server failure', async () => {
  native.start.mockImplementation(async ({ scope }) => ({
    status: 'complete',
    result: { deleted: 0, failed: 1, queuedBackup: 0, needsResync: 1 },
    outcomes: scope.targetHints.map((hint) => ({ hint, target: { ...refused(hint), needsResync: true } })),
  }));
  const result = await purgeEverywhereReporting([k(1)]);
  expect(result).toMatchObject({ deleted: 0, failed: 0, changed: 1, needsResync: 0 });
  const message = useMailStore.getState().error;
  expect(message).toContain('1 had changed on the server, so nothing was deleted');
  expect(message).not.toMatch(/could not be deleted|resync/);
  expect(useMailStore.getState().emails.map((e) => e.uid).sort()).toEqual([1, 2]);
});
it('refreshes and restores conservatively when A outcomes were replaced by B', async () => {
  native.start.mockResolvedValue({
    status: 'complete',
    result: { deleted: 1, failed: 0, queuedBackup: 0, needsResync: 0 },
    outcomes: [],
  });
  await purgeEverywhere([k(1)]);
  expect(useMailStore.getState().emails.some((e) => e.uid === 1)).toBe(true);
  expect(useMailStore.getState().loadEmails).toHaveBeenCalled();
});
it('does not restore original A over a new original identity under the same key', async () => {
  native.start.mockImplementation(async ({ scope }) => {
    useMailStore.setState({
      emails: [
        {
          ...row(1),
          messageId: 'B',
          _nativeIdentity: { ...row(1)._nativeIdentity, originHash: 'B' },
        },
      ],
    });
    return outcome(scope, true);
  });
  await purgeEverywhere([k(1)]);
  expect(useMailStore.getState().emails.map((e) => e.messageId)).toEqual(['B']);
  expect(useMailStore.getState().deleteTombstones.size).toBe(0);
});
it('keeps a fresh tick made during the awaited operation', async () => {
  native.start.mockImplementation(async ({ scope }) => {
    useMailStore.getState().toggleEmailSelection(2);
    return outcome(scope);
  });
  await purgeEverywhere([k(1)]);
  expect([...useMailStore.getState().selectedEmailIds]).toEqual([k(2)]);
});
it('preserves offscreen original companions without borrowing a later cache row', async () => {
  const hint = captureSelectionSnapshot(row(1), ACCOUNT.id, 'INBOX.Spam');
  useMailStore.setState({
    emails: [],
    selectedEmailIds: new Set([k(1)]),
    selectedEmailSnapshots: new Map([[k(1), hint]]),
  });
  await purgeEverywhere([k(1)]);
  expect(native.start.mock.calls[0][0].scope.targetHints).toEqual([hint]);
});
it('freezes clicked proof before any Undo or async preparation', async () => {
  const scope = captureBulkScope([k(1)], useMailStore.getState(), [row(1)]);
  useMailStore.setState({ emails: [{ ...row(1), messageId: 'B' }] });
  await purgeEverywhere([k(1)], { scope });
  expect(native.start.mock.calls[0][0].scope.targetHints[0].messageId).toBe(
    'm1@mock'
  );
  expect(useMailStore.getState().emails[0].messageId).toBe('B');
});
it('does not overwrite another view or cache after a switched account', async () => {
  native.start.mockImplementation(async ({ scope }) => {
    useMailStore.setState({
      activeAccountId: 'B',
      activeMailbox: 'Sent',
      emails: [{ uid: 1, messageId: 'B' }],
      savedEmailIds: new Set([9]),
      totalEmails: 1,
    });
    return outcome(scope, true);
  });
  await purgeEverywhere([k(1)]);
  expect(useMailStore.getState().emails).toMatchObject([
    { uid: 1, messageId: 'B' },
  ]);
  expect([...useMailStore.getState().savedEmailIds]).toEqual([9]);
  expect(mockSaveEmailHeaders).not.toHaveBeenCalled();
});
it('closes the matching reader and prunes exact search scopes', async () => {
  useMailStore.setState({
    selectedEmail: row(1),
    selectedEmailId: k(1),
    selectedThread: null,
  });
  await purgeEverywhere([k(1)]);
  expect(useMailStore.getState().selectedEmailId).not.toBe(k(1));
  expect(mockRemoveSearchResults).toHaveBeenCalledWith([
    `${ACCOUNT.id}|INBOX.Spam|1`,
  ]);
});
it('clears Undo and reports four partial counters as warning, clean success silently', async () => {
  useMailStore.setState({ undo: { canUndo: true } });
  await purgeEverywhereReporting([k(1)]);
  expect(useMailStore.getState().undo).toBeNull();
  expect(useMailStore.getState().error).toBeNull();
  // A skipped target (not one refused as changed): the daemon's counters pass through.
  native.start.mockImplementation(async ({ scope }) => ({
    ...outcome(scope, true),
    outcomes: scope.targetHints.map((hint) => ({ hint, target: { ...refused(hint), refused: false, skipped: true, lastError: null } })),
    result: { deleted: 1, failed: 1, queuedBackup: 2, needsResync: 3 },
  }));
  const result = await purgeEverywhereReporting([k(2)]);
  expect(result).toEqual({
    deleted: 1,
    failed: 1,
    queuedBackup: 2,
    needsResync: 3,
  });
  expect(useMailStore.getState().errorType).toBe('warning');
  expect(useMailStore.getState().errorTypeFor).toBe(
    useMailStore.getState().error
  );
});
it('retains Sent and unified same-UID original identities separately', async () => {
  const inbox = {
    ...row(1),
    _accountId: ACCOUNT.id,
    _mailbox: 'INBOX',
    _nativeIdentity: { ...row(1)._nativeIdentity, mailbox: 'INBOX' },
  };
  const sent = {
    ...row(1),
    _accountId: ACCOUNT.id,
    _mailbox: 'Sent',
    _fromSentFolder: true,
    _nativeIdentity: { ...row(1)._nativeIdentity, mailbox: 'Sent' },
  };
  useMailStore.setState({
    activeMailbox: 'UNIFIED',
    emails: [inbox],
    sentEmails: [sent],
  });
  await purgeEverywhere([`${ACCOUNT.id}:INBOX:1`, `${ACCOUNT.id}:Sent:1`], {
    rows: [inbox, sent],
  });
  expect(
    native.start.mock.calls[0][0].scope.targetHints.map((h) => h.mailbox)
  ).toEqual(['INBOX', 'Sent']);
  expect(native.start).toHaveBeenCalledTimes(1);
});
it('keeps an unproved selected target unresolved instead of sampling a visible replacement', async () => {
  useMailStore.setState({
    selectedEmailIds: new Set([k(1)]),
    selectedEmailSnapshots: new Map([[k(1), null]]),
  });
  await purgeEverywhere([k(1)]);
  expect(native.start.mock.calls[0][0].scope.targetHints).toEqual([]);
  expect(useMailStore.getState().emails.some((e) => e.uid === 1)).toBe(true);
});

it('waits for Undo rekey and refuses to transplant original proof to the new UID', async () => {
  prime({ emails: [] });
  await setDeleteUndo([
    {
      account: ACCOUNT,
      accountId: ACCOUNT.id,
      mailbox: 'INBOX.Spam',
      uid: 1,
      trash: 'Trash',
      trashUid: 71,
      messageId: 'm1@mock',
      row: row(1),
      view: `${ACCOUNT.id}|INBOX.Spam||INBOX`,
    },
  ]);
  let release;
  mockRestoreMessages.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  const undo = useMailStore.getState().runUndo();
  for (let i = 0; i < 30; i++) await Promise.resolve();
  const purge = purgeEverywhere([k(1)], {
    scope: captureBulkScope([k(1)], useMailStore.getState(), [row(1)]),
  });
  expect(native.start).not.toHaveBeenCalled();
  release({ restored: [{ accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uid: 1, newUid: 171 }], failed: [] });
  await undo;
  await purge;
  expect(native.start.mock.calls[0][0].scope.keys).toEqual([k(171)]);
  expect(native.start.mock.calls[0][0].scope.targetHints).toEqual([]);
});
it('does not let a successful A tombstone hide a later B under the same tuple', async () => {
  native.start.mockImplementation(async ({ scope }) => {
    useMailStore.setState({
      emails: [
        {
          ...row(1),
          messageId: 'B',
          _nativeIdentity: { ...row(1)._nativeIdentity, originHash: 'B' },
        },
      ],
    });
    return outcome(scope);
  });
  await purgeEverywhere([k(1)]);
  expect(useMailStore.getState().emails[0].messageId).toBe('B');
  expect(useMailStore.getState().deleteTombstones.size).toBe(0);
});

it('restores a refused exact search row without reviving another search run', async () => {
  const hit = { ...row(1), _accountId: ACCOUNT.id, _mailbox: 'INBOX.Spam' };
  mockSearch.searchResults = [hit];
  mockSearch.searchRowsOutsideIndex = [hit];
  mockRemoveSearchResults.mockImplementation(() => {
    mockSearch.searchResults = [];
    mockSearch.searchRowsOutsideIndex = [];
    mockSearch.excludedSearchCopies = new Set([`${ACCOUNT.id}|INBOX.Spam|1`]);
  });
  native.start.mockImplementation(async ({ scope }) => outcome(scope, true));
  await purgeEverywhere([k(1)]);
  expect(mockSearch.searchResults.map((row) => row.uid)).toEqual([1]);
  expect(mockSearch.excludedSearchCopies.size).toBe(0);
});

it('never borrows an unrelated non-null B companion after Undo maps A onto its UID', async () => {
  prime({ emails: [] });
  await setDeleteUndo([
    {
      account: ACCOUNT,
      accountId: ACCOUNT.id,
      mailbox: 'INBOX.Spam',
      uid: 1,
      trash: 'Trash',
      trashUid: 71,
      messageId: 'm1@mock',
      row: row(1),
      view: `${ACCOUNT.id}|INBOX.Spam||INBOX`,
    },
  ]);
  let release;
  mockRestoreMessages.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  const undo = useMailStore.getState().runUndo();
  for (let i = 0; i < 30; i++) await Promise.resolve();
  const original = captureBulkScope([k(1)], useMailStore.getState(), [row(1)]);
  const purge = purgeEverywhere([k(1)], { scope: original });
  const replacement = {
    ...row(171),
    messageId: 'B',
    _nativeIdentity: {
      ...row(171)._nativeIdentity,
      uidValidity: 2,
      originHash: 'B',
    },
  };
  useMailStore.setState({
    emails: [replacement],
    selectedEmailIds: new Set([k(171)]),
    selectedEmailSnapshots: new Map([
      [k(171), captureSelectionSnapshot(replacement, ACCOUNT.id, 'INBOX.Spam')],
    ]),
  });
  release({ restored: [{ accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uid: 1, newUid: 171 }], failed: [] });
  await undo;
  await purge;
  expect(native.start.mock.calls[0][0].scope.keys).toEqual([k(171)]);
  expect(native.start.mock.calls[0][0].scope.targetHints).toEqual([]);
  expect(
    useMailStore.getState().emails.some((row) => row.messageId === 'B')
  ).toBe(true);
});

it('hides the matching bound original despite its sparse unbound archived duplicate', async () => {
  prime({
    emails: [row(1), row(2)],
    localOnly: [{ uid: 1, flags: ['archived'], source: 'local' }],
  });
  native.start.mockImplementation(async ({ scope }) => {
    expect(useMailStore.getState().emails.some((row) => row.uid === 1)).toBe(
      false
    );
    expect(
      useMailStore.getState().deleteTombstones.has(`${ACCOUNT.id}|INBOX.Spam|1`)
    ).toBe(true);
    return outcome(scope);
  });
  await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(
    native.start.mock.calls[0][0].scope.targetHints[0].nativeIdentity.originHash
  ).toBe('A');
});

it('keeps known conflicting message identity visible without borrowing it into the request', async () => {
  const original = captureBulkScope([k(1)], useMailStore.getState(), [row(1)]);
  const replacement = { ...row(1), messageId: 'B', _nativeIdentity: undefined };
  useMailStore.setState({ emails: [replacement] });
  native.start.mockImplementation(async ({ scope }) => outcome(scope, true));
  await purgeEverywhere([k(1)], { scope: original });
  expect(useMailStore.getState().emails[0].messageId).toBe('B');
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(native.start.mock.calls[0][0].scope.targetHints[0].messageId).toBe(
    'm1@mock'
  );
});

it.each(['original', 'replacement'])(
  'reconciles an offscreen UNIFIED selection when its %s arrives during native work',
  async (arrival) => {
    const key = `${ACCOUNT.id}:INBOX:7`;
    const original = {
      ...row(7),
      _accountId: ACCOUNT.id,
      _mailbox: 'INBOX',
      _nativeIdentity: { ...row(7)._nativeIdentity, mailbox: 'INBOX' },
    };
    const hint = captureSelectionSnapshot(original, ACCOUNT.id, 'INBOX');
    useMailStore.setState({
      activeMailbox: 'UNIFIED',
      emails: [],
      sentEmails: [],
      localEmails: [],
      selectedEmail: null,
      selectedEmailId: null,
      selectedThread: null,
      emailCache: new Map(),
      selectedEmailIds: new Set([key]),
      selectedEmailSnapshots: new Map([[key, hint]]),
    });
    let finish;
    let entered;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    native.start.mockImplementation(() => {
      entered();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const run = purgeEverywhere([key]);
    await started;
    const arrived =
      arrival === 'original'
        ? original
        : {
            ...original,
            messageId: 'B',
            _nativeIdentity: { ...original._nativeIdentity, originHash: 'B' },
          };
    useMailStore.setState({ emails: [arrived], totalEmails: 1 });
    useMailStore.getState().updateSortedEmails();
    finish(outcome(native.start.mock.calls[0][0].scope));
    await run;
    const shown = useMailStore
      .getState()
      .sortedEmails.filter((row) => row.uid === 7);
    if (arrival === 'original') {
      expect(shown).toEqual([]);
      expect(
        useMailStore.getState().deleteTombstones.has(`${ACCOUNT.id}|INBOX|7`)
      ).toBe(true);
    } else {
      expect(shown.map((row) => row.messageId)).toEqual(['B']);
      expect(
        useMailStore.getState().deleteTombstones.has(`${ACCOUNT.id}|INBOX|7`)
      ).toBe(false);
    }
    expect(native.start).toHaveBeenCalledTimes(1);
    expect(native.start.mock.calls[0][0].scope.targetHints).toEqual([hint]);
    expect(useMailStore.getState().loadEmails).not.toHaveBeenCalled();
  }
);

it('keeps a positive-ID B visible when the retained bound original explicitly has no Message-ID', async () => {
  const original = { ...row(1), messageId: null };
  const replacement = { ...row(1), messageId: 'B', _nativeIdentity: undefined };
  useMailStore.setState({
    emails: [replacement],
    sentEmails: [],
    localEmails: [],
    selectedEmail: original,
    selectedEmailId: k(1),
    selectedThread: null,
  });
  const scope = captureBulkScope([k(1)], useMailStore.getState(), [original]);
  native.start.mockImplementation(async ({ scope }) => outcome(scope, true));
  await purgeEverywhere([k(1)], { scope });
  expect(useMailStore.getState().emails.map((row) => row.messageId)).toEqual([
    'B',
  ]);
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(native.start.mock.calls[0][0].scope.targetHints[0]).toMatchObject({
    messageIdPresent: true,
    messageId: null,
    nativeIdentity: { originHash: 'A' },
  });
});

// The native manager runs one operation at a time and throws "already running"
// for a second. A delete clicked while another is still on the wire used to hit
// that throw, restore its row and reject: slow first delete, second one back.
it('a delete clicked while another runs waits its turn and stays gone', async () => {
  const release = [];
  let running = 0;
  native.start.mockImplementation(async ({ scope }) => {
    if (running) throw new Error('An operation is already running');
    running++;
    await new Promise((resolve) => release.push(resolve));
    running--;
    return outcome(scope);
  });
  const first = purgeEverywhere([k(1)]);
  await vi.waitFor(() => expect(native.start).toHaveBeenCalledTimes(1));
  const second = purgeEverywhere([k(2)]).then(
    (value) => ({ value }),
    (error) => ({ error })
  );
  // The row leaves the list at once, but the daemon is not asked yet.
  await vi.waitFor(() =>
    expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([])
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(native.start).toHaveBeenCalledTimes(1);
  release[0]();
  await first;
  await vi.waitFor(() => expect(native.start).toHaveBeenCalledTimes(2));
  release[1]();
  const settled = await second;
  expect(settled.error).toBeUndefined();
  expect(settled.value.deleted).toBe(1);
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([]);
  expect(useMailStore.getState().deleteTombstones.size).toBe(2);
});

// A target the daemon tried and could not finish (no proof: the server step
// failed) goes again, five times at most with a doubling wait (QUIET_RETRY,
// no wait under test). Its row stays gone the whole time; only the retried
// target is sent again.
const unfinished = (hint) => ({ ...refused(hint), refused: false });
function partly(scope, fails) {
  const failed = scope.targetHints.filter((hint) => fails(hint)).length;
  return {
    status: 'complete',
    result: { deleted: scope.targetHints.length - failed, failed, queuedBackup: 0, needsResync: 0 },
    outcomes: scope.targetHints.map((hint) => ({
      hint,
      target: fails(hint)
        ? unfinished(hint)
        : { ...refused(hint), refused: false, proof: { kind: 'server' }, server: 'complete', local: 'complete' },
    })),
  };
}

it('retries only the unfinished target, keeps its row hidden, and settles once it lands', async () => {
  let tries = 0;
  native.start.mockImplementation(async ({ scope }) => {
    expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([]);
    tries++;
    return partly(scope, (hint) => hint.uid === 2 && tries < 3);
  });
  const result = await purgeEverywhere([k(1), k(2)]);
  expect(native.start).toHaveBeenCalledTimes(3);
  expect(native.start.mock.calls[1][0].scope.targetHints.map((h) => h.uid)).toEqual([2]);
  expect(native.start.mock.calls[1][0].scope.keys).toEqual([k(2)]);
  expect(result).toEqual({ deleted: 2, failed: 0, queuedBackup: 0, needsResync: 0 });
  expect(useMailStore.getState().emails).toEqual([]);
  expect(useMailStore.getState().deleteTombstones.size).toBe(2);
});

// Past the quick retries the purge stays owed: its row stays gone, its journal
// entry stays queued with the reason, and nothing is said now.
it('keeps a purge that never lands queued and hidden, and says nothing', async () => {
  native.start.mockImplementation(async ({ scope }) => partly(scope, () => true));
  const result = await purgeEverywhereReporting([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(6);
  expect(result).toMatchObject({ failed: 0, queued: 1 });
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
  expect(useMailStore.getState().deleteTombstones.has(`${ACCOUNT.id}|INBOX.Spam|1`)).toBe(true);
  expect(mockClearOps).not.toHaveBeenCalled();
  expect(mockNoteOpFailure).toHaveBeenCalledWith(
    { op: 'purge', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uid: 1 }, expect.any(String));
  expect(useMailStore.getState().error).toBeNull();
});

it('journals the purge with its proof before asking the daemon, and clears it once it lands', async () => {
  native.start.mockImplementation(async ({ scope }) => {
    expect(mockQueueOp).toHaveBeenCalledWith({
      op: 'purge', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [1],
      arg: { hints: [expect.objectContaining({ uid: 1, messageId: 'm1@mock', nativeIdentity: expect.objectContaining({ originHash: 'A' }) })] },
    });
    return outcome(scope);
  });
  await purgeEverywhere([k(1)]);
  expect(mockClearOps).toHaveBeenCalledWith(expect.objectContaining({ op: 'purge', uids: [1] }));
});

it('keeps every purge of a run that kept failing outright queued, without throwing', async () => {
  native.start.mockRejectedValue(new Error('daemon unavailable'));
  const result = await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(6);
  expect(result.queued).toBe(1);
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
  expect(mockNoteOpFailure).toHaveBeenCalledWith(expect.objectContaining({ op: 'purge', uid: 1 }), 'daemon unavailable');
});

it('retries a run that failed outright and keeps the row gone when a later try lands', async () => {
  native.start
    .mockRejectedValueOnce(new Error('daemon unavailable'))
    .mockImplementation(async ({ scope }) => outcome(scope));
  const result = await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(result.deleted).toBe(1);
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
});

// The bulk tool's delete from the server: one native batch, rows gone at the
// click, tombstones lifted and the view reloaded once the run ends, so what
// the server kept comes back from the cache the daemon already pruned.
it('bulk-tool delete journals the range, hides its rows for the run, then clears, lifts and reloads', async () => {
  const scope = captureBulkScope([k(1)], useMailStore.getState());
  native.start.mockImplementation(async ({ type }) => {
    expect(type).toBe('delete');
    expect(mockQueueOp).toHaveBeenCalledWith(expect.objectContaining({ op: 'delete', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [1] }));
    expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
    expect(useMailStore.getState().deleteTombstones.size).toBe(1);
    return { status: 'complete', errors: 0 };
  });
  await bulkDeleteFromServer(scope);
  expect(native.start).toHaveBeenCalledTimes(1);
  // The bulk tool's delete is permanent: its entry says so, so the daemon's
  // replay sends what the user chose, not the folder's default, and only into
  // the folder generation the rows were read in.
  expect(mockQueueOp).toHaveBeenCalledWith({ op: 'delete', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [1], arg: { mode: 'permanent', uidValidity: 1 } });
  expect(mockClearOps).toHaveBeenCalledWith({ id: 1, op: 'delete', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [1], arg: { mode: 'permanent', uidValidity: 1 } });
  expect(useMailStore.getState().deleteTombstones.size).toBe(0);
  expect(useMailStore.getState().loadEmails).toHaveBeenCalled();
});

// Rows read in two generations (or one with none) give the entry no
// generation: the replay is then sent as before, unchecked.
it('bulk-tool delete records no generation for rows that disagree on it', async () => {
  prime({ emails: [row(1), { ...row(2), _nativeIdentity: { ...row(2)._nativeIdentity, uidValidity: 9 } }] });
  const scope = captureBulkScope([k(1), k(2)], useMailStore.getState());
  native.start.mockResolvedValue({ status: 'complete', errors: 0 });
  await bulkDeleteFromServer(scope);
  expect(mockQueueOp).toHaveBeenCalledTimes(1);
  expect(mockQueueOp.mock.calls[0][0].arg).not.toHaveProperty('uidValidity');
  expect(mockQueueOp.mock.calls[0][0].arg.mode).toBe('permanent');
});

// The generation is read from the scope's hints once each, never by
// scanning every hint for every uid: over a large list that scan froze the
// UI before the journal write.
it('bulk-tool delete reads each hint a bounded number of times however many there are', async () => {
  prime({ emails: [] });
  const uids = Array.from({ length: 3000 }, (_, i) => i + 1);
  let reads = 0;
  const counted = (value) => new Proxy(value, { get(target, key) { reads += 1; return target[key]; } });
  const targetHints = uids.map(uid => counted({
    accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uid,
    nativeIdentity: { accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uidValidity: 1, originHash: 'A' },
  }));
  const scope = { accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', spans: false, keys: uids, targetHints };
  native.start.mockResolvedValue({ status: 'complete', errors: 0 });
  await bulkDeleteFromServer(scope);
  expect(mockQueueOp.mock.calls[0][0].arg.uidValidity).toBe(1);
  expect(reads).toBeLessThan(uids.length * 50);
});

// A run with no record of what it removed cannot say which uid landed, so the
// whole range stays owed and hidden; replayOps re-sends it.
it('bulk-tool delete with errors and no per-message record keeps the range queued and its rows hidden', async () => {
  const scope = captureBulkScope([k(1)], useMailStore.getState());
  native.start.mockResolvedValue({ status: 'complete', errors: 1, lastError: 'NO server busy' });
  await bulkDeleteFromServer(scope);
  expect(mockClearOps).not.toHaveBeenCalled();
  expect(mockNoteOpFailure).toHaveBeenCalledWith(expect.objectContaining({ op: 'delete', uid: 1 }), 'NO server busy');
  expect(useMailStore.getState().deleteTombstones.has(`${ACCOUNT.id}|INBOX.Spam|1`)).toBe(true);
});

// A purge of several messages names them all in its entry. One the daemon
// refused comes off the queue (its row is put back) with its reason kept, so
// Settings does not list it as deleted beside the one still owed.
it('keeps the whole list on a partly owed purge and marks a refused message as not deleted', async () => {
  native.start.mockImplementation(async ({ scope }) => ({
    status: 'complete',
    result: { deleted: 0, failed: scope.targetHints.length, queuedBackup: 0, needsResync: 0 },
    outcomes: scope.targetHints.map((hint) => ({ hint, target: hint.uid === 1 ? refused(hint) : unfinished(hint) })),
  }));
  await purgeEverywhere([k(1), k(2)]);
  const queued = mockQueueOp.mock.calls[0][0];
  expect(queued.arg.total).toBe(2);
  expect(queued.arg.messages.map((m) => m.uid)).toEqual([1, 2]);
  expect(mockClearOps).toHaveBeenCalledWith({ ...queued, id: 1, uids: [1] });
  const notes = mockNoteOpFailure.mock.calls.map(([at]) => at.uid);
  expect(notes).toEqual(expect.arrayContaining([1, 2]));
  expect(mockClearOps.mock.invocationCallOrder[0])
    .toBeLessThan(mockNoteOpFailure.mock.invocationCallOrder[notes.lastIndexOf(1)]);
});

// Refused for want of proof is not the daemon's last word: a resync or a later
// replay may prove the message, so it is queued, its row stays gone and
// nothing is said. Its resync is the queue's to wait for, not the toast's.
it('queues a refusal for uncertain identity instead of restoring the row', async () => {
  native.start.mockImplementation(async ({ scope }) => ({
    status: 'complete',
    result: { deleted: 0, failed: 1, queuedBackup: 0, needsResync: 1 },
    outcomes: scope.targetHints.map((hint) => ({ hint,
      target: { ...refused(hint), needsResync: true, lastError: 'errors.bulkIdentityUncertain' } })),
  }));
  const result = await purgeEverywhereReporting([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ failed: 0, needsResync: 0, queued: 1 });
  expect(useMailStore.getState().emails.map((e) => e.uid)).toEqual([2]);
  expect(useMailStore.getState().deleteTombstones.has(`${ACCOUNT.id}|INBOX.Spam|1`)).toBe(true);
  expect(mockClearOps).not.toHaveBeenCalled();
  expect(mockNoteOpFailure).toHaveBeenCalledWith(
    { op: 'purge', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uid: 1 }, 'errors.bulkIdentityUncertain');
  expect(useMailStore.getState().error).toBeNull();
});

it('still restores an uncertain refusal that has nothing to prove the message by', async () => {
  // An old cache row: no native identity, no Message-ID.
  prime({ emails: [{ ...serverMsg(1), messageId: undefined }, row(2)] });
  native.start.mockImplementation(async ({ scope: s }) => ({
    status: 'complete',
    result: { deleted: 0, failed: 1, queuedBackup: 0, needsResync: 0 },
    outcomes: s.targetHints.map((hint) => ({ hint, target: { ...refused(hint), lastError: 'errors.bulkIdentityUncertain' } })),
  }));
  await purgeEverywhere([k(1)]);
  expect(mockClearOps).toHaveBeenCalled();
  expect(useMailStore.getState().deleteTombstones.has(`${ACCOUNT.id}|INBOX.Spam|1`)).toBe(false);
});

it('replay drops a purge the daemon now refuses for good and shows its row again', async () => {
  const hints = captureBulkScope([k(1), k(2)], useMailStore.getState()).targetHints;
  const entry = JSON.parse(JSON.stringify({ op: 'purge', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [1, 2], arg: { hints } }));
  native.start.mockImplementation(async ({ scope }) => ({
    status: 'complete',
    outcomes: scope.targetHints.map((hint) => ({ hint, target: hint.uid === 1 ? refused(hint)
      : { ...refused(hint), lastError: 'errors.bulkIdentityUncertain' } })),
  }));
  const out = await replayPurge(entry);
  expect(out.landed).toEqual([]);
  expect(out.kept).toEqual([2]);
  expect(out.dropped).toEqual([{ uid: 1, error: 'errors.bulkIdentityChanged' }]);
});

// The entry keeps every message it was queued with (subject and sender), and
// only the ones the run removed come off `uids`: Settings shows which went.
it('bulk-tool delete with errors takes off only what the run removed and keeps the whole list', async () => {
  const scope = captureBulkScope([k(1), k(2)], useMailStore.getState());
  native.start.mockResolvedValue({ status: 'complete', errors: 1, lastError: 'NO server busy',
    deleted: [{ accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [2] }] });
  await bulkDeleteFromServer(scope);
  const queued = mockQueueOp.mock.calls[0][0];
  expect(queued.uids).toEqual([1, 2]);
  expect(queued.arg.mode).toBe('permanent');
  expect(queued.arg.total).toBe(2);
  expect(queued.arg.messages.map((m) => m.uid)).toEqual([1, 2]);
  expect(queued.arg.messages.every((m) => typeof m.subject === 'string' && typeof m.from === 'string')).toBe(true);
  expect(mockClearOps).toHaveBeenCalledTimes(1);
  expect(mockClearOps).toHaveBeenCalledWith({ ...queued, id: 1, uids: [2] });
  expect(mockNoteOpFailure).toHaveBeenCalledTimes(1);
  expect(mockNoteOpFailure).toHaveBeenCalledWith(expect.objectContaining({ op: 'delete', uid: 1 }), 'NO server busy');
  expect(useMailStore.getState().deleteTombstones.has(`${ACCOUNT.id}|INBOX.Spam|1`)).toBe(true);
  expect(useMailStore.getState().deleteTombstones.has(`${ACCOUNT.id}|INBOX.Spam|2`)).toBe(false);
});

// ── the queue across sessions ──

it('hides every delete and purge the journal still owes, and shows them again when given up on', async () => {
  const ops = [
    { op: 'purge', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [1], arg: { hints: [] } },
    { op: 'flag', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [2], arg: {} },
  ];
  mockReadOps.mockResolvedValue(ops);
  await hideQueuedDeletes();
  expect([...useMailStore.getState().deleteTombstones]).toEqual([`${ACCOUNT.id}|INBOX.Spam|1`]);
  expect(useMailStore.getState().sortedEmails.map((e) => e.uid)).toEqual([2]);
  await showQueuedRows(ops[0]);
  expect(useMailStore.getState().deleteTombstones.size).toBe(0);
  expect(useMailStore.getState().loadEmails).toHaveBeenCalled();
});

it('replays a queued purge with its stored proof and says which uids landed', async () => {
  const hint = captureBulkScope([k(1), k(2)], useMailStore.getState()).targetHints;
  const entry = JSON.parse(JSON.stringify({ op: 'purge', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [1, 2, 3], arg: { hints: hint } }));
  native.start.mockImplementation(async ({ type, scope }) => {
    expect(type).toBe('delete_everywhere');
    expect(scope.targetHints.map((h) => h.uid)).toEqual([1, 2]);
    return partly(scope, (h) => h.uid === 2);
  });
  const result = await replayPurge(entry);
  // 3 has no stored proof: nothing can ever prove it again, so it is answered.
  expect(result.landed.sort()).toEqual([1, 3]);
  expect(result.kept).toEqual([2]);
});

it('keeps a replayed purge whole when the daemon run fails', async () => {
  const hint = captureBulkScope([k(1)], useMailStore.getState()).targetHints;
  native.start.mockRejectedValue(new Error('An operation is already running'));
  const result = await replayPurge({ op: 'purge', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [1], arg: { hints: hint } });
  expect(result).toEqual({ landed: [], kept: [1], error: 'An operation is already running' });
});

// A delete re-attached at launch holds the manager outside the purge queue;
// a replay meeting it must not count its purge as failed (no reminder for a
// delete that is in fact running).
it('leaves a replayed purge alone while another run holds the manager', async () => {
  const { bulkOperationManager } = await import('../../BulkOperationManager.js');
  const hint = captureBulkScope([k(1)], useMailStore.getState()).targetHints;
  bulkOperationManager.isRunning = true;
  try {
    const result = await replayPurge({ op: 'purge', accountId: ACCOUNT.id, mailbox: 'INBOX.Spam', uids: [1], arg: { hints: hint } });
    expect(result).toEqual({ landed: [], kept: [], busy: [1], error: null });
    expect(native.start).not.toHaveBeenCalled();
  } finally {
    delete bulkOperationManager.isRunning;
  }
});

// A saved view's (or a search's) hit is the vault copy: it carries the
// Message-ID but no native identity. The same message's row in the folder list
// carries one. That missing evidence was read as a conflicting identity, so a
// row's Delete everywhere on the hit hid nothing and the row stayed in the view.
it('hides a view hit without native identity although its folder row has one', async () => {
  const { registerRows, unregisterRows } = await import('../../../stores/messageRows');
  const hit = { ...serverMsg(1), _accountId: ACCOUNT.id, _mailbox: 'INBOX.Spam', source: 'local', isLocal: true, isArchived: true };
  delete hit._nativeIdentity;
  mockSearch.searchResults = [hit];
  registerRows({ name: 'testViewHits', store: { getState: () => mockSearch }, fields: [], rank: 50, rows: (s) => s.searchResults, held: (s) => s.searchResults });
  try {
    const scope = captureBulkScope([k(1)], useMailStore.getState(), [hit]);
    expect(scope.targetHints[0].nativeIdentity).toBeNull();
    expect(scope.targetHints[0].messageId).toBe('m1@mock');
    await purgeEverywhere([k(1)], { scope });
    expect(mockRemoveSearchResults).toHaveBeenCalledWith([`${ACCOUNT.id}|INBOX.Spam|1`]);
    expect(native.start).toHaveBeenCalledTimes(1);
  } finally {
    unregisterRows('testViewHits');
  }
});

// A read that failed for a moment (dropped connection, throttling) refuses its
// whole folder. That is not an answer about the message: it goes again.
it('quietly retries a target refused because a read failed, and deletes it', async () => {
  let tries = 0;
  native.start.mockImplementation(async ({ scope }) => {
    tries++;
    if (tries > 1) return partly(scope, () => false);
    return {
      status: 'complete',
      result: { deleted: 0, failed: scope.targetHints.length, queuedBackup: 0, needsResync: 0 },
      outcomes: scope.targetHints.map((hint) => ({ hint, target: { ...refused(hint), lastError: 'errors.bulkOperationFailed' } })),
    };
  });
  const result = await purgeEverywhere([k(1)]);
  expect(native.start).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ deleted: 1, failed: 0 });
});
