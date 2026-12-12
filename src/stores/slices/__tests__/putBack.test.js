// Put back on server: which vault copies can go back, and where.
import { describe, it, expect } from 'vitest';
import { canPutBack, putBackTargets, accountsCanPutBack } from '../putBack';

const IMAP = { id: 'a1', email: 'a1@x' };
const GRAPH = { id: 'g1', email: 'g1@x', oauth2Transport: 'graph' };
const state = (extra = {}) => ({
  accounts: [IMAP, GRAPH], activeAccountId: 'a1', activeMailbox: 'INBOX', localFolders: {}, archivedEmailIds: new Set(), ...extra,
});
const row = (uid, extra = {}) => ({ uid, isArchived: true, source: 'local-only', _accountId: 'a1', _mailbox: 'INBOX', ...extra });

describe('canPutBack', () => {
  it('offers a vault copy whose server copy this app deleted', () => {
    expect(canPutBack(row(7, { serverDeleted: true }), state())).toBe(true);
  });

  it('offers a vault copy the server lost on its own', () => {
    expect(canPutBack(row(7, { serverAbsent: true }), state())).toBe(true);
  });

  it('does not offer a message the server still holds', () => {
    expect(canPutBack(row(7, { source: 'server', isArchived: false }), state())).toBe(false);
    expect(canPutBack(row(7, { source: 'local' }), state())).toBe(false);
  });

  it('does not offer a message that was never on a server (a staged send, a local draft)', () => {
    expect(canPutBack(row(7, { _origin: 'local_sent', serverAbsent: true }), state())).toBe(false);
    expect(canPutBack(row(7, { _localStaged: true }), state())).toBe(false);
  });

  it('does not offer a message of a vault-only folder', () => {
    const localFolders = { a1: [{ name: 'Imported' }] };
    expect(canPutBack(row(7, { serverDeleted: true, _mailbox: 'Imported' }), state({ localFolders }))).toBe(false);
  });

  it('does not offer an Outlook (Graph) account message: it would come back as a draft', () => {
    expect(canPutBack(row(7, { serverDeleted: true, _accountId: 'g1' }), state())).toBe(false);
  });
});

describe('putBackTargets', () => {
  it('names each eligible message of a thread by account, folder and uid', () => {
    const emails = [row(7, { serverDeleted: true }), row(8, { source: 'local' }), row(9, { serverAbsent: true, _mailbox: 'Work' })];
    expect(putBackTargets(emails, state())).toEqual([
      { accountId: 'a1', mailbox: 'INBOX', uid: 7 },
      { accountId: 'a1', mailbox: 'Work', uid: 9 },
    ]);
  });
});

describe('accountsCanPutBack', () => {
  it('is false when any of the locations is an Outlook (Graph) account', () => {
    expect(accountsCanPutBack([{ accountId: 'a1', mailbox: 'INBOX' }], state())).toBe(true);
    expect(accountsCanPutBack([{ accountId: 'a1', mailbox: 'INBOX' }, { accountId: 'g1', mailbox: 'INBOX' }], state())).toBe(false);
  });
});
