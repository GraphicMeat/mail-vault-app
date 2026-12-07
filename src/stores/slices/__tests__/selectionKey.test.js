/**
 * A selection key has to name a message. `accountId:uid` does not: the unified
 * list merges each account's INBOX with its Sent folder, and a uid is unique
 * only inside one mailbox — so one account's INBOX 34 and its Sent 34 are two
 * different messages sharing one key.
 *
 * Same shape as the bug that made a search hit open a different message, one
 * level down: there the uid was read against the selected folder, here it is
 * read against the account.
 */
import { describe, it, expect, vi } from 'vitest';
import { _selKey, _parseSelKey, selectionKey, ensureIdentity } from '../unifiedHelpers';

const row = (accountId, mailbox, uid) => ({ _accountId: accountId, _mailbox: mailbox, uid });

describe('_selKey', () => {
  it('separates the same uid in two folders of one account', () => {
    const inbox = row('acct-1', 'INBOX', 34);
    const sent = row('acct-1', 'Sent', 34);
    expect(_selKey(inbox)).not.toBe(_selKey(sent));
  });

  it('still separates the same uid in two accounts', () => {
    expect(_selKey(row('acct-1', 'INBOX', 34))).not.toBe(_selKey(row('acct-2', 'INBOX', 34)));
  });

  it('gives one message one key', () => {
    expect(_selKey(row('acct-1', 'INBOX', 34))).toBe(_selKey(row('acct-1', 'INBOX', 34)));
  });

  it('round-trips through the parser', () => {
    const email = row('acct-1', 'INBOX.Lieferanten.Technik', 34);
    const parsed = _parseSelKey(_selKey(email));
    expect(parsed).toMatchObject({ accountId: 'acct-1', mailbox: 'INBOX.Lieferanten.Technik', uid: 34 });
  });

  it('reads a bare uid as a bare uid, for the single-folder list', () => {
    expect(_parseSelKey(34)).toMatchObject({ accountId: null, uid: 34 });
    expect(_parseSelKey('34')).toMatchObject({ accountId: null, uid: 34 });
  });

  it('survives a folder name containing the separator', () => {
    const email = row('acct-1', 'Weird:Name', 7);
    expect(_parseSelKey(_selKey(email))).toMatchObject({ accountId: 'acct-1', uid: 7 });
    // Account from the first colon, uid from the last: the whole middle is the folder.
    expect(_parseSelKey(_selKey(row('acct-1', 'A:B:C', 9)))).toEqual({ accountId: 'acct-1', mailbox: 'A:B:C', uid: 9 });
  });

  it('keys a daemon-stamped row by its canonical identity', () => {
    expect(_selKey({ accountId: 'acct-1', mailbox: 'INBOX', uid: 34 })).toBe(_selKey(row('acct-1', 'INBOX', 34)));
  });
});

describe('ensureIdentity', () => {
  it('names every row of a loader\'s folder and keeps a row\'s own names', () => {
    const [own, merged, stamped] = ensureIdentity([
      { uid: 1, message_id: '<a@a>' },
      { uid: 2, _accountId: 'a1', _mailbox: 'Sent', _fromSentFolder: true },
      { uid: 3, accountId: 'a1', mailbox: 'INBOX', _accountId: 'a1', _mailbox: 'INBOX', messageId: null },
    ], 'a1', 'INBOX');
    expect(own).toMatchObject({ accountId: 'a1', mailbox: 'INBOX', _accountId: 'a1', _mailbox: 'INBOX', messageId: '<a@a>' });
    expect(merged).toMatchObject({ accountId: 'a1', mailbox: 'Sent', _mailbox: 'Sent' });
    expect(merged).toHaveProperty('messageId', null);
    expect(stamped.mailbox).toBe('INBOX');
  });

  it('returns an already complete row as the same object', () => {
    const row = { uid: 3, accountId: 'a1', mailbox: 'INBOX', _accountId: 'a1', _mailbox: 'INBOX', messageId: '<m@m>' };
    expect(ensureIdentity([row], 'a1', 'INBOX')[0]).toBe(row);
  });

  it('drops, loudly, a row it cannot place', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(ensureIdentity([{ uid: 1 }], null, 'INBOX')).toEqual([]);
    expect(ensureIdentity([{ uid: 1 }], 'a1', 'UNIFIED')).toEqual([]);
    expect(ensureIdentity([{ subject: 'no uid' }], 'a1', 'INBOX')).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });
});

// ── Which lists span more than one mailbox ─────────────────────────────────
import { spansMailboxes, rowKey } from '../unifiedHelpers';

// What the checkbox writes and every bulk workflow reads. A single folder's
// list keys by bare uid — except for a row it merged in from ANOTHER folder
// (a Sent copy in the INBOX list), which carries its provenance and gets the
// full key: INBOX's own message under that number is a different message,
// and a bare uid cannot say which of the two was ticked.
describe('selectionKey', () => {
  const single = { activeMailbox: 'INBOX', activeAccountId: 'a1', getSentMailboxPath: () => 'Sent' };

  // One key shape everywhere: a bare uid names no account or folder, and a
  // selection snapshotted from it proved nothing to a Delete everywhere.
  it('keys a row of the folder on screen by account, folder and uid', () => {
    const full = _selKey({ _accountId: 'a1', _mailbox: 'INBOX', uid: 7 });
    expect(selectionKey({ uid: 7 }, single)).toBe(full);
    expect(selectionKey({ uid: 7, _mailbox: 'INBOX' }, single)).toBe(full);
    expect(selectionKey({ uid: 7, accountId: 'a1', mailbox: 'INBOX' }, single)).toBe(full);
  });

  it('rowKey names the open row by account, folder and uid in any list', () => {
    const r = { uid: 7, _accountId: 'a1', _mailbox: 'INBOX' };
    expect(rowKey(r, false)).toBe(_selKey(r));
    expect(rowKey(r, true)).toBe(_selKey(r));
  });

  it('keeps a foreign account row composite even when it shares the active folder name', () => {
    const foreign = row('a2', 'INBOX', 7);
    expect(selectionKey(foreign, single)).toBe(_selKey(foreign));
  });

  it('gives a Sent copy merged into the INBOX list the full key', () => {
    const full = _selKey({ _accountId: 'a1', _mailbox: 'Sent', uid: 7 });
    expect(selectionKey({ uid: 7, _accountId: 'a1', _fromSentFolder: true, _mailbox: 'Sent' }, single)).toBe(full);
    // Provenance from the flag alone — the folder comes from the view's Sent path.
    expect(selectionKey({ uid: 7, _fromSentFolder: true }, single)).toBe(full);
  });

  it('keys every row of a list spanning mailboxes by account, folder and uid', () => {
    const unified = { activeMailbox: 'UNIFIED', activeAccountId: 'a1' };
    expect(selectionKey({ uid: 7, _accountId: 'a2', _mailbox: 'INBOX' }, unified))
      .toBe(_selKey({ _accountId: 'a2', _mailbox: 'INBOX', uid: 7 }));
  });
});

describe('spansMailboxes', () => {
  it('is false for an ordinary folder, where activeMailbox names the location', () => {
    expect(spansMailboxes({ activeMailbox: 'INBOX', mailboxScope: null })).toBe(false);
  });

  it('is true for the unified inbox', () => {
    expect(spansMailboxes({ activeMailbox: 'UNIFIED', mailboxScope: null })).toBe(true);
  });

  it('is true for a folder subtree', () => {
    // Same consequence as unified: a row's location has to be read off the row.
    expect(spansMailboxes({
      activeMailbox: 'Kunden',
      mailboxScope: { root: 'Kunden', paths: ['Kunden', 'Kunden/Company XY'] },
    })).toBe(true);
  });

  it('does not fall over on a half-built state', () => {
    expect(spansMailboxes(null)).toBe(false);
    expect(spansMailboxes({})).toBe(false);
  });
});

// ── One producer, or the checkbox and the store disagree ───────────────────
// The list built the key inline, the store built it inline, and the helper
// built a third. They agreed only by coincidence: correcting the helper alone
// left the checkbox writing a key nothing else could read, and no test saw it.
describe('nothing builds a selection key by hand', () => {
  it('leaves no inline `accountId:uid` template outside the helper', async () => {
    const { grepSource } = await import('../../../../scripts/lib/sourceFiles.mjs');
    // Only keys that END in a uid — `${accountId}:${mailbox}` is a cache key
    // for a whole folder and is a different thing entirely.
    // One exclusion: loadUnifiedInbox's is a different key with a different
    // job — it dedupes rows within one folder per account, and says so where it
    // is defined. `selectedEmailId` used to be excluded too; it goes through
    // rowKey now.
    const out = grepSource(
      ['src'],
      ['.js', '.jsx'],
      /[$][{][A-Za-z_.]*[Aa]ccountId[}]:[$][{][A-Za-z_.]*[Uu]id[}]/,
      { exclude: ['__tests__', 'unifiedHelpers.js', 'loadUnifiedInbox.js'] },
    );
    expect(out).toEqual([]);
  });
});
