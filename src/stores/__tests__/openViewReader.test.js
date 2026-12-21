// @vitest-environment jsdom
// Opening another view is a move, like switching account: the open message
// closes with it. On the phone the reader covers the list, so a message left
// open hid the view that was just picked from the drawer. A re-run of the view
// on screen (a refresh, a pick of one of its folders) leaves the reader alone.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const daemonCall = vi.hoisted(() => vi.fn());
vi.mock('../../services/daemonClient', () => ({
  daemonCall,
  DaemonError: class DaemonError extends Error {},
}));

const { useMailStore } = await import('../mailStore');
const { useViewStore, __resetViewCountsForTests } = await import('../viewStore');

const TRAVEL = { id: 'v1', name: 'Travel', def: { query: 'ticket' } };
const RECEIPTS = { id: 'v2', name: 'Receipts', def: { query: 'invoice' } };
const SENT = { key: 'sent', role: 'sent', name: 'Sent', count: 1, unread: 0, targets: { a: 'Sent' } };
const INBOX = { key: 'inbox', role: 'inbox', name: 'INBOX', count: 1, unread: 0, targets: { a: 'INBOX' } };
const message = { uid: 7, subject: 'Your train', _accountId: 'a', _mailbox: 'INBOX' };

const cancelSelection = vi.fn();
const views = () => useViewStore.getState();
const readMessage = () => useMailStore.setState({
  selectedEmailId: 'a|INBOX|7', selectedEmail: message, selectedEmailSource: 'local',
  selectedThread: { threadId: 't', emails: [message], lastEmail: message },
  selectedEmailIds: new Set(['a|INBOX|7']), selectedEmailSnapshots: new Map([['a|INBOX|7', message]]),
  loadingEmail: true,
});
const reader = () => {
  const { selectedEmailId, selectedEmail, selectedThread, loadingEmail, selectedEmailIds } = useMailStore.getState();
  return { selectedEmailId, selectedEmail, selectedThread, loadingEmail, ticked: selectedEmailIds.size };
};
const CLOSED = { selectedEmailId: null, selectedEmail: null, selectedThread: null, loadingEmail: false, ticked: 0 };

beforeEach(() => {
  daemonCall.mockReset().mockImplementation(async (method) => {
    if (method === 'views.folders') return { available: true, folders: [INBOX, SENT] };
    if (method === 'views.evaluate') return { available: true, rows: [message], total: 1 };
    return {};
  });
  cancelSelection.mockReset();
  useMailStore.setState({ accounts: [{ id: 'a', email: 'me@x.test' }], activeAccountId: 'a', activeMailbox: 'INBOX', _cancelSelection: cancelSelection });
  useViewStore.setState({ views: [TRAVEL, RECEIPTS], counts: {}, activeViewId: null, activeFolderKey: null, viewFolders: [], unavailableReason: null, loading: false });
  __resetViewCountsForTests();
});

describe('the open message when a view opens', () => {
  it('closes as a view opens over a mailbox, before the view answers', async () => {
    readMessage();
    const opening = views().openView(TRAVEL, { inbox: true });
    expect(reader()).toEqual(CLOSED);
    expect(cancelSelection).toHaveBeenCalled();
    await opening;
  });

  it('closes as one view replaces another', async () => {
    await views().openView(TRAVEL);
    readMessage();
    await views().openView(RECEIPTS);
    expect(reader()).toEqual(CLOSED);
  });

  it('stays open while the view on screen runs again', async () => {
    await views().openView(TRAVEL);
    readMessage();
    const before = reader();
    await views().openView(TRAVEL.id);
    expect(reader()).toEqual(before);
    expect(await views().refreshOpenView()).toBe(true);
    expect(reader()).toEqual(before);
  });

  it('stays open as the view narrows to a folder and widens again', async () => {
    await views().openView(TRAVEL, { inbox: true });
    readMessage();
    const before = reader();
    expect(await views().openViewFolder('sent')).toBe(true);
    expect(views().activeFolderKey).toBe('sent');
    expect(reader()).toEqual(before);
    await views().openView(TRAVEL, { folder: null });
    expect(reader()).toEqual(before);
  });
});
