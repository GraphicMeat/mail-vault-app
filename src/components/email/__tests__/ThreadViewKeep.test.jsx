// @vitest-environment jsdom
// Same mocks as ThreadViewQuickReplies.test.jsx.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';

const { bodies } = vi.hoisted(() => ({ bodies: new Map() }));
vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: options => ({
  scrollToIndex: vi.fn(), getOffsetForIndex: index => [index * 72, 'start'], measure: vi.fn(), measureElement: vi.fn(), getTotalSize: () => 144,
  getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, key: options.getItemKey(index), start: index * 72 })),
}) }));
vi.mock('../../../hooks/useChatBodyLoader', async () => {
  const { emailKey } = await import('../../../stores/slices/unifiedHelpers');
  return { emailKey, useChatBodyLoader: () => ({ bodiesMapRef: { current: bodies }, registerListener: () => () => {} }) };
});
// Each message's action bar, reduced to its keep action: what the host wires for it.
vi.mock('../EmailActionBar', () => ({ EmailActionBar: ({ email, onKeep, isKept, keepsThread }) => (onKeep
  ? <button data-testid={`bar-keep-${email.uid}`} data-keeps-thread={String(!!keepsThread)} aria-pressed={!!isKept} onClick={() => onKeep(email)}>keep</button>
  : null) }));
vi.mock('../../../utils/replyTarget', () => ({ replyTarget: async (header) => header }));
vi.mock('../../../services/daemonClient', () => ({ daemonCall: vi.fn() }));

const { ThreadView } = await import('../ThreadView');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { emailKey } = await import('../../../stores/slices/unifiedHelpers');

const { useKeepStore } = await import('../../../stores/keepStore');
const { useMailStore } = await import('../../../stores/mailStore');

const msg = (uid, date, extra = {}) => ({
  uid, _mailbox: 'INBOX', _accountId: 'acct', date, from: { name: 'Ann', address: 'ann@example.com' },
  to: [{ address: 'me@example.com' }], subject: 'Re: Lunch', messageId: `<m${uid}@x>`, ...extra,
});
// Your own reply, merged in from Sent, is the newest message of the thread.
const thread = { threadId: 'lunch', subject: 'Lunch', messageCount: 3, emails: [
  msg(1, '2026-09-01T10:00:00Z', { subject: 'Lunch' }),
  msg(2, '2026-09-02T10:00:00Z'),
  msg(40, '2026-09-03T10:00:00Z', { _mailbox: 'Sent', _fromSentFolder: true, from: { name: 'Me', address: 'me@example.com' } }),
] };

afterEach(() => { cleanup(); bodies.clear(); useKeepStore.setState({ items: [] }); });

describe('ThreadView keep', () => {
  it("the header's keep keeps the thread, not your own reply from Sent", () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    useMailStore.setState({ activeAccountId: 'acct', activeMailbox: 'INBOX' });
    render(<ThreadView thread={thread} />);
    fireEvent.click(screen.getByTestId('keep-toggle'));
    expect(useKeepStore.getState().items).toMatchObject([
      { accountId: 'acct', mailbox: 'INBOX', uid: 2, subject: 'Lunch', sender: { address: 'ann@example.com' } },
    ]);
  });

  it("a message's own keep keeps the thread, anchored on that message, under the correspondent", () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    useMailStore.setState({ activeAccountId: 'acct', activeMailbox: 'INBOX' });
    // Only the open message shows its action bar: open the thread on the first one.
    const view = render(<ThreadView thread={thread} openEmailKey={emailKey(thread.emails[0])} />);
    // It keeps the thread, so the bar names it Bookmark thread.
    expect(screen.getByTestId('bar-keep-1').getAttribute('data-keeps-thread')).toBe('true');
    fireEvent.click(screen.getByTestId('bar-keep-1'));
    expect(useKeepStore.getState().items).toMatchObject([
      { accountId: 'acct', mailbox: 'INBOX', uid: 1, subject: 'Lunch', sender: { address: 'ann@example.com' } },
    ]);
    expect(screen.getByTestId('bar-keep-1').getAttribute('aria-pressed')).toBe('true');
    // Another message re-anchors the one kept thread; the header shows it kept.
    view.rerender(<ThreadView thread={thread} openEmailKey={emailKey(thread.emails[2])} />);
    expect(screen.getByTestId('bar-keep-40').getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByTestId('bar-keep-40'));
    expect(useKeepStore.getState().items).toMatchObject([
      { accountId: 'acct', mailbox: 'Sent', uid: 40, subject: 'Lunch', sender: { address: 'ann@example.com' } },
    ]);
    expect(screen.getByTestId('bar-keep-40').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('keep-toggle').getAttribute('aria-pressed')).toBe('true');
    // The anchor's own keep takes the thread out.
    fireEvent.click(screen.getByTestId('bar-keep-40'));
    expect(useKeepStore.getState().items).toEqual([]);
  });
});

