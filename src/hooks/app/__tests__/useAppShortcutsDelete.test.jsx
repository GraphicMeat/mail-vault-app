// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, cleanup } from '@testing-library/react';

vi.mock('../../../services/api', () => ({
  sendNotification: vi.fn(() => Promise.resolve()),
}));

const { useAppShortcuts } = await import('../useAppShortcuts');
const { useSettingsStore, DEFAULT_SHORTCUTS } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');

function press(key) {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

const props = {
  setComposeState: vi.fn(), composeState: null, insightsOpen: false, notesOpen: false, contactsOpen: false,
  overlayOpen: false, showSettings: false, showShortcutsModal: false, setShowShortcutsModal: vi.fn(),
  closeInsights: vi.fn(), closeNotes: vi.fn(), closeContacts: vi.fn(), closeSettings: vi.fn(),
  openSettings: vi.fn(), setShowMoveDropdown: vi.fn(), setSnoozeKeys: vi.fn(),
};

// Ticked rows with a message open in the reader: the delete key used to
// delete only the open message and leave the ticked ones where they were.
describe('delete shortcut over a selection', () => {
  let deleteSelectedFromServer;
  let deleteEmailFromServer;

  beforeEach(() => {
    useSettingsStore.setState({ keyboardShortcuts: { ...DEFAULT_SHORTCUTS }, keyboardShortcutsEnabled: true });
    deleteSelectedFromServer = vi.fn(() => Promise.resolve({ deleted: [] }));
    deleteEmailFromServer = vi.fn(() => Promise.resolve());
    useMailStore.setState({
      selectedEmailIds: new Set(['a:INBOX:1', 'a:INBOX:2']),
      selectedEmailId: 'a:INBOX:3',
      selectedEmail: { uid: 3 },
      deleteSelectedFromServer,
      deleteEmailFromServer,
    });
    renderHook(() => useAppShortcuts(props));
  });

  afterEach(() => cleanup());

  it('# deletes every ticked message, not the open one', () => {
    press('#');
    expect(deleteSelectedFromServer).toHaveBeenCalledTimes(1);
    expect(deleteEmailFromServer).not.toHaveBeenCalled();
  });

  it.each(['Backspace', 'Delete'])('%s deletes the selection too', (key) => {
    press(key);
    expect(deleteSelectedFromServer).toHaveBeenCalledTimes(1);
  });

  it('with nothing ticked, deletes the open message', () => {
    useMailStore.setState({ selectedEmailIds: new Set() });
    press('Backspace');
    expect(deleteEmailFromServer).toHaveBeenCalledWith('a:INBOX:3');
    expect(deleteSelectedFromServer).not.toHaveBeenCalled();
  });

  it('Backspace inside a text field stays the field\'s', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    input.remove();
    expect(deleteSelectedFromServer).not.toHaveBeenCalled();
    expect(deleteEmailFromServer).not.toHaveBeenCalled();
  });

  it('a cleared delete binding leaves Backspace unbound', () => {
    cleanup();
    useSettingsStore.setState({ keyboardShortcuts: { ...DEFAULT_SHORTCUTS, delete: '' } });
    renderHook(() => useAppShortcuts(props));
    press('Backspace');
    expect(deleteSelectedFromServer).not.toHaveBeenCalled();
  });
});

// A mounted surface owns the key: when it declines (disabled, read-only, already choosing, still
// loading) Delete does nothing. The raw command runs only when no surface is mounted. A thread
// with no thread reader goes to the message surface (EmailViewer's confirmed delete) first.
describe('delete shortcut and the mounted surface', () => {
  let deleteEmailFromServer;
  let deleteSelectedFromServer;
  const listen = (name, fn) => {
    window.addEventListener(name, fn);
    return () => window.removeEventListener(name, fn);
  };

  beforeEach(() => {
    useSettingsStore.setState({ keyboardShortcuts: { ...DEFAULT_SHORTCUTS }, keyboardShortcutsEnabled: true });
    deleteEmailFromServer = vi.fn(() => Promise.resolve());
    deleteSelectedFromServer = vi.fn(() => Promise.resolve({ deleted: [] }));
    useMailStore.setState({
      selectedEmailIds: new Set(),
      selectedEmailId: 'a:INBOX:3',
      selectedEmail: null,
      selectedThread: { threadId: 't', emails: [{ uid: 3 }], lastEmail: { uid: 3 } },
      deleteEmailFromServer,
      deleteSelectedFromServer,
    });
    renderHook(() => useAppShortcuts(props));
  });

  afterEach(() => {
    cleanup();
    useMailStore.setState({ selectedThread: null });
  });

  it('a declining selection surface consumes the key: nothing is deleted', () => {
    useMailStore.setState({ selectedEmailIds: new Set(['a:INBOX:1']), selectedThread: null });
    const stop = listen('mail:delete-selection', (event) => event.preventDefault());
    try { press('Delete'); } finally { stop(); }
    expect(deleteSelectedFromServer).not.toHaveBeenCalled();
    expect(deleteEmailFromServer).not.toHaveBeenCalled();
  });

  it('a declining thread reader consumes the key: nothing is deleted', () => {
    const message = vi.fn();
    const stops = [listen('mail:delete-thread', (event) => event.preventDefault()), listen('mail:delete-message', message)];
    try { press('Delete'); } finally { stops.forEach((stop) => stop()); }
    expect(message).not.toHaveBeenCalled();
    expect(deleteEmailFromServer).not.toHaveBeenCalled();
  });

  it('a thread with no thread reader goes to the message surface', () => {
    const message = vi.fn((event) => event.preventDefault());
    const stop = listen('mail:delete-message', message);
    try { press('Delete'); } finally { stop(); }
    expect(message).toHaveBeenCalledOnce();
    expect(deleteEmailFromServer).not.toHaveBeenCalled();
  });

  it('with no surface mounted at all, the raw command runs', () => {
    press('Delete');
    expect(deleteEmailFromServer).toHaveBeenCalledWith('a:INBOX:3');
  });

  it('in the chat view, a mail left open in the hidden reader is not deleted', () => {
    useSettingsStore.setState({ viewStyle: 'chat' });
    try { press('Delete'); } finally { useSettingsStore.setState({ viewStyle: 'list' }); }
    expect(deleteEmailFromServer).not.toHaveBeenCalled();
  });
});

// A thread's open message has an id and no copy in the reader: no single-message
// verb may fall on its newest message. One whose body still loads looks alike.
describe('archive on what the reader shows', () => {
  const row = { uid: 7, _accountId: 'a', _mailbox: 'INBOX', subject: 'm7' };
  let saveEmailsLocally;
  beforeEach(() => {
    saveEmailsLocally = vi.fn();
    useSettingsStore.setState({ keyboardShortcuts: { ...DEFAULT_SHORTCUTS }, keyboardShortcutsEnabled: true });
    useMailStore.setState({
      activeAccountId: 'a', activeMailbox: 'INBOX', emails: [row], sortedEmails: [row], selectedEmailIds: new Set(),
      selectedEmail: null, selectedEmailId: 'a:INBOX:7', selectedThread: null, loadingEmail: false, saveEmailsLocally,
    });
    renderHook(() => useAppShortcuts(props));
  });
  afterEach(() => { cleanup(); useMailStore.setState({ selectedThread: null, loadingEmail: false }); });

  it('takes the message whose body still loads', () => {
    useMailStore.setState({ loadingEmail: true });
    press(DEFAULT_SHORTCUTS.archive);
    expect(saveEmailsLocally).toHaveBeenCalledWith([row]);
  });

  it('takes nothing out of an open thread', () => {
    useMailStore.setState({ selectedThread: { threadId: 't', emails: [row], lastEmail: row } });
    press(DEFAULT_SHORTCUTS.archive);
    expect(saveEmailsLocally).not.toHaveBeenCalled();
  });
});
