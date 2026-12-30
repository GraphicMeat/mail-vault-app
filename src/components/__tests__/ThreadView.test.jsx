// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import '../../services/workflows/bindStoreActions';
const { bodies, offsetOf } = vi.hoisted(() => ({ bodies: new Map(), offsetOf: { index: index => index * 72 } }));
const list = () => document.querySelector('.thread-reader .overflow-y-auto');
// One virtualizer for the life of the reader, as the real hook gives.
vi.mock('@tanstack/react-virtual', async () => {
  const { useRef } = await import('react');
  return { useVirtualizer: options => Object.assign(useRef({
    getOffsetForIndex: index => [offsetOf.index(index), 'start'], measure: vi.fn(), measureElement: vi.fn(), getTotalSize: () => 144,
  }).current, {
    measurementsCache: Array.from({ length: options.count }, (_, index) => ({ start: offsetOf.index(index) })),
    getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, key: options.getItemKey(index), start: index * 72 })),
  }) };
});
vi.mock('../../hooks/useChatBodyLoader', async () => {
  const { emailKey } = await import('../../stores/slices/unifiedHelpers');
  return { emailKey, useChatBodyLoader: () => ({ bodiesMapRef: { current: bodies }, registerListener: () => () => {} }) };
});
// The props each message's bar was last handed, by folder.
const bars = vi.hoisted(() => new Map());
vi.mock('../email/EmailActionBar', () => ({ EmailActionBar: (props) => { bars.set(props.email._mailbox, props); return null; } }));
vi.mock('../../utils/replyTarget', () => ({ replyTarget: async (header) => header }));
const { ThreadView } = await import('../email/ThreadView');
const { useSettingsStore } = await import('../../stores/settingsStore');
const { useMailStore } = await import('../../stores/mailStore');
const emails = [
  { uid: 7, _mailbox: 'INBOX', date: '2026-09-01', from: { name: 'Older', address: 'old@example.com' }, to: [], subject: 'Earlier' },
  { uid: 7, _mailbox: 'Sent', date: '2026-09-02', from: { name: 'Newest', address: 'new@example.com' }, to: [], subject: 'Latest' },
];
const thread = { threadId: 'one', subject: 'Conversation', emails, messageCount: 2 };
afterEach(() => { cleanup(); bodies.clear(); bars.clear(); vi.clearAllMocks(); });
describe('thread reader layouts', () => {
  it('opens the newest full message identity and follows changes to sort order', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    render(<ThreadView thread={thread} />);
    expect(list().scrollTop).toBe(1 * 72);
    expect(screen.getAllByTestId('header-toggle').map(node => node.getAttribute('aria-expanded'))).toEqual(['false', 'true']);
    act(() => useSettingsStore.setState({ threadSortOrder: 'newest-first' }));
    expect(list().scrollTop).toBe(0 * 72);
    expect(screen.getAllByTestId('header-toggle').map(node => node.getAttribute('aria-expanded'))).toEqual(['true', 'false']);
  });
  it('saves the layout and selects a different message in split view', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    render(<ThreadView thread={thread} />);
    fireEvent.click(screen.getByRole('button', { name: 'Thread options' }));
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    expect(useSettingsStore.getState().threadReaderLayout).toBe('split');
    expect(screen.getByRole('button', { name: /Newest.*Latest/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: /Older.*Earlier/ }));
    expect(screen.getByRole('button', { name: /Older.*Earlier/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByTestId('sender-header')).toHaveLength(1);
  });
  it('expands a compact summary without composing a reply', () => {
    useSettingsStore.setState({ threadReaderLayout: 'compact', threadSortOrder: 'oldest-first' });
    const onComposeReply = vi.fn();
    render(<ThreadView thread={thread} onComposeReply={onComposeReply} />);
    fireEvent.click(screen.getByRole('button', { name: /Older.*Earlier/ }));
    expect(screen.getAllByTestId('header-toggle')).toHaveLength(2);
    expect(onComposeReply).not.toHaveBeenCalled();
  });
  it('names the recipient on a collapsed compact summary', () => {
    useSettingsStore.setState({ threadReaderLayout: 'compact', threadSortOrder: 'oldest-first' });
    const addressed = emails.map((e, i) => ({ ...e, to: [{ name: i ? 'Reader' : 'Guoda', address: 'r@example.com' }] }));
    render(<ThreadView thread={{ ...thread, emails: addressed }} />);
    expect(screen.getByRole('button', { name: /Older.*To: Guoda/ })).toBeTruthy();
  });
});

describe('thread message click targets', () => {
  // The thread reader is a list of messages: a click on a message opens or
  // shuts it, and only the sender's address writes back to him.
  const expandedFlags = () => screen.getAllByTestId('header-toggle').map(n => n.getAttribute('aria-expanded'));

  it('a click on a folded message unfolds it instead of composing', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const onComposeReply = vi.fn();
    render(<ThreadView thread={thread} onComposeReply={onComposeReply} />);
    expect(expandedFlags()).toEqual(['false', 'true']);
    fireEvent.click(screen.getAllByTestId('thread-email-header')[0]);
    expect(expandedFlags()).toEqual(['true', 'true']);
    expect(onComposeReply).not.toHaveBeenCalled();
  });

  it('a click on an unfolded message folds it again', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    render(<ThreadView thread={thread} onComposeReply={vi.fn()} />);
    fireEvent.click(screen.getAllByTestId('thread-email-header')[1]);
    expect(expandedFlags()).toEqual(['false', 'false']);
  });

  it('a click on the sender address composes to THAT message', async () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const onComposeReply = vi.fn();
    render(<ThreadView thread={thread} onComposeReply={onComposeReply} />);
    await act(async () => { fireEvent.click(screen.getAllByTestId('sender-address')[0]); });
    expect(onComposeReply).toHaveBeenCalledTimes(1);
    expect(onComposeReply.mock.calls[0][0]).toBe('reply');
    expect(onComposeReply.mock.calls[0][1].from.address).toBe('old@example.com');
    // Composing left the message folded — the two acts are independent.
    expect(expandedFlags()).toEqual(['false', 'true']);
  });
});

describe('thread body loading', () => {
  it('shows an animated status indicator while a body loads', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    bodies.set('|INBOX|7', { status: 'loading', email: null });
    bodies.set('|Sent|7', { status: 'loading', email: null });
    render(<ThreadView thread={thread} />);
    const indicators = screen.getAllByRole('status', { name: /Loading message/ });
    expect(indicators.length).toBeGreaterThan(0);
    expect(indicators[0].querySelector('.animate-spin')).toBeTruthy();
  });
});

// A message of the open folder is archived when its flag says so or the
// folder's archived uids hold it (Server view writes the flag false); a
// message of another folder never reads the open folder's uids.
describe('thread message archived state', () => {
  it('reads the open folder\'s archived uids for its own message only', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    useMailStore.setState({ activeAccountId: 'acct-1', activeMailbox: 'INBOX', mailboxScope: null, unifiedInbox: false, archivedEmailIds: new Set(['acct-1:INBOX:7']) });
    const own = [
      { ...emails[0], _accountId: 'acct-1', isArchived: false },
      { ...emails[1], _accountId: 'acct-1' },
    ];
    render(<ThreadView thread={{ ...thread, emails: own }} />);
    fireEvent.click(screen.getAllByTestId('header-toggle')[0]);
    expect(bars.get('INBOX').isArchived).toBe(true);
    expect(bars.get('Sent').isArchived).toBe(false);
    useMailStore.setState({ activeAccountId: null, activeMailbox: null, archivedEmailIds: new Set() });
  });
});

describe('thread anchor (Go to mailbox)', () => {
  const expandedFlags = () => screen.getAllByTestId('header-toggle').map(n => n.getAttribute('aria-expanded'));
  const older = '|INBOX|7';
  const newest = '|Sent|7';
  const other = {
    threadId: 'two', subject: 'Other', messageCount: 2,
    emails: [
      { uid: 21, _mailbox: 'INBOX', date: '2026-09-03', from: { name: 'First', address: 'f@example.com' }, to: [], subject: 'First' },
      { uid: 22, _mailbox: 'INBOX', date: '2026-09-04', from: { name: 'Second', address: 's@example.com' }, to: [], subject: 'Second' },
    ],
  };

  it('opens and scrolls to the message it was asked to land on, not the newest', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    render(<ThreadView thread={thread} openEmailKey={older} />);
    expect(expandedFlags()).toEqual(['true', 'false']);
    expect(list().scrollTop).toBe(0 * 72);
  });

  it('moves to another message of the same open thread when the anchor changes', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const { rerender } = render(<ThreadView thread={thread} openEmailKey={older} />);
    rerender(<ThreadView thread={thread} openEmailKey={newest} />);
    expect(expandedFlags()).toEqual(['false', 'true']);
    expect(list().scrollTop).toBe(1 * 72);
  });

  // The list has a page of a long conversation; the older messages come a moment later, above it.
  const earlier = { uid: 3, _mailbox: 'INBOX', date: '2026-08-01', from: { name: 'First', address: 'f@example.com' }, to: [], subject: 'First' };

  it('goes with the open message when older ones come in above it', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const { rerender } = render(<ThreadView thread={thread} />);
    expect(list().scrollTop).toBe(1 * 72);
    rerender(<ThreadView thread={{ ...thread, emails: [earlier, ...emails] }} />);
    expect(list().scrollTop).toBe(2 * 72);
  });

  it('keeps the line being read when older ones come in above it', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const { rerender } = render(<ThreadView thread={thread} />);
    list().scrollTop = 72 + 300;
    fireEvent.scroll(list());
    rerender(<ThreadView thread={{ ...thread, emails: [earlier, ...emails] }} />);
    expect(list().scrollTop).toBe(72 + 300 + 72);
  });

  it('lands on the anchor when the mounted view is reused for another thread', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const { rerender } = render(<ThreadView thread={thread} />);
    rerender(<ThreadView thread={other} openEmailKey="|INBOX|21" />);
    expect(expandedFlags()).toEqual(['true', 'false']);
    expect(list().scrollTop).toBe(0 * 72);
  });

  it('keeps the message open when the anchor is cleared, and ignores one the thread lacks', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const { rerender } = render(<ThreadView thread={thread} openEmailKey={older} />);
    rerender(<ThreadView thread={thread} openEmailKey={null} />);
    expect(expandedFlags()).toEqual(['true', 'false']);
    rerender(<ThreadView thread={thread} openEmailKey="|INBOX|999" />);
    expect(expandedFlags()).toEqual(['true', 'false']);
  });

  it('still opens the newest of another thread when it has no anchor', () => {
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const { rerender } = render(<ThreadView thread={thread} openEmailKey={older} />);
    rerender(<ThreadView thread={other} />);
    expect(expandedFlags()).toEqual(['false', 'true']);
  });
});

// On a phone the header scrolls with the messages (preview/phone.css): the reader scrolls, not the
// list in it. phone-thread.mjs has the real layout.
describe('a thread that scrolls as one', () => {
  const heights = { top: 154, row: 142 };
  const outer = () => document.querySelector('.thread-reader');
  function lay() {
    const at = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
      const index = this.dataset?.index;
      const top = index === undefined ? 0 : heights.top + index * heights.row - (outer()?.scrollTop || 0);
      return { top, bottom: top + heights.row, height: heights.row, left: 0, right: 0, width: 0 };
    });
    const flat = offsetOf.index;
    offsetOf.index = index => heights.top + index * heights.row;
    const root = document.documentElement;
    root.dataset.shell = 'mobile';
    root.dataset.fold = 'closed';
    return () => { offsetOf.index = flat; at.mockRestore(); delete root.dataset.shell; delete root.dataset.fold; };
  }

  it('comes up at the newest message, and stays there as the rows are measured', () => {
    const undo = lay();
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const { rerender } = render(<ThreadView thread={thread} />);
    expect(outer().scrollTop).toBe(154 + 142);
    heights.row = 200;
    rerender(<ThreadView thread={{ ...thread }} />);
    expect(outer().scrollTop).toBe(154 + 200);
    heights.row = 142;
    undo();
  });

  it('leaves a thread the reader has touched where it is', () => {
    const undo = lay();
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const { rerender } = render(<ThreadView thread={thread} />);
    fireEvent.pointerDown(outer());
    outer().scrollTop = 20;
    rerender(<ThreadView thread={{ ...thread }} />);
    expect(outer().scrollTop).toBe(20);
    undo();
  });

  // A finger that starts on the mail's own frame sends this page no touch, only the scroll.
  it('leaves a thread scrolled from inside a mail where it is', () => {
    const undo = lay();
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'oldest-first' });
    const { rerender } = render(<ThreadView thread={thread} />);
    fireEvent.scroll(outer()); // its own way to the open message
    rerender(<ThreadView thread={{ ...thread }} />);
    expect(outer().scrollTop).toBe(154 + 142);
    outer().scrollTop = 420;
    fireEvent.scroll(outer());
    rerender(<ThreadView thread={{ ...thread }} />);
    expect(outer().scrollTop).toBe(420);
    undo();
  });

  it('starts at the top when the newest message is the first', () => {
    const undo = lay();
    useSettingsStore.setState({ threadReaderLayout: 'timeline', threadSortOrder: 'newest-first' });
    render(<ThreadView thread={thread} />);
    expect(outer().scrollTop).toBe(0);
    undo();
  });
});
