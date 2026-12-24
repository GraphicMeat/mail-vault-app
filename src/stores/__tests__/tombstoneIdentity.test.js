// A delete tombstone names one message: `account|folder|uid`. The derivation
// used to rebuild that key from the VIEW (`activeMailbox`) for every row that
// was not in the unified inbox, so in a folder-branch view (activeMailbox is the
// branch root, each row carries its own `_mailbox`) a tombstone for "Projects"
// uid 34 also hid "Projects/Alpha" uid 34, and the tombstone the delete wrote
// for a row INSIDE the branch ("Projects/Alpha" 34) matched nothing.
import { describe, it, expect } from 'vitest';

if (!globalThis.window) {
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
} else {
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}

const { deriveDisplayRows } = await import('../slices/messageListSlice');
const { vaultKey } = await import('../slices/unifiedHelpers');

const row = (uid, mailbox, accountId = 'a1') => ({
  uid, flags: [], date: '2026-09-01T00:00:00Z', _accountId: accountId, _mailbox: mailbox,
});

const derive = (emails, deleteTombstones, extra = {}) => deriveDisplayRows({
  emails, deleteTombstones, activeAccountId: 'a1', activeMailbox: 'Projects', ...extra,
}).map(e => `${e._accountId}|${e._mailbox}|${e.uid}`);

describe('delete tombstones in a folder-branch view', () => {
  const both = () => [row(34, 'Projects'), row(34, 'Projects/Alpha')];

  it('a tombstone for the branch root does not hide the child folder\'s uid', () => {
    expect(derive(both(), new Set(['a1|Projects|34']))).toEqual(['a1|Projects/Alpha|34']);
  });

  it('a tombstone written for a row inside the branch hides that row', () => {
    expect(derive(both(), new Set(['a1|Projects/Alpha|34']))).toEqual(['a1|Projects|34']);
  });

  it('another account\'s tombstone with the same folder and uid hides nothing', () => {
    expect(derive(both(), new Set(['a2|Projects/Alpha|34']))).toHaveLength(2);
  });

  it('a plain folder view still hides by the view\'s folder', () => {
    const plain = [{ uid: 7, flags: [], date: '2026-09-01T00:00:00Z' }, { uid: 8, flags: [], date: '2026-09-01T00:00:00Z' }];
    expect(deriveDisplayRows({
      emails: plain, deleteTombstones: new Set(['a1|Projects|7']), activeAccountId: 'a1', activeMailbox: 'Projects',
    }).map(e => e.uid)).toEqual([8]);
  });

  it('the unified inbox keeps hiding by each row\'s own folder', () => {
    const unified = [row(5, 'INBOX'), row(5, 'INBOX', 'a2')];
    expect(deriveDisplayRows({
      emails: unified, deleteTombstones: new Set(['a2|INBOX|5']), unifiedInbox: true,
      activeAccountId: 'a1', activeMailbox: 'UNIFIED',
    }).map(e => e._accountId)).toEqual(['a1']);
  });
});

// "Is this vault row in the server's list already" was asked by uid alone in a one-account view.
describe('a mail only the vault holds, in a list that spans folders', () => {
  const held = new Set([vaultKey('a1', 'Projects/Alpha', 34)]);
  const places = (emails, localEmails, extra = {}) => deriveDisplayRows({
    emails, localEmails, archivedEmailIds: held, activeAccountId: 'a1', activeMailbox: 'Projects', ...extra,
  }).map(e => `${e._mailbox}|${e.uid}`).sort();

  it('is listed beside another folder\'s mail with its uid', () => {
    expect(places([row(34, 'Projects')], [row(34, 'Projects/Alpha')])).toEqual(['Projects/Alpha|34', 'Projects|34']);
  });

  it('is listed once when the server has it too, stamped or not', () => {
    expect(places([row(34, 'Projects/Alpha')], [row(34, 'Projects/Alpha')])).toEqual(['Projects/Alpha|34']);
    expect(deriveDisplayRows({ emails: [row(5, 'Projects')], localEmails: [{ uid: 5, flags: [] }], archivedEmailIds: new Set([vaultKey('a1', 'Projects', 5)]),
      activeAccountId: 'a1', activeMailbox: 'Projects' })).toHaveLength(1);
  });
});

describe('a server row the app already deleted', () => {
  const vault = new Set([vaultKey('a1', 'Projects', 8), vaultKey('a1', 'Projects', 9)]);
  const sources = (emails) => deriveDisplayRows({
    emails, activeAccountId: 'a1', activeMailbox: 'Projects', archivedEmailIds: vault,
  }).map(e => e.source);

  // Rows saved on the way out of a folder still sit in the list as server rows
  // after its delete lands: they must not read as "still on the server".
  it('reads as only on this computer when the vault kept a copy', () => {
    expect(sources([{ ...row(8, 'Projects'), serverDeleted: true }, row(9, 'Projects')])).toEqual(['local-only', 'server']);
  });
});
