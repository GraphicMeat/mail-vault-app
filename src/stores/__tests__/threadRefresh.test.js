import { describe, it, expect } from 'vitest';
import { promoteOpenEmail, refreshSelectedThread } from '../slices/readerThread';
import { buildThreads } from '../../utils/emailParser';

// The reader's open thread is a SNAPSHOT of one buildThreads() entry. Removals
// go through pruneSelectedThread; until refreshSelectedThread there was no
// route in for an addition at all — which is why a reply you had just sent
// never joined the thread you sent it from.

const parent = {
  uid: 10,
  messageId: '<parent@example.test>',
  subject: 'Quote request',
  from: { address: 'them@example.test' },
  to: [{ address: 'me@example.test' }],
  date: '2026-09-07T09:00:00Z',
  flags: ['\\Seen'],
};

/** A reply shaped the way the compose window stages its own outgoing copy. */
const reply = (over = {}) => ({
  uid: 1757000000,
  messageId: '<mine@example.test>',
  subject: 'Re: Quote request',
  from: { address: 'me@example.test' },
  to: [{ address: 'them@example.test' }],
  date: '2026-09-07T09:05:00Z',
  inReplyTo: '<parent@example.test>',
  references: ['<parent@example.test>'],
  flags: ['\\Seen'],
  _accountId: 'acct-1',
  _mailbox: 'Sent',
  _fromSentFolder: true,
  _optimistic: true,
  ...over,
});

const threadOf = (emails) => [...buildThreads(emails).values()][0];
const state = (selectedThread, over = {}) => ({ selectedThread, activeAccountId: 'acct-1', activeMailbox: 'INBOX', getSentMailboxPath: () => 'Sent', ...over });

describe('promoteOpenEmail', () => {
  const following = (over = {}) => state(null, {
    selectedEmailId: 'acct-1:INBOX:10',
    followReply: { replyId: '<mine@example.test>', emailId: 'acct-1:INBOX:10' },
    ...over,
  });

  it('opens the conversation once the sent reply joins it', () => {
    const update = promoteOpenEmail(following(), buildThreads([parent, reply()]));
    expect(update.selectedThread.emails.map(email => email.uid)).toEqual([10, 1757000000]);
    expect(update).toMatchObject({ selectedEmail: null, selectedEmailSource: null, threadFocusKey: null, followReply: null });
  });

  it('waits while the reply is not threaded yet', () => {
    expect(promoteOpenEmail(following(), buildThreads([parent]))).toBeNull();
  });

  it('drops the follow when the reader moved to another message', () => {
    expect(promoteOpenEmail(following({ selectedEmailId: 'acct-1:INBOX:99' }), buildThreads([parent, reply()])))
      .toEqual({ followReply: null });
  });

  it('leaves an open thread to refreshSelectedThread', () => {
    expect(promoteOpenEmail(following({ selectedThread: threadOf([parent]) }), buildThreads([parent, reply()])))
      .toBeNull();
  });

  it('ignores state without a follow', () => {
    expect(promoteOpenEmail(following({ followReply: null }), buildThreads([parent, reply()])))
      .toBeNull();
  });

  it('matches the reply by canonical Message-ID', () => {
    const update = promoteOpenEmail(following(), buildThreads([parent, reply({ messageId: ' <mine@example.test>' })]));
    expect(update.selectedThread.messageCount).toBe(2);
  });

  it('follows a reply from a non-active account in All inboxes', () => {
    const inboxParent = { ...parent, _accountId: 'luke', _mailbox: 'INBOX' };
    const sentReply = reply({ _accountId: 'luke' });
    const stranger = { ...parent, _accountId: 'yoda', _mailbox: 'INBOX', messageId: '<stranger@example.test>' };
    const update = promoteOpenEmail(following({
      activeAccountId: 'yoda', activeMailbox: 'UNIFIED', selectedEmailId: 'luke:INBOX:10',
      followReply: { replyId: sentReply.messageId, emailId: 'luke:INBOX:10' },
    }), buildThreads([inboxParent, sentReply, stranger]));
    expect(update.selectedThread.emails.map(email => email._accountId)).toEqual(['luke', 'luke']);
    expect(update.selectedEmailId).toBe('luke:Sent:1757000000');
  });
});

describe('refreshSelectedThread', () => {
  it('keeps the promoted reply across the server-copy swap', () => {
    const promoted = promoteOpenEmail({
      ...state(null), selectedEmailId: 'acct-1:INBOX:10',
      followReply: { replyId: '<mine@example.test>', emailId: 'acct-1:INBOX:10' },
    }, buildThreads([parent, reply()]));
    const serverReply = reply({ uid: 4211, _optimistic: false });

    const update = refreshSelectedThread(state(promoted.selectedThread, {
      selectedEmailId: promoted.selectedEmailId,
    }), buildThreads([parent, serverReply]));

    expect(update.selectedThread.emails.map(email => email.uid)).toEqual([10, 4211]);
    expect(update.selectedThread.messageCount).toBe(2);
    expect(update.selectedEmailId).toBe('acct-1:Sent:4211');
  });

  it('replaces a staged reply when the server assigns the same UID', () => {
    const staged = reply();
    const open = threadOf([parent, staged]);
    const server = reply({ _optimistic: false, source: 'server' });

    const update = refreshSelectedThread(state(open), buildThreads([parent, server]));

    expect(update.selectedThread.emails[1]).toBe(server);
    expect(update.selectedThread.messageCount).toBe(2);
  });

  it('adds the reply that landed after the thread was opened', () => {
    const open = threadOf([parent]);
    const threads = buildThreads([parent, reply()]);

    const update = refreshSelectedThread(state(open), threads);

    expect(update).not.toBeNull();
    expect(update.selectedThread.emails.map(e => e.uid)).toEqual([10, 1757000000]);
    expect(update.selectedThread.messageCount).toBe(2);
  });

  it('returns null when the membership is unchanged — the reader must not churn', () => {
    const sent = reply();
    const open = threadOf([parent, sent]);
    // A fresh buildThreads run over the same row objects changes no message.
    const threads = buildThreads([parent, sent]);

    expect(refreshSelectedThread(state(open), threads)).toBeNull();
  });

  it('swaps the staged copy for the server one instead of showing both', () => {
    const open = threadOf([parent, reply()]);
    // The server APPEND landed: same Message-ID, the folder's real uid.
    const server = reply({ uid: 4211, _optimistic: false });
    const threads = buildThreads([parent, server]);

    const update = refreshSelectedThread(state(open), threads);

    expect(update.selectedThread.emails.map(e => e.uid)).toEqual([10, 4211]);
  });

  it('drops a message the rebuilt map no longer holds', () => {
    const open = threadOf([parent, reply()]);
    const threads = buildThreads([parent]);

    const update = refreshSelectedThread(state(open), threads);

    expect(update.selectedThread.emails.map(e => e.uid)).toEqual([10]);
  });

  it('follows the conversation when an arriving message bridges two threads', () => {
    // The open thread is the orphan half; the bridge names both, so the
    // rebuilt map roots the merged conversation on the OTHER id.
    const other = { ...parent, uid: 7, messageId: '<other@example.test>', subject: 'Quote', date: '2026-09-07T08:00:00Z' };
    const open = threadOf([parent]);
    const bridge = reply({ uid: 12, messageId: '<bridge@example.test>', references: ['<other@example.test>', '<parent@example.test>'] });
    const threads = buildThreads([other, parent, bridge]);

    const update = refreshSelectedThread(state(open), threads);

    expect(update.selectedThread.emails.map(e => e.uid)).toEqual([7, 10, 12]);
  });

  it('leaves the snapshot alone when the list is not showing this thread', () => {
    const open = threadOf([parent]);
    const threads = buildThreads([{ ...parent, uid: 99, messageId: '<unrelated@example.test>', subject: 'Something else' }]);

    expect(refreshSelectedThread(state(open), threads)).toBeNull();
  });

  it('does nothing without an open thread, or before the list has threaded', () => {
    expect(refreshSelectedThread(state(null), buildThreads([parent]))).toBeNull();
    expect(refreshSelectedThread(state(threadOf([parent])), new Map())).toBeNull();
    expect(refreshSelectedThread(state(threadOf([parent])), null)).toBeNull();
  });

  it('keys members by folder — a Sent copy sharing an INBOX uid is not the same message', () => {
    const collide = reply({ uid: 10, messageId: '<mine@example.test>' });
    const open = threadOf([parent]);
    const threads = buildThreads([parent, collide]);

    const update = refreshSelectedThread(state(open), threads);

    expect(update.selectedThread.emails).toHaveLength(2);
  });

  // All inboxes: every row carries its own account and folder, and the Sent
  // reply that lands belongs to the account the thread is in, not to the active
  // one. The same uid in another account's INBOX is a third, unrelated message.
  it('adds a Sent reply in All inboxes, keyed by its own account and folder', () => {
    const inboxParent = { ...parent, _accountId: 'luke', _mailbox: 'INBOX' };
    const sentReply = reply({ uid: 10, _accountId: 'luke', _mailbox: 'Sent', _optimistic: false });
    const stranger = { ...parent, uid: 10, messageId: '<yoda@example.test>', subject: 'Unrelated', _accountId: 'yoda', _mailbox: 'INBOX' };
    const open = threadOf([inboxParent]);
    const threads = buildThreads([inboxParent, sentReply, stranger]);

    const update = refreshSelectedThread(state(open, { activeAccountId: 'yoda', activeMailbox: 'UNIFIED' }), threads);

    expect(update.selectedThread.emails.map(e => `${e._accountId}:${e._mailbox}:${e.uid}`))
      .toEqual(['luke:INBOX:10', 'luke:Sent:10']);
  });
});
