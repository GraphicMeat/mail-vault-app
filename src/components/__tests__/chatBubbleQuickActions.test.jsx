// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { create } from 'zustand';

const mocks = vi.hoisted(() => ({
  config: { mode: 'inline', palette: 'neutral', entries: [] },
  folders: {},
  settings: { markAsReadMode: 'manual', signatureDisplay: 'smart', linkSafetyEnabled: false, linkSafetyClickConfirm: false, actionButtonDisplay: 'icon-label', localMailLabels: [], emailTemplates: [], applyLocalMailLabel: vi.fn() },
  accountState: { activeAccountId: 'acct-a', activeMailbox: 'UNIFIED' },
  messageListState: { archivedEmailIds: new Set() },
  applyFlagToKeys: vi.fn().mockResolvedValue(undefined),
  purgeEverywhere: vi.fn().mockResolvedValue({ deleted: 1, failed: 0 }),
  bodies: new Map(),
}));

vi.mock('@tanstack/react-virtual', () => ({ useVirtualizer: options => ({
  scrollToIndex: vi.fn(), measureElement: vi.fn(), getTotalSize: () => 300,
  getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, key: index, start: index * 96 })),
}) }));
vi.mock('framer-motion', () => ({
  motion: { div: React.forwardRef((props, ref) => React.createElement('div', { ...props, ref })) },
  AnimatePresence: ({ children }) => children,
}));
vi.mock('../../hooks/useChatBodyLoader', async () => {
  const { emailKey } = await import('../../stores/slices/unifiedHelpers');
  return { emailKey, useChatBodyLoader: () => ({ bodiesMapRef: { current: mocks.bodies }, registerListener: () => () => {} }) };
});
vi.mock('../../hooks/useQuickActionConfiguration', () => ({
  useQuickActionConfiguration: () => ({ config: mocks.config, scope: null }),
}));
vi.mock('../QuickActions', () => ({
  QuickActions: ({ descriptors = [] }) => React.createElement('div', null,
    descriptors.map(descriptor => React.createElement('button', {
      key: descriptor.id,
      type: 'button',
      'data-testid': `chat-action-${descriptor.action}`,
      disabled: descriptor.disabled,
      ref: descriptor.buttonRef,
      onClick: () => { void descriptor.onActivate?.(); },
    }, descriptor.label))),
}));
vi.mock('../MoveToFolderDropdown', () => ({
  MoveToFolderDropdown: ({ accountId, currentMailbox, onMove }) => React.createElement('div', {
    'data-testid': 'chat-move-dropdown', 'data-account-id': accountId, 'data-current-mailbox': currentMailbox,
  }, React.createElement('button', { type: 'button', 'data-testid': 'chat-move-archive', onClick: () => onMove('Archive') }, 'Move to Archive')),
}));
vi.mock('../EmailViewer', () => ({ AttachmentItem: () => null }));
vi.mock('../email/SenderInfoPopover', () => ({ SenderInfoPopover: () => null }));
vi.mock('../email/FullViewEmailModal', () => ({ FullViewEmailModal: () => null }));
vi.mock('../TagChips', () => ({ TagChips: () => null }));
vi.mock('../LinkSafetyModal', () => ({ LinkSafetyModal: () => null }));
vi.mock('../../i18n/index.js', () => ({ t: key => key, tErr: key => key, getLocale: () => 'en', useT: () => key => key }));
vi.mock('../../services/rowVerdicts', () => ({ recordTrackerSummary: vi.fn(), recordLinkAlert: vi.fn() }));
vi.mock('../../services/bodyScan', async (orig) => (await import('../../test/bodyScan')).stubBodyScan(orig, () => (
  { trackers: [], count: 0, https: 0, summary: null, html: '', alerts: [], maxAlertLevel: null, scanned: true })));
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: Object.assign(selector => selector(mocks.settings), { getState: () => mocks.settings }),
  isTrackerBlockingActive: () => false,
}));

const ACCOUNT_A = { id: 'acct-a', email: 'a@example.test' };
const ACCOUNT_B = { id: 'acct-b', email: 'b@example.test' };
let mailStore;
function useMailStore(selector) { return mailStore(selector); }
useMailStore.getState = (...args) => mailStore.getState(...args);
useMailStore.setState = (...args) => mailStore.setState(...args);
vi.mock('../../stores/mailStore', () => ({ useMailStore }));

vi.mock('../../stores/accountStore', () => ({ useAccountStore: selector => selector(mocks.accountState) }));
vi.mock('../../stores/messageListStore', () => ({ useMessageListStore: selector => selector(mocks.messageListState) }));
vi.mock('../../stores/themeStore', () => ({
  useThemeStore: selector => selector({ theme: 'light', palette: 'graphite' }),
  selectTheme: s => s.captureTheme ?? s.theme,
}));
vi.mock('../../services/cacheManager', () => ({ getAccountCacheMailboxes: accountId => mocks.folders[accountId] || [] }));
vi.mock('../../services/workflows/messageMutations', () => ({
  applyFlagToKeys: (...args) => mocks.applyFlagToKeys(...args),
  purgeEverywhereReporting: (...args) => mocks.purgeEverywhere(...args),
}));

let ChatBubbleView;

function makeMailState(overrides = {}) {
  const state = {
    activeAccountId: ACCOUNT_A.id, activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedFolder: 'INBOX', mailboxScope: null,
    getChatEmails: () => [], sortedEmails: [],
    accounts: [ACCOUNT_A, ACCOUNT_B], mailboxes: [{ path: 'Archive', name: 'Archive' }],
    selectedEmailIds: new Set(['unrelated']), backedUpKeys: null, backedUpScopes: null, backupConfigured: null,
    saveEmailsLocally: vi.fn().mockResolvedValue(undefined), removeLocalEmail: vi.fn().mockResolvedValue(undefined),
    deleteEmailFromServer: vi.fn().mockResolvedValue(undefined),
    setSelection: vi.fn(keys => mailStore.setState({ selectedEmailIds: new Set(keys) })),
    markSelectedAsRead: vi.fn().mockResolvedValue(undefined), markSelectedAsUnread: vi.fn().mockResolvedValue(undefined),
    toggleFlagged: vi.fn().mockResolvedValue(undefined),
    purgeSelectedEverywhere: vi.fn().mockResolvedValue({ deleted: 1, failed: 0 }),
    moveEmails: vi.fn().mockResolvedValue(undefined),
  };
  return { ...state, ...overrides };
}

const action = (name, params = {}) => ({ id: params.id || name, action: name, params });
const setActions = (...entries) => { mocks.config = { mode: 'inline', palette: 'neutral', entries }; };
const email = (overrides = {}) => ({
  uid: 73, subject: 'Scoped chat message', date: '2026-09-01T10:00:00Z',
  from: { name: 'Sender', address: 'sender@example.test' }, to: [{ address: 'recipient@example.test' }],
  text: 'A short message', flags: [], source: 'server', _accountId: ACCOUNT_B.id, _mailbox: 'Sent', ...overrides,
});

function renderChat(target, onReply = vi.fn()) {
  const thread = { subject: 'Scoped chat message', emails: [target] };
  return render(<ChatBubbleView correspondent={{ name: 'Sender', email: 'sender@example.test' }}
    threadId="thread-1" threadsMap={new Map([['thread-1', thread]])} userEmail="self@example.test" onReply={onReply} />);
}

function actionButton(name) { return screen.getByTestId(`chat-action-${name}`); }
async function confirm() {
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getAllByRole('button').at(-1));
}

beforeEach(async () => {
  mailStore = create(() => makeMailState());
  mocks.messageListState.archivedEmailIds = new Set();
  mocks.config = { mode: 'inline', palette: 'neutral', entries: [] };
  mocks.folders = {};
  mocks.bodies.clear();
  mocks.applyFlagToKeys.mockReset().mockResolvedValue(undefined);
  mocks.purgeEverywhere.mockReset().mockResolvedValue({ deleted: 1, failed: 0 });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', callback => setTimeout(callback, 0));
  if (!ChatBubbleView) ({ ChatBubbleView } = await import('../ChatBubbleView'));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('chat bubble configurable actions', () => {
  // A tap also sends mouseenter, before its click. The bar it opened pushed the bubble down, and
  // iOS drops a click whose hover changed the page: every small button took two taps.
  it('opens its actions after the tap, not under it', () => {
    setActions(action('archive'));
    renderChat(email({ uid: 71 }));
    const container = screen.getByRole('group').parentElement.parentElement;
    fireEvent.pointerDown(container, { pointerType: 'touch' });
    fireEvent.mouseEnter(container);
    fireEvent.focus(screen.getByRole('group'));
    expect(screen.queryByTestId('chat-action-archive')).toBeNull();
    fireEvent.click(container);
    expect(screen.getByTestId('chat-action-archive')).toBeTruthy();
    fireEvent.mouseLeave(container);
    expect(screen.queryByTestId('chat-action-archive')).toBeNull();
  });

  it('confirms a scoped server delete and keeps the keyboard toolbar mounted during the portal', async () => {
    setActions(action('delete'));
    const target = email({ uid: 73 });
    renderChat(target);
    const bubble = screen.getByRole('group', { name: 'chat.bubble.emailContent' });
    const container = bubble.parentElement.parentElement;
    fireEvent.mouseEnter(container);
    const button = actionButton('delete');
    fireEvent.focus(button);
    fireEvent.mouseLeave(container);
    fireEvent.click(button);

    const dialog = await screen.findByRole('alertdialog');
    expect(document.body.contains(dialog)).toBe(true);
    expect(actionButton('delete')).toBeTruthy();
    expect(mailStore.getState().deleteEmailFromServer).not.toHaveBeenCalled();
    await confirm();
    await waitFor(() => expect(mailStore.getState().deleteEmailFromServer).toHaveBeenCalledWith(73, {
      accountId: ACCOUNT_B.id, mailboxOverride: 'Sent',
    }));
  });

  it('archives the tagged message and confirms unarchive against its exact location', async () => {
    setActions(action('archive'));
    renderChat(email({ uid: 74 }));
    fireEvent.mouseEnter(screen.getByRole('group').parentElement.parentElement);
    fireEvent.click(actionButton('archive'));
    expect(mailStore.getState().saveEmailsLocally).toHaveBeenCalledWith([
      expect.objectContaining({ uid: 74, _accountId: ACCOUNT_B.id, _mailbox: 'Sent' }),
    ]);
    cleanup();

    setActions(action('unarchive'));
    renderChat(email({ uid: 75, isArchived: true }));
    fireEvent.mouseEnter(screen.getByRole('group').parentElement.parentElement);
    fireEvent.click(actionButton('unarchive'));
    expect(mailStore.getState().removeLocalEmail).not.toHaveBeenCalled();
    await confirm();
    await waitFor(() => expect(mailStore.getState().removeLocalEmail).toHaveBeenCalledWith(75, {
      accountId: ACCOUNT_B.id, mailbox: 'Sent',
    }));
  });

  // Server view writes isArchived false on every row it lists; the open
  // folder's archived uids still say the vault holds the message.
  it('offers Unarchive for an open-folder message its folder holds archived, whatever its flag says', () => {
    mocks.accountState = { activeAccountId: ACCOUNT_A.id, activeMailbox: 'INBOX' };
    mailStore.setState({ activeMailbox: 'INBOX', unifiedInbox: false });
    mocks.messageListState.archivedEmailIds = new Set([`${ACCOUNT_A.id}:INBOX:82`]);
    setActions(action('archive'));
    renderChat(email({ uid: 82, isArchived: false, _accountId: ACCOUNT_A.id, _mailbox: 'INBOX' }));
    fireEvent.mouseEnter(screen.getByRole('group').parentElement.parentElement);
    expect(actionButton('archive').textContent).toBe('rowMenu.unarchive');
    mocks.accountState = { activeAccountId: 'acct-a', activeMailbox: 'UNIFIED' };
  });

  it('purges only when backup custody is proven and preserves unrelated selection', async () => {
    setActions(action('deleteEverywhere'));
    const key = `${ACCOUNT_B.id}:Sent:76`;
    mailStore.setState({ backedUpKeys: new Set([key]), backedUpScopes: new Set([`${ACCOUNT_B.id}:Sent`]), backupConfigured: true });
    renderChat(email({ uid: 76 }));
    fireEvent.mouseEnter(screen.getByRole('group').parentElement.parentElement);
    fireEvent.click(actionButton('deleteEverywhere'));
    expect(mailStore.getState().purgeSelectedEverywhere).not.toHaveBeenCalled();
    let releasePurge;
    mocks.purgeEverywhere.mockImplementationOnce(() => new Promise(resolve => { releasePurge = resolve; }));
    await confirm();
    await waitFor(() => expect(mocks.purgeEverywhere).toHaveBeenCalledWith([key], { scope: expect.objectContaining({ keys: [key], targetHints: [expect.objectContaining({ uid: 76, accountId: ACCOUNT_B.id, mailbox: 'Sent' })] }) }));
    mailStore.setState({ selectedEmailIds: new Set(['new-selection']) });
    releasePurge({ deleted: 1, failed: 0 });
    await waitFor(() => expect(mailStore.getState().selectedEmailIds).toEqual(new Set(['new-selection'])));
    expect(mailStore.getState().setSelection).not.toHaveBeenCalled();
    cleanup();

    // No backup drive: stale backup keys prove nothing, so the purge names
    // the server alone (the reader offers it whatever the custody).
    mailStore.setState({ backedUpKeys: new Set([key]), backedUpScopes: new Set([`${ACCOUNT_B.id}:Sent`]), backupConfigured: false });
    renderChat(email({ uid: 76 }));
    fireEvent.mouseEnter(screen.getByRole('group').parentElement.parentElement);
    fireEvent.click(actionButton('deleteEverywhere'));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getAllByRole('button').at(-1).textContent.trim()).toBe('rowMenu.deleteServer');
  });

  it('moves, marks read, and stars with the full account-mailbox key', async () => {
    setActions(action('move'), action('toggleRead'), action('star'));
    const moveEmails = mailStore.getState().moveEmails;
    renderChat(email({ uid: 77 }));
    fireEvent.mouseEnter(screen.getByRole('group').parentElement.parentElement);

    fireEvent.click(actionButton('move'));
    const picker = await screen.findByTestId('chat-move-dropdown');
    expect(picker.getAttribute('data-account-id')).toBe(ACCOUNT_B.id);
    expect(picker.getAttribute('data-current-mailbox')).toBe('Sent');
    fireEvent.click(screen.getByTestId('chat-move-archive'));
    expect(moveEmails).toHaveBeenCalledWith([`${ACCOUNT_B.id}:Sent:77`], 'Archive');

    fireEvent.click(actionButton('toggleRead'));
    await waitFor(() => expect(mocks.applyFlagToKeys).toHaveBeenCalledWith([`${ACCOUNT_B.id}:Sent:77`], '\\Seen', true));
    expect(mailStore.getState().setSelection).not.toHaveBeenCalled();
    expect(mailStore.getState().selectedEmailIds).toEqual(new Set(['unrelated']));

    fireEvent.click(actionButton('star'));
    expect(mocks.applyFlagToKeys).toHaveBeenLastCalledWith([`${ACCOUNT_B.id}:Sent:77`], '\\Flagged', true);
  });

  it('hides server mutations for read-only and local-only messages while keeping local unarchive', () => {
    setActions(action('deleteServer'), action('deleteEverywhere'), action('move'), action('markRead'), action('star'));
    renderChat(email({ uid: 78, _insightsReadOnly: true }));
    fireEvent.mouseEnter(screen.getByRole('group').parentElement.parentElement);
    for (const name of ['deleteServer', 'deleteEverywhere', 'move', 'markRead', 'star']) expect(screen.queryByTestId(`chat-action-${name}`)).toBeNull();
    cleanup();

    setActions(action('deleteServer'), action('move'), action('markRead'), action('star'), action('unarchive'));
    renderChat(email({ uid: 79, source: 'local-only', isArchived: true }));
    fireEvent.mouseEnter(screen.getByRole('group').parentElement.parentElement);
    for (const name of ['deleteServer', 'move', 'markRead', 'star']) expect(screen.queryByTestId(`chat-action-${name}`)).toBeNull();
    expect(screen.queryByTestId('chat-action-unarchive')).not.toBeNull();
  });
});

// The bar is wider than most bubbles. In the bubble's column it widened the bubble under the pointer,
// re-wrapped the mail and pushed the messages below it down.
describe('the action bar lies over the row, out of its layout', () => {
  const css = readFileSync('src/styles/reader-chrome.css', 'utf8');
  const rule = selector => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.[\]]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? '';
  const rowOf = () => screen.getByRole('group').parentElement.parentElement;
  const bar = () => document.querySelector('.email-action-chat');

  it('takes no width or height from the bubble, and is placed by the row, not by the bubble', () => {
    expect(rule('.email-action-chat')).toMatch(/position: absolute/);
    expect(rule('.email-action-chat')).toMatch(/max-width: calc\(100% - 40px\)/);
    setActions(action('archive'));
    renderChat(email());
    fireEvent.mouseEnter(rowOf());
    expect(rowOf().classList.contains('relative')).toBe(true);
    for (let el = bar().parentElement; el !== rowOf(); el = el.parentElement) expect(el.className).not.toMatch(/\b(relative|absolute|sticky)\b/);
  });

  it('starts at the side its bubble is on', () => {
    expect(rule('.email-action-chat')).toMatch(/inset-inline-start: 40px/);
    expect(rule('.chat-row[data-from-me] .email-action-chat')).toMatch(/inset-inline: auto 0/);
    setActions(action('archive'));
    renderChat(email());
    expect(rowOf().matches('.chat-row:not([data-from-me])')).toBe(true);
    cleanup();
    renderChat(email({ from: { name: 'Me', address: 'self@example.test' } }));
    expect(rowOf().matches('.chat-row[data-from-me]')).toBe(true);
  });

  it('comes down to the edge of the chat where the top of the bubble is scrolled out, and no lower than the bubble', () => {
    let rowTop = 20;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function height() { return this.classList.contains('email-action-chat') ? 32 : 0; });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
      const top = this.classList.contains('overflow-y-auto') ? 0 : rowTop;
      return { top, bottom: top + 200, height: 200, width: 0, left: 0, right: 0 };
    });
    try {
      setActions(action('archive'));
      renderChat(email());
      fireEvent.mouseEnter(rowOf());
      const drop = () => rowOf().style.getPropertyValue('--chat-actions-drop');
      const scroll = (top) => { rowTop = top; fireEvent.scroll(rowOf().closest('.overflow-y-auto')); };
      expect(drop()).toBe('12px');
      scroll(100);
      expect(drop()).toBe('0px');
      scroll(-50);
      expect(drop()).toBe('82px');
      scroll(-190);
      expect(drop()).toBe('200px');
    } finally { vi.restoreAllMocks(); }
  });

  it('goes with the pointer after a click, and stays for the keyboard', () => {
    setActions(action('archive'));
    renderChat(email());
    const bubble = screen.getByRole('group');
    const visible = vi.spyOn(bubble, 'matches').mockReturnValue(false);
    fireEvent.mouseEnter(rowOf());
    fireEvent.focus(bubble);
    fireEvent.mouseLeave(rowOf());
    expect(bar()).toBeNull();
    fireEvent.blur(bubble);
    visible.mockImplementation(selector => selector === ':focus-visible');
    fireEvent.focus(bubble);
    expect(bar()).not.toBeNull();
  });
});

// Download modes (H5): a message with no body here yet shows the search
// index's snippet (the loader's `snippet` on a still-loading entry), marked.
describe('chat bubble on the index snippet', () => {
  it('shows the snippet with the marker while the body downloads', async () => {
    const { emailKey } = await import('../../stores/slices/unifiedHelpers');
    const target = email({ uid: 74, text: undefined });
    mocks.bodies.set(emailKey(target), { status: 'loading', email: null, snippet: 'Does Tuesday at noon' });
    renderChat(target);
    expect(screen.getByText('Does Tuesday at noon')).toBeTruthy();
    expect(screen.getByTestId('chat-body-loading')).toBeTruthy();
  });
});
