// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useThreadedDisplay } from '../useThreadedDisplay';

const inbox = { uid: 1, _mailbox: 'INBOX', subject: 'Plan', date: '2025-02-01T10:00:00', flags: ['\\Seen'] };
const unread = { uid: 2, _mailbox: 'INBOX', subject: 'Re: Plan', date: '2025-02-03T10:00:00', flags: [] };
const sent = { uid: 1, _fromSentFolder: true, subject: 'Re: Plan', date: '2025-02-02T10:00:00', flags: ['\\Seen'] };
const thread = {
  threadId: 't', messageCount: 3, emails: [inbox, sent, unread], lastEmail: unread,
  lastDate: Date.parse(unread.date),
};

// The INBOX thread holds the Sent copies merged in for context. Filtering the
// workspace list (Unread here) narrows the INBOX members, never your replies.
it('keeps merged Sent replies among the unfolded members of a filtered list', () => {
  const { result } = renderHook(() => useThreadedDisplay({
    displayEmails: [unread],
    searchActive: false,
    deferredThreads: new Map([['t', thread]]),
    expandedThreads: new Set(['t']),
    threadMode: 'expandable',
    threadSortOrder: 'oldest-first',
    visibleOnly: true,
  }));
  const members = result.current.threadedDisplay.filter((row) => row.type === 'thread-member');
  expect(members.map((row) => row.email)).toEqual([sent, unread]);
});

// A saved view's thread: the mail it does not find is there to read, whatever filter is on.
it('keeps the mail a view does not find among the unfolded members', () => {
  const rest = { ...inbox, _mailbox: 'Archive', _contextOnly: true };
  const { result } = renderHook(() => useThreadedDisplay({
    displayEmails: [unread],
    searchActive: false,
    deferredThreads: new Map([['t', { ...thread, messageCount: 2, emails: [rest, unread] }]]),
    expandedThreads: new Set(['t']),
    threadMode: 'expandable',
    threadSortOrder: 'oldest-first',
    visibleOnly: true,
  }));
  expect(result.current.threadedDisplay.map((row) => row.email ?? row.type)).toEqual(['thread', rest, unread]);
});
