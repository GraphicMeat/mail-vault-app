// @vitest-environment jsdom

// An Inbox thread merges in Sent copies for context (`_fromSentFolder`). Those
// copies are not what the row stands for (threadRowMembers), and the Sent
// folder is often not in the vault, so a thread whose newest message is your
// own reply read as "On the server, not in your vault" in Vault view while
// every Inbox message of it was in the vault. The row's custody glyph is its
// newest in-folder message's.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, cleanup } from '@testing-library/react';

vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});
vi.mock('../LinkAlertIcon', () => ({ LinkAlertIcon: () => null }));
vi.mock('../SenderAlertIcon', () => ({ SenderAlertIcon: () => null, getSenderAlertLevel: () => null }));
vi.mock('../ReplyToAlertIcon', () => ({ ReplyToAlertIcon: () => null, getThreadReplyToMismatch: () => null }));
vi.mock('../RowActionMenu', () => ({ RowActionMenu: () => null }));
vi.mock('../RowActionMenuItems', () => ({ RowActionMenuItems: () => null }));
vi.mock('../RowQuickActions', () => ({ RowQuickActions: () => null }));
vi.mock('../email/MessageStateIcon', async (importOriginal) => ({
  ...(await importOriginal()),
  ConnectedStateIcon: ({ email }) => <span data-testid="state-of" data-uid={email?.uid} />,
}));
vi.mock('../../services/bodyScan', () => ({
  getLinkAlertLevel: () => null,
  getAlertsForEmails: () => [],
  getCachedAlerts: () => [],
}));
vi.mock('../../stores/mailStore', async () => {
  const { create } = await import('zustand');
  const store = create(() => ({}));
  const hook = (selector) => store(selector || (state => state));
  hook.getState = store.getState;
  hook.setState = store.setState;
  return { useMailStore: hook };
});

const { useMailStore } = await import('../../stores/mailStore');
const { ThreadRow, CompactThreadRow } = await import('../ThreadRow');

const inbox = { uid: 1001, _accountId: 'acct-1', _mailbox: 'INBOX', source: 'server', isArchived: true,
  subject: 'Bug report', from: { name: 'Ana', address: 'ana@example.com' }, date: '2026-11-05T09:00:00Z', flags: ['\\Seen'] };
const sentReply = { uid: 77, _accountId: 'acct-1', _mailbox: 'Sent', _fromSentFolder: true, source: 'server', isArchived: false,
  subject: 'Re: Bug report', from: { name: 'Me', address: 'me@example.com' }, date: '2026-11-05T12:00:00Z', flags: ['\\Seen'] };
const thread = () => ({ threadId: 't1', subject: 'Bug report', emails: [inbox, sentReply], lastEmail: sentReply, messageCount: 2, unreadCount: 0 });
const rowProps = {
  isSelected: false, onSelectThread: vi.fn(), onSelect: vi.fn(), onToggleSelection: vi.fn(), onSetSelection: vi.fn(),
  anyChecked: false, isChecked: false, style: {}, actions: { saveEmailsLocally: vi.fn(), saveEmailLocally: vi.fn() },
  menuOpen: false, onOpenMenu: vi.fn(), onCloseMenu: vi.fn(), onRequestDelete: vi.fn(), isSaving: false,
  onStartSaving: vi.fn(), onStopSaving: vi.fn(),
};

afterEach(cleanup);

describe('thread row custody reads its in-folder messages', () => {
  for (const [name, Row] of [['ThreadRow', ThreadRow], ['CompactThreadRow', CompactThreadRow]]) {
    it(`${name}: a newer Sent copy merged in does not speak for the row`, () => {
      useMailStore.setState({
        activeAccountId: 'acct-1', activeMailbox: 'INBOX', mailboxScope: null, unifiedInbox: false, viewMode: 'local',
        serverUids: { uids: new Set(), complete: true }, archivedEmailIds: new Set(),
      }, true);
      const { getByTestId } = render(<Row thread={thread()} {...rowProps} />);
      expect(getByTestId('state-of').getAttribute('data-uid')).toBe('1001');
    });
  }
});
