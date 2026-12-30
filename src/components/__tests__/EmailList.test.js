// @vitest-environment jsdom

// Stub ResizeObserver for jsdom
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

// Track useVirtualizer calls
let lastVirtualizerConfig = null;
// EmailList mounts two virtualizers (chronological and sender-grouped); the
// "last" one is whichever React rendered second, so keep them all.
let virtualizerConfigs = [];

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: vi.fn((config) => {
    lastVirtualizerConfig = config;
    virtualizerConfigs.push(config);
    return {
      getVirtualItems: () =>
        // Simulate windowing: return at most 15 items even if count is 500
        Array.from({ length: Math.min(15, config.count) }, (_, i) => ({
          // The key the real virtualizer hands out: identity-based, so a row
          // that shifts down keeps its component.
          key: config.getItemKey ? config.getItemKey(i) : i,
          index: i,
          start: i * (config.estimateSize?.() ?? 56),
          size: config.estimateSize?.() ?? 56,
        })),
      getTotalSize: () => config.count * (config.estimateSize?.() ?? 56),
      scrollToIndex: vi.fn(),
      measure: vi.fn(),
    };
  }),
}));

// Mock framer-motion
vi.mock('framer-motion', () => ({
  useIsPresent: () => true,
  motion: { div: React.forwardRef((props, ref) => React.createElement('div', { ...props, ref })) },
  AnimatePresence: ({ children }) => children,
}));

// Mock lucide-react icons
vi.mock('lucide-react', () => {
  const icon = (name) => (props) => React.createElement('span', { 'data-icon': name, ...props });
  // Every icon resolves. A hand-listed set breaks the moment a shared
  // primitive (ui/Button pulls in Loader, ui/Dialog pulls in X) imports one
  // more glyph — vitest then fails the whole file with "No export defined".
  return new Proxy({}, {
    get: (_t, name) => (typeof name === 'symbol' || name === 'then' ? undefined : icon(String(name))),
    has: () => true,
  });
});

// A view's timeline saves into a folder under the one the picker answers.
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: async () => '/Users/me/Downloads',
  join: async (...parts) => parts.join('/'),
}));

// Mock child components
vi.mock('../SearchBar', () => ({ SearchBar: () => null }));
// Holds the props the list hands the bulk modal, so a spec can confirm a run.
const bulkModal = vi.hoisted(() => ({ props: null }));
vi.mock('../BulkOperationsModal', () => ({ BulkOperationsModal: (props) => { bulkModal.props = props; return null; } }));
const bulkProgress = vi.hoisted(() => ({ props: null }));
vi.mock('../BulkOperationProgress', () => ({ BulkOperationProgress: (props) => { bulkProgress.props = props; return null; } }));
vi.mock('../BulkSelectionBubble', () => ({ BulkSelectionBubble: () => null }));
vi.mock('../LinkAlertIcon', () => ({ LinkAlertIcon: () => null }));
vi.mock('../SenderAlertIcon', () => ({ SenderAlertIcon: () => null, getSenderAlertLevel: () => null }));
const bulkManager = vi.hoisted(() => ({ cancel: vi.fn(), start: vi.fn(), subscribe: vi.fn(() => () => {}), operation: null }));
vi.mock('../../services/BulkOperationManager', () => ({
  bulkOperationManager: bulkManager,
}));
// The delete workflows have their own suites; here only what the list hands
// them, through the same manager stub.
const purgeReporting = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('../../services/workflows/messageMutations', async (original) => ({
  ...(await original()),
  bulkDeleteFromServer: (scope) => bulkManager.start({ type: 'delete', scope }),
  purgeEverywhereReporting: (...a) => purgeReporting(...a),
}));
vi.mock('../../services/bodyScan', () => ({
  getLinkAlertLevel: () => null,
  getCachedAlerts: () => [],
  getAlertsForEmails: () => [],
}));
// The real tracker backfill, watched: the list arms it 400 ms after the
// visible window settles. A plain list of its runs, not a vi.fn: a spy settles
// every promise it returns, which marks a rejection handled and hides it from
// the run's unhandled-error check.
const backfillRuns = vi.hoisted(() => []);
vi.mock('../../services/rowVerdicts', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    backfillTrackerVerdicts: (...args) => {
      const run = actual.backfillTrackerVerdicts(...args);
      backfillRuns.push(run);
      return run;
    },
  };
});
// The backfill reads bodies from the vault, and jsdom has no vault.
vi.mock('../../services/db', async (importOriginal) => ({
  ...(await importOriginal()),
  getLocalEmailLight: vi.fn(async () => undefined),
}));
vi.mock('../../utils/dateFormat', () => ({
  formatEmailDate: (d) => String(d),
  formatDateOnly: (d) => String(d),
  formatRowDateTime: (d) => `${d} with time`,
  formatMonthYear: (y, m) => `${y}-${m}`,
  // A real Intl formatter, not a stub: DateScrubber also calls
  // `.formatToParts()`, which a hand-rolled `{ format }` object lacks.
  monthYearFormatter: () => new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }),
}));

// Build mock emails
function makeEmails(count) {
  return Array.from({ length: count }, (_, i) => ({
    uid: i + 1,
    subject: `Email ${i + 1}`,
    from: [{ address: `sender${i}@test.com`, name: `Sender ${i}` }],
    to: [{ address: 'me@test.com' }],
    date: new Date(2024, 0, 1, 0, 0, i).toISOString(),
    flags: ['\\Seen'],
    source: 'server',
    snippet: 'test snippet',
    has_attachments: false,
    isArchived: false,
  }));
}

// Mock stores
const mockEmails = makeEmails(500);

vi.mock('../../stores/mailStore', () => {
  const state = {
    loading: false,
    loadingMore: false,
    activeMailbox: 'INBOX',
    activeAccountId: 'acc1',
    viewMode: 'all',
    totalEmails: 500,
    selectedEmailId: null,
    selectedEmailIds: new Set(),
    sortedEmails: mockEmails,
    sentEmails: [],
    hasMoreEmails: false,
    _flagSeq: 0,
    archivedEmailIds: new Set(),
    // ConnectedStateIcon reads these for every rendered row — null/false are
    // the real store defaults (messageListSlice), not just test filler.
    backedUpKeys: null,
    serverUids: { uids: new Set(), complete: false },
    accounts: [{ id: 'acc1', email: 'me@test.com' }],
    bulkModalOpen: false,
    openBulkModal: vi.fn(),
    minimizeBulkModal: vi.fn(),
    bulkSession: null,
    endBulkSession: vi.fn(),
    loadEmails: vi.fn(),
    loadMoreEmails: vi.fn(),
    selectEmail: vi.fn(),
    selectThread: vi.fn(),
    syncSelectedThread: vi.fn(),
    toggleEmailSelection: vi.fn(),
    selectAllEmails: vi.fn(),
    clearSelection: vi.fn(),
    getChatEmails: vi.fn(() => []),
    getSentMailboxPath: vi.fn(() => 'Sent'),
    refreshBackedUpUids: vi.fn(),
    unreadOnly: false,
    unreadKeep: new Set(),
    toggleUnreadOnly: vi.fn(),
    setEmailsSelected: vi.fn(),
    saveEmailLocally: vi.fn(),
    removeLocalEmail: vi.fn(),
    deleteEmailFromServer: vi.fn(),
    unifiedInbox: false,
  };
  const hook = vi.fn((selector) => selector(state));
  hook.getState = () => state;
  hook.setState = (update) => Object.assign(state, typeof update === 'function' ? update(state) : update);
  hook.subscribe = () => () => {};
  return { useMailStore: hook };
});

vi.mock('../../stores/searchStore', () => {
  const state = {
    searchActive: false,
    searchResults: [],
    clearSearch: vi.fn(),
  };
  const hook = vi.fn((selector) => selector(state));
  hook.getState = () => state;
  return { useSearchStore: hook };
});

vi.mock('../../stores/settingsStore', async () => {
  const { create } = await import('zustand');
  // Hoisted, not rebuilt per call: a real Zustand store hands out the SAME
  // `accountColors` object until something writes to it. Minting a fresh one on
  // every read made every row's `accountColors` prop a new reference, which
  // silently defeated React.memo on the rows — and a row that always re-renders
  // cannot fail the memo-staleness test below.
  const state = {
    emailListStyle: 'default',
    emailListGrouping: 'chronological',
    emailListView: 'list',
    explorerGrouping: 'date',
    explorerDateDepth: 'month',
    explorerPaths: {},
    setEmailListGrouping: vi.fn(),
    threadMode: 'grouped',
    setThreadMode: vi.fn(),
    threadSortOrder: 'oldest-first',
    emailRowHighlight: 'hover',
    layoutMode: 'three-column',
    accountColors: {},
    // Rows subscribe to this to decide whether the tracker glyph reads
    // "blocked" or "tracks you"; without a profile it is simply off.
    trackerBlockingEnabled: true,
    // The real store's default. The list's tracker backfill reads it 400 ms
    // after mount, so any spec slower than that reaches it.
    trackerAlerts: {},
    setTrackerAlert: vi.fn(),
    billingProfile: null,
    listTimelineVisible: false,
    setListTimelineVisible: vi.fn(value => store.setState({ listTimelineVisible: value })),
    // The real store's default: off, nothing a view holds is hidden.
    hideViewMail: false,
    setHideViewMail: vi.fn(value => store.setState({ hideViewMail: Boolean(value) })),
    // Never picked: the button opens the picker instead of hiding.
    hideViewMailViews: null,
    setHideViewMailViews: vi.fn(ids => store.setState({ hideViewMailViews: ids })),
    // Each folder's own pick, account -> mailbox -> view ids; absent follows the default.
    hideViewMailByMailbox: {},
    // Each account's own pick, account -> view ids; absent follows the default.
    hideViewMailByAccount: {},
    setHideViewMailForAccount: vi.fn((accountId, ids) => store.setState(s => {
      const next = { ...s.hideViewMailByAccount };
      if (ids === null) delete next[accountId]; else next[accountId] = ids;
      return { hideViewMailByAccount: next };
    })),
    setHideViewMailForMailbox: vi.fn((accountId, mailbox, ids) => store.setState(s => {
      const perAccount = { ...(s.hideViewMailByMailbox[accountId] || {}) };
      if (ids === null) delete perAccount[mailbox]; else perAccount[mailbox] = ids;
      return { hideViewMailByMailbox: { ...s.hideViewMailByMailbox, [accountId]: perAccount } };
    })),
    // A real store underneath, so a saved view's layout change re-renders the
    // list the way the app's store does.
    viewOverrides: {},
    setViewOverride: (id, stamp, patch) => store.setState(s => {
      const current = s.viewOverrides[id]?.stamp === stamp ? s.viewOverrides[id] : { stamp };
      return { viewOverrides: { ...s.viewOverrides, [id]: { ...current, ...patch } } };
    }),
    clearViewOverride: id => store.setState(s => {
      const { [id]: _dropped, ...rest } = s.viewOverrides;
      return { viewOverrides: rest };
    }),
    setExplorerGrouping: grouping => store.setState({ explorerGrouping: grouping }),
  };
  const store = create(() => state);
  const hook = vi.fn((selector) => store(selector));
  hook.getState = store.getState;
  hook.setState = store.setState;
  return {
    useSettingsStore: hook,
    getAccountColor: () => '#888',
    getAccountInitial: () => 'T',
    hashColor: () => '#888',
    hasPremiumAccess: () => false,
    isTrackerBlockingActive: () => false,
    normalizeListPreviewLines: (v) => ([0, 1, 2, 3].includes(v) ? v : 0),
  };
});

vi.mock('../../utils/emailParser', async (importOriginal) => ({
  ...(await importOriginal()),
  // Group by subject, the way the real threader does for replies. The 500
  // fixture emails all have unique subjects, so this is still one thread per
  // email for every test that does not deliberately build a conversation.
  buildThreads: (emails) => {
    const map = new Map();
    for (const e of emails || []) {
      const key = e.subject;
      const t = map.get(key);
      if (t) {
        t.emails.push(e);
        t.messageCount = t.emails.length;
        t.lastEmail = e;
        t.lastDate = new Date(e.date);
      } else {
        map.set(key, {
          threadId: String(e.uid),
          subject: e.subject,
          messageCount: 1,
          emails: [e],
          lastEmail: e,
          lastDate: new Date(e.date),
          unreadCount: 0,
        });
      }
    }
    return map;
  },
  groupBySender: vi.fn(() => []),
  getSenderName: (e) => e?.from?.[0]?.name || '',
  // The row fixtures here carry list-shaped `from`/`to`, so the party helpers
  // the rows read now have to be stubbed to the same shape.
  getRowParty: (e, { outgoing } = {}) => (outgoing ? e?.to?.[0] : e?.from?.[0]) || null,
  getRowParties: (e, { outgoing } = {}) => (outgoing ? (e?.to || []) : (e?.from?.[0] ? [e.from[0]] : [])),
  partyDisplayName: (party) => party?.name || party?.address || '',
  getRowPartyName: (e, { outgoing } = {}) => {
    const party = (outgoing ? e?.to?.[0] : e?.from?.[0]) || null;
    return party?.name || party?.address || '';
  },
}));

// Every render of a row paints its state icon, so the icon's renders are the
// rows' renders: a memo-bailed row never reaches it.
const stateIconRenders = vi.hoisted(() => []);
vi.mock('../email/MessageStateIcon', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    ConnectedStateIcon: (props) => {
      stateIconRenders.push(props.email?.uid);
      return real.ConnectedStateIcon(props);
    },
  };
});

// No `globals`, so RTL registers no cleanup of its own. A list left mounted
// keeps its timers, and whichever spec runs when one fires gets its rejection.
afterEach(cleanup);

describe('EmailList virtualization', () => {
  it('draws the folder tabs above the list in Tabs mode only', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const previous = { mailboxes: mail.mailboxes, folderStatus: mail.folderStatus, localFolders: mail.localFolders };
    try {
      Object.assign(mail, { mailboxes: [{ name: 'INBOX', path: 'INBOX' }, { name: 'Sent', path: 'Sent', specialUse: '\\Sent' }], folderStatus: {}, localFolders: {} });
      useSettingsStore.setState({ sidebarFolders: 'shared', sidebarAccounts: 'list' });
      const first = render(React.createElement(EmailList));
      expect(screen.queryByRole('navigation', { name: 'Folders' })).toBeNull();
      first.unmount();
      useSettingsStore.setState({ sidebarFolders: 'tabs' });
      render(React.createElement(EmailList));
      const nav = screen.getByRole('navigation', { name: 'Folders' });
      const header = screen.getByTestId('email-list-header');
      expect(header.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } finally {
      useSettingsStore.setState({ sidebarFolders: 'shared' });
      Object.assign(mail, previous);
    }
  });
  it('shows the open group name as the list title', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const previous = { activeMailbox: mail.activeMailbox, unifiedInbox: mail.unifiedInbox, unifiedGroup: mail.unifiedGroup };
    try {
      Object.assign(mail, { activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedGroup: 'Work' });
      render(React.createElement(EmailList));
      expect(screen.getByTestId('mailbox-title').textContent).toBe('Work');
    } finally {
      Object.assign(mail, previous);
    }
  });
  beforeEach(() => {
    lastVirtualizerConfig = null;
    virtualizerConfigs = [];
  });

  it('rebuilds the open thread for a server reply with the staged UID', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const previous = { sortedEmails: mail.sortedEmails, sentEmails: mail.sentEmails, getChatEmails: mail.getChatEmails };
    const parent = { ...makeEmails(1)[0], subject: 'Reply' };
    const staged = { ...makeEmails(1)[0], uid: 19, subject: 'Reply', _optimistic: true };
    const server = { ...staged, _optimistic: false, source: 'server' };
    try {
      mail.sortedEmails = [parent];
      mail.sentEmails = [staged];
      mail.getChatEmails = vi.fn(() => [parent, staged]);
      mail.syncSelectedThread.mockClear();
      const view = render(React.createElement(EmailList));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      expect([...mail.syncSelectedThread.mock.lastCall[0].values()][0].emails).toContain(staged);

      mail.sentEmails = [server];
      mail.getChatEmails = vi.fn(() => [parent, server]);
      view.rerender(React.createElement(EmailList, { stacked: true }));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      expect([...mail.syncSelectedThread.mock.lastCall[0].values()][0].emails).toContain(server);
    } finally {
      Object.assign(mail, previous);
    }
  });

  it('rebuilds sender groups for a server reply with the staged UID', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { groupBySender } = await import('../../utils/emailParser');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const previous = { sortedEmails: mail.sortedEmails, sentEmails: mail.sentEmails, getChatEmails: mail.getChatEmails };
    const grouping = useSettingsStore.getState().emailListGrouping;
    const parent = makeEmails(1)[0];
    const staged = { ...parent, uid: 19, _optimistic: true };
    const server = { ...staged, _optimistic: false, source: 'server' };
    let merged = [parent, staged];
    try {
      mail.sortedEmails = [parent];
      mail.sentEmails = [staged];
      mail.getChatEmails = () => merged;
      useSettingsStore.setState({ emailListGrouping: 'sender' });
      groupBySender.mockClear();
      const view = render(React.createElement(EmailList.type));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      const calls = groupBySender.mock.calls.length;
      expect(calls).toBeGreaterThan(0);

      mail.sentEmails = [server];
      merged = [parent, server];
      view.rerender(React.createElement(EmailList.type));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
      expect(groupBySender.mock.calls.length).toBeGreaterThan(calls);
      expect(groupBySender.mock.lastCall[0]).toContain(server);
    } finally {
      Object.assign(mail, previous);
      useSettingsStore.setState({ emailListGrouping: grouping });
    }
  });

  it('virtualizer renders only visible rows, not all 500 items (PERF-01)', async () => {
    const { EmailList } = await import('../EmailList.jsx');
    const { container } = render(React.createElement(EmailList));

    // With 500 emails, virtualizer should render at most ~15 items (windowed)
    // Count rendered email row elements (they are absolutely positioned divs inside the virtualizer)
    const virtualizedRows = container.querySelectorAll('[data-index]');
    expect(virtualizedRows.length).toBeLessThanOrEqual(20);
    expect(virtualizedRows.length).toBeGreaterThan(0);
    expect(virtualizedRows.length).toBeLessThan(500);
  });

  // The virtualizer places rows by arithmetic: compact density must reach its
  // estimate, or rows 40px tall sit in 56px slots with gaps between them.
  it('sizes the rows and their virtualizer slots by the list density', async () => {
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { EmailList } = await import('../EmailList.jsx');
    const settings = useSettingsStore.getState();
    const previous = { ...settings };
    const measured = () => {
      const chronological = virtualizerConfigs.filter(config => config.enabled).at(-1);
      const row = document.querySelector('[data-testid="email-row"]');
      return { slot: chronological.estimateSize(1), row: row.style.height, dense: row.classList.contains('row-dense') };
    };
    try {
      render(React.createElement(EmailList));
      expect(measured()).toEqual({ slot: 56, row: '56px', dense: false });
      cleanup();
      virtualizerConfigs = [];
      Object.assign(settings, { listDensity: 'compact' });
      render(React.createElement(EmailList));
      expect(measured()).toEqual({ slot: 40, row: '40px', dense: true });
    } finally {
      cleanup();
      Object.assign(settings, previous, { listDensity: undefined });
    }
  });

  it('virtualizer count equals threadedDisplay length (PERF-01)', async () => {
    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    // useVirtualizer should have been called with count matching the display array
    expect(lastVirtualizerConfig).not.toBeNull();
    expect(lastVirtualizerConfig.count).toBe(500);
  });

  // "When on, search does not display the line preview": a search result is
  // drawn by the list's own rows, so it honours Preview lines exactly as a
  // folder row does once the daemon hands it the preview text.
  it('shows a search result with the preview lines the list is set to', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const search = useSearchStore.getState();
    const settings = useSettingsStore.getState();
    const previousMail = { ...mail };
    const previousSearch = { ...search };
    const previousSettings = { ...settings };
    const hit = {
      ...makeEmails(1)[0], _accountId: 'acc1', _mailbox: 'INBOX', source: 'local',
      previewText: 'Hi Ann, the invoice for September is attached.',
    };
    try {
      Object.assign(mail, { activeMailbox: 'INBOX', unifiedInbox: false, sortedEmails: [], sentEmails: [] });
      Object.assign(search, { searchActive: true, searchResults: [hit] });
      Object.assign(settings, { threadMode: 'flat', listPreviewLines: 3 });
      const { container } = render(React.createElement(EmailList));
      const snippet = container.querySelector('[data-testid="email-row"] [data-testid="row-snippet"]');
      expect(snippet?.textContent).toBe(hit.previewText);
      expect(snippet.style.webkitLineClamp || snippet.style.WebkitLineClamp).toBe('3');
    } finally {
      cleanup();
      Object.assign(mail, previousMail);
      Object.assign(search, previousSearch);
      Object.assign(settings, previousSettings, { listPreviewLines: undefined });
    }
  });

  it('passes a clicked search result row into message selection', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const search = useSearchStore.getState();
    const settings = useSettingsStore.getState();
    const previousMail = { ...mail };
    const previousSearch = { ...search };
    const previousSettings = { ...settings };
    const hit = {
      ...makeEmails(1)[0], _accountId: 'acc1', _mailbox: 'Sent', source: 'local',
      messageId: '<search-hit@example.test>',
    };
    try {
      mail.selectEmail.mockClear();
      Object.assign(mail, { activeMailbox: 'UNIFIED', unifiedInbox: true, sortedEmails: [], sentEmails: [] });
      Object.assign(search, { searchActive: true, searchResults: [hit] });
      Object.assign(settings, { threadMode: 'flat' });
      const { container } = render(React.createElement(EmailList));

      fireEvent.click(container.querySelector('[data-testid="email-row"][data-uid="1"]'));

      expect(mail.selectEmail).toHaveBeenLastCalledWith(expect.anything(), 'local', 'Sent', null, hit);
    } finally {
      cleanup();
      Object.assign(mail, previousMail);
      Object.assign(search, previousSearch);
      Object.assign(settings, previousSettings);
    }
  });

  it('opens the menu of one row alone when two folders gave their mail the same uid', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const search = useSearchStore.getState();
    const previousMail = { ...mail };
    const previousSearch = { ...search };
    const hits = ['Kunden', 'Kunden/A'].map(_mailbox => ({ ...makeEmails(1)[0], _accountId: 'acc1', _mailbox, messageId: `<${_mailbox}@example.test>` }));
    try {
      Object.assign(mail, { sortedEmails: [], sentEmails: [] });
      Object.assign(search, { searchActive: true, searchResults: hits });
      const { container } = render(React.createElement(EmailList));
      const rows = container.querySelectorAll('[data-testid="email-row"]');
      expect(rows).toHaveLength(2);
      const live = () => [...rows].map(row => !!row.querySelector('div.absolute.right-2'));
      fireEvent.contextMenu(rows[0], { clientX: 5, clientY: 5 });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(live()).toEqual([true, false]);
    } finally {
      cleanup();
      Object.assign(mail, previousMail);
      Object.assign(search, previousSearch);
    }
  });

  it('passes a sender-group search row through Enter when results arrive after the listener', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { groupBySender } = await import('../../utils/emailParser');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const search = useSearchStore.getState();
    const settings = useSettingsStore.getState();
    const previousMail = { ...mail };
    const previousSearch = { ...search };
    const previousSettings = { ...settings };
    const previousGroupBySender = groupBySender.getMockImplementation();
    const hit = {
      ...makeEmails(1)[0], _accountId: 'acc1', _mailbox: 'Sent', source: 'local',
      messageId: '<late-keyboard-hit@example.test>',
    };
    try {
      mail.selectEmail.mockClear();
      Object.assign(mail, { activeMailbox: 'Sent', unifiedInbox: false, sortedEmails: [], sentEmails: [] });
      Object.assign(search, { searchActive: false, searchResults: [] });
      Object.assign(settings, { emailListGrouping: 'sender', threadMode: 'flat' });
      groupBySender.mockImplementation(emails => emails.length ? [{
        senderEmail: 'sender@test.com', senderName: 'Sender', totalEmails: emails.length,
        unreadCount: 0, lastDate: new Date(hit.date),
        topics: [{
          topicId: 'late-topic', originalSubject: hit.subject, participants: [], emails,
          unreadCount: 0, lastDate: new Date(hit.date),
        }],
      }] : []);

      const view = render(React.createElement(EmailList));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

      Object.assign(search, { searchActive: true, searchResults: [hit] });
      await act(async () => {
        view.rerender(React.createElement(EmailList, { stacked: true }));
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await screen.findByTestId('sender-group-row');

      const press = key => fireEvent.keyDown(window, { key });
      press('j');
      press('Enter');
      press('j');
      press('Enter');
      press('j');
      press('Enter');

      expect(mail.selectEmail).toHaveBeenLastCalledWith(expect.anything(), 'local', 'Sent', null, hit);
    } finally {
      cleanup();
      groupBySender.mockReset();
      if (previousGroupBySender) groupBySender.mockImplementation(previousGroupBySender);
      else groupBySender.mockReturnValue([]);
      Object.assign(mail, previousMail);
      Object.assign(search, previousSearch);
      Object.assign(settings, previousSettings);
    }
  });

  // A search hit carries its preview as `previewText`, not a vault `snippet`;
  // the sender-grouped list shows the same text a list row's preview does.
  it('shows the preview text on a sender-grouped message row', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { groupBySender } = await import('../../utils/emailParser');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const search = useSearchStore.getState();
    const settings = useSettingsStore.getState();
    const previousMail = { ...mail };
    const previousSearch = { ...search };
    const previousSettings = { ...settings };
    const previousGroupBySender = groupBySender.getMockImplementation();
    const hit = {
      ...makeEmails(1)[0], _accountId: 'acc1', _mailbox: 'INBOX', source: 'local', snippet: undefined,
      previewText: 'Hi Ann, the invoice for September is attached.',
    };
    try {
      Object.assign(mail, { activeMailbox: 'Sent', unifiedInbox: false, sortedEmails: [], sentEmails: [] });
      Object.assign(search, { searchActive: false, searchResults: [] });
      Object.assign(settings, { emailListGrouping: 'sender', threadMode: 'flat' });
      groupBySender.mockImplementation(emails => emails.length ? [{
        senderEmail: 'sender@test.com', senderName: 'Sender', totalEmails: emails.length,
        unreadCount: 0, lastDate: new Date(hit.date),
        topics: [{
          topicId: 'preview-topic', originalSubject: hit.subject, participants: [], emails,
          unreadCount: 0, lastDate: new Date(hit.date),
        }],
      }] : []);
      const view = render(React.createElement(EmailList));
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      Object.assign(search, { searchActive: true, searchResults: [hit] });
      await act(async () => {
        view.rerender(React.createElement(EmailList, { stacked: true }));
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      await screen.findByTestId('sender-group-row');
      const press = key => fireEvent.keyDown(window, { key });
      press('j');
      press('Enter');
      press('j');
      press('Enter');
      const row = await screen.findByTestId('sender-email-row');
      expect(row.textContent).toContain(hit.previewText);
    } finally {
      cleanup();
      groupBySender.mockReset();
      if (previousGroupBySender) groupBySender.mockImplementation(previousGroupBySender);
      else groupBySender.mockReturnValue([]);
      Object.assign(mail, previousMail);
      Object.assign(search, previousSearch);
      Object.assign(settings, previousSettings);
    }
  });

  it('EmailRow does not use object selectors from useMailStore (PERF-04)', async () => {
    // Verify at module level that EmailRow uses individual selectors
    // by reading the source — the useMailStore mock tracks calls
    const { useMailStore } = await import('../../stores/mailStore');

    // Get the source of EmailList to verify pattern
    // Instead, we verify the mock was called with individual selector functions
    // Each call to useMailStore(s => s.fieldName) returns a scalar
    const calls = useMailStore.mock?.calls || [];

    // Verify none of the selector functions return objects with multiple keys
    // (object selectors like s => ({ a: s.a, b: s.b }) are the anti-pattern)
    const objectSelectorCalls = calls.filter((call) => {
      const selector = call[0];
      if (typeof selector !== 'function') return false;
      const mockState = {
        saveEmailLocally: vi.fn(),
        removeLocalEmail: vi.fn(),
        deleteEmailFromServer: vi.fn(),
        unifiedInbox: false,
        loading: false,
        loadingMore: false,
        activeMailbox: 'INBOX',
        activeAccountId: 'acc1',
        viewMode: 'all',
        totalEmails: 500,
        selectedEmailId: null,
        selectedEmailIds: new Set(),
        sortedEmails: [],
        sentEmails: [],
        hasMoreEmails: false,
        _flagSeq: 0,
        archivedEmailIds: new Set(),
        backedUpKeys: null,
        serverUids: { uids: new Set(), complete: false },
        accounts: [{ id: 'acc1', email: 'me@test.com' }],
        loadEmails: vi.fn(),
        loadMoreEmails: vi.fn(),
        selectEmail: vi.fn(),
        selectThread: vi.fn(),
        toggleEmailSelection: vi.fn(),
        selectAllEmails: vi.fn(),
        clearSelection: vi.fn(),
        getChatEmails: vi.fn(() => []),
        getSentMailboxPath: vi.fn(() => 'Sent'),
      };
      try {
        const result = selector(mockState);
        // If the result is a plain object with multiple keys, it's an object selector
        return result !== null && typeof result === 'object' && !Array.isArray(result)
          && !(result instanceof Set) && !(result instanceof Map)
          && Object.keys(result).length > 1;
      } catch {
        return false;
      }
    });

    expect(objectSelectorCalls.length).toBe(0);
  });

  it('scrolling near the bottom re-arms loadMoreEmails when the auto chain is dead (741-stuck regression)', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const state = useMailStore.getState();
    state.loadMoreEmails.mockClear();
    useMailStore.setState({ hasMoreEmails: true, loadingMore: false });

    const { EmailList } = await import('../EmailList.jsx');
    const { container } = render(React.createElement(EmailList));
    const scroller = container.querySelector('.overflow-y-auto');
    expect(scroller).not.toBeNull();

    Object.defineProperty(scroller, 'scrollHeight', { value: 28000, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 800, configurable: true });

    // Far from the bottom — must NOT fire
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new Event('scroll'));
    expect(state.loadMoreEmails).not.toHaveBeenCalled();

    // Within 20 rows of the bottom — must fire even though no data changed
    scroller.scrollTop = 27100;
    scroller.dispatchEvent(new Event('scroll'));
    expect(state.loadMoreEmails).toHaveBeenCalled();

    useMailStore.setState({ hasMoreEmails: false });
  });

  // A bulk session is bound to the (account, mailbox, viewMode) it was
  // opened against (uiSlice's openBulkModal). If the user navigates to a
  // different mailbox while a session is minimized, the session (and its
  // selection) must not silently keep applying to the new mailbox —
  // activateAccount already clears selectedEmailIds on switch for exactly
  // this cross-mailbox-bleed reason, and a session outliving its folder
  // would fight that clear.
  it('ends a bulk session bound to a different mailbox than the one now active', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.getState().endBulkSession.mockClear();
    useMailStore.setState({
      bulkSession: { active: true, step: 1, range: { type: 'all' }, action: null, accountId: 'acc1', mailbox: 'INBOX', viewMode: 'all' },
      selectedEmailIds: new Set([1, 2, 3]),
      activeAccountId: 'acc1',
      activeMailbox: 'Sent', // session was bound to INBOX — mismatch
      viewMode: 'all',
    });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    expect(useMailStore.getState().endBulkSession).toHaveBeenCalled();

    useMailStore.setState({ bulkSession: null, selectedEmailIds: new Set(), activeMailbox: 'INBOX' });
  });

  // viewMode is bound the same way: "All" resolves against a different pool
  // in local-only view than in server view for the very same mailbox, so
  // toggling it (the Sidebar's view-mode control) invalidates a session just
  // as surely as switching folders does — independent of any navigation.
  it('ends a bulk session bound to a different viewMode than the one now active', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.getState().endBulkSession.mockClear();
    useMailStore.setState({
      bulkSession: { active: true, step: 1, range: { type: 'all' }, action: null, accountId: 'acc1', mailbox: 'INBOX', viewMode: 'all' },
      selectedEmailIds: new Set([1, 2, 3]),
      activeAccountId: 'acc1',
      activeMailbox: 'INBOX', // same account and mailbox —
      viewMode: 'local', // — only viewMode changed
    });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    expect(useMailStore.getState().endBulkSession).toHaveBeenCalled();

    useMailStore.setState({ bulkSession: null, selectedEmailIds: new Set(), viewMode: 'all' });
  });

  it('does not end a bulk session whose (account, mailbox, viewMode) still match', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.getState().endBulkSession.mockClear();
    useMailStore.setState({
      bulkSession: { active: true, step: 1, range: { type: 'all' }, action: null, accountId: 'acc1', mailbox: 'INBOX', viewMode: 'all' },
      selectedEmailIds: new Set([1, 2, 3]),
      activeAccountId: 'acc1',
      activeMailbox: 'INBOX', // matches
      viewMode: 'all', // matches — no mismatch
    });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    expect(useMailStore.getState().endBulkSession).not.toHaveBeenCalled();

    useMailStore.setState({ bulkSession: null, selectedEmailIds: new Set() });
  });

  it('ends a minimized bulk session when only the unified group changes', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    mail.endBulkSession.mockClear();
    useMailStore.setState({
      activeAccountId: 'acc1', activeMailbox: 'UNIFIED', viewMode: 'all',
      unifiedInbox: true, unifiedGroup: 'Personal', bulkModalOpen: false,
      bulkSession: { active: true, accountId: 'acc1', mailbox: 'UNIFIED', viewMode: 'all', unifiedGroup: 'Work' },
      selectedEmailIds: new Set(['acc1:INBOX:1']),
    });

    render(React.createElement(EmailList));

    expect(mail.endBulkSession).toHaveBeenCalled();
    useMailStore.setState({ activeMailbox: 'INBOX', unifiedInbox: false, unifiedGroup: null, bulkSession: null, selectedEmailIds: new Set() });
  });

  it('rescans backup state when Work changes to All Inboxes with unchanged archived IDs', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const archivedEmailIds = new Set(['acc1:INBOX:1']);
    mail.refreshBackedUpUids.mockClear();
    useMailStore.setState({ activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedGroup: 'Work', archivedEmailIds });
    const { rerender } = render(React.createElement(EmailList));
    const initialCalls = mail.refreshBackedUpUids.mock.calls.length;

    useMailStore.setState({ unifiedGroup: null });
    rerender(React.createElement(EmailList, { stacked: true }));

    expect(mail.refreshBackedUpUids).toHaveBeenCalledTimes(initialCalls + 1);
    useMailStore.setState({ activeMailbox: 'INBOX', unifiedInbox: false, archivedEmailIds: new Set() });
  });
});

// The open folder's archived uids name only its own messages. A ticked
// message of another account or folder is keyed account:mailbox:uid, and its
// row says whether the vault holds it, as the selection bar reads it.
describe('bulk Unarchive', () => {
  it('unarchives a ticked message outside the open folder by its row, and a bare key no row resolves by the open folder', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const removeLocalEmails = vi.fn(async () => {});
    const hit = { ...mockEmails[0], uid: 900, _accountId: 'acc2', _mailbox: 'INBOX', isArchived: true };
    useMailStore.setState({ removeLocalEmails, updateSortedEmails: vi.fn(), archivedEmailIds: new Set(['acc1:INBOX:777']) });
    useSearchStore.getState().searchResults = [hit];

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));
    await act(() => bulkModal.props.onConfirm({ action: 'unarchive', uids: [2, 777, 'acc2:INBOX:900'] }));

    expect(removeLocalEmails).toHaveBeenCalledWith([777, 'acc2:INBOX:900']);

    useSearchStore.getState().searchResults = [];
    useMailStore.setState({ archivedEmailIds: new Set() });
  });
});

// A bulk selection can name messages in many folders and accounts. The list
// hands the manager every account and says whether the view spans folders, so
// each key runs where it lives and a bare uid is never aimed at the wrong
// folder; what the manager refused is said, not dropped in silence.
describe('bulk run across folders', () => {
  it('hands native ownership the original Scope and reports its skipped count', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const prev = useMailStore.getState();
    const accounts = [{ id: 'acc1', email: 'one@test.com' }, { id: 'acc2', email: 'two@test.com' }];
    bulkManager.start.mockImplementation(async () => { bulkManager.operation = { status: 'complete', skipped: 2 }; });
    useMailStore.setState({ accounts, activeAccountId: 'acc1', activeMailbox: 'UNIFIED', loadEmails: vi.fn(async () => {}), error: null });
    try {
      const { EmailList } = await import('../EmailList.jsx');
      render(React.createElement(EmailList));
      await act(() => bulkModal.props.onConfirm({ action: 'archive', uids: [3, 'acc2:INBOX:9'] }));

      expect(bulkManager.start).toHaveBeenCalledWith(expect.objectContaining({
        type: 'archive', scope: expect.objectContaining({ accountId: 'acc1', mailbox: 'UNIFIED', spans: true, keys: [3, 'acc2:INBOX:9'] }),
      }));
      expect(useMailStore.getState().error).toBe('2 emails were skipped because their folder could not be determined.');
    } finally {
      bulkManager.start.mockReset();
      bulkManager.operation = null;
      useMailStore.setState({ accounts: prev.accounts, activeAccountId: prev.activeAccountId, activeMailbox: prev.activeMailbox, loadEmails: prev.loadEmails, error: null });
    }
  });

  it('reports the native vault-only count without making UI eligibility authority', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const prev = useMailStore.getState();
    const accounts = [{ id: 'acc1', email: 'one@test.com' }];
    const localFolders = { acc1: [{ name: 'Imported', dir: 'Imported' }] };
    bulkManager.start.mockImplementation(async () => { bulkManager.operation = { status: 'complete', skipped: 0, skippedLocal: 1 }; });
    useMailStore.setState({ accounts, localFolders, activeAccountId: 'acc1', activeMailbox: 'INBOX', emails: [], sentEmails: [], loadEmails: vi.fn(async () => {}), error: null });
    try {
      const { EmailList } = await import('../EmailList.jsx');
      render(React.createElement(EmailList));
      await act(() => bulkModal.props.onConfirm({ action: 'delete', uids: [3, 'acc1:Imported:9'] }));

      expect(bulkManager.start).toHaveBeenCalledWith(expect.objectContaining({ type: 'delete', scope: expect.objectContaining({ keys: [3, 'acc1:Imported:9'] }) }));
      expect(useMailStore.getState().error).toBe('1 email was skipped because it is in a folder kept only on this computer, which no server holds.');
    } finally {
      bulkManager.start.mockReset();
      bulkManager.operation = null;
      useMailStore.setState({ accounts: prev.accounts, localFolders: prev.localFolders, activeAccountId: prev.activeAccountId, activeMailbox: prev.activeMailbox, emails: prev.emails, sentEmails: prev.sentEmails, loadEmails: prev.loadEmails, error: null });
    }
  });
});

// The corner panel is the bulk selection's report. A delete from the list or
// the reader (no bulk selection) answers with its toast alone, even though the
// manager runs it too.
describe('the bulk operation panel', () => {
  it('follows only runs the manager marks as bulk, not every delete', async () => {
    bulkManager.subscribe.mockClear();
    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));
    const listener = bulkManager.subscribe.mock.calls.at(-1)[0];
    const op = { id: 'x', type: 'delete_everywhere', status: 'complete', total: 2, completed: 2 };
    act(() => listener(op, { settled: true, panel: false }));
    expect(bulkProgress.props.operation).toBeNull();
    act(() => listener(op, { settled: true, panel: true }));
    expect(bulkProgress.props.operation).toMatchObject({ id: 'x' });
  });

  // The bulk tool's deletes report by toast alone: their progress never
  // reaches the panel, and the handler does not wait on the run.
  it.each(['delete', 'delete_everywhere'])('never shows a bulk-tool %s', async (action) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const prev = useMailStore.getState();
    const accounts = [{ id: 'acc1', email: 'one@test.com' }];
    bulkManager.start.mockImplementation(async ({ onProgress }) => {
      onProgress?.({ id: 'run', type: action, status: 'deleting', total: 1, completed: 0 });
      bulkManager.operation = { status: 'complete' };
    });
    useMailStore.setState({ accounts, activeAccountId: 'acc1', activeMailbox: 'INBOX', emails: [], sentEmails: [], loadEmails: vi.fn(async () => {}), error: null });
    try {
      const { EmailList } = await import('../EmailList.jsx');
      render(React.createElement(EmailList));
      await act(() => bulkModal.props.onConfirm({ action, uids: [3] }));
      await act(async () => {});
      expect(action === 'delete' ? bulkManager.start : purgeReporting).toHaveBeenCalled();
      expect(bulkProgress.props.operation).toBeNull();
    } finally {
      bulkManager.start.mockReset();
      bulkManager.operation = null;
      useMailStore.setState({ accounts: prev.accounts, activeAccountId: prev.activeAccountId, activeMailbox: prev.activeMailbox, emails: prev.emails, sentEmails: prev.sentEmails, loadEmails: prev.loadEmails, error: null });
    }
  });
});

// The list reads tracker verdicts 400 ms after its visible window settles. A
// list a spec left mounted fired that read in whichever spec ran 400 ms later,
// and a fixture missing what the read needs failed the whole run as an
// unhandled rejection while every test passed. Fake timers make "400 ms later"
// exact; the two-spec pair is the point, so the first must not restore them.
describe('the tracker backfill timer', () => {
  it('is armed by a list that stays mounted when its spec ends', async () => {
    const { EmailList } = await import('../EmailList.jsx');
    backfillRuns.length = 0;
    vi.useFakeTimers();
    render(React.createElement(EmailList));
    expect(backfillRuns).toHaveLength(0);
  });

  it('never runs in the next spec', () => {
    try {
      act(() => { vi.advanceTimersByTime(400); });
      expect(backfillRuns).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the rows of a list still on screen when it settles', async () => {
    const { EmailList } = await import('../EmailList.jsx');
    backfillRuns.length = 0;
    vi.useFakeTimers();
    try {
      render(React.createElement(EmailList));
      act(() => { vi.advanceTimersByTime(400); });
      expect(backfillRuns.length).toBeGreaterThan(0);
      await Promise.all(backfillRuns);
    } finally {
      vi.useRealTimers();
    }
  });
});

// purgeEverywhere's four outcome counts (deleted/failed/queuedBackup/needsResync)
// are not mutually exclusive, and needsResync had no consumer before this —
// a run that held uids back for a UIDVALIDITY mismatch must not read as silent
// success. These test the pure formatter directly rather than driving it
// through handleBulkConfirm, since the interesting behavior is the message
// composition, not the store plumbing around it (already covered above).
// A delete or unarchive confirmation hands focus back to the trigger that
// opened it. That trigger sits in the row's hover bar, which a row only mounts
// while it is live: by the time the dialog closes, it may be gone.
describe('confirmationReturnTarget', () => {
  it('returns the trigger while it is still in the page, else the row\'s first control', async () => {
    const { confirmationReturnTarget } = await import('../EmailList.jsx');
    document.body.innerHTML = '<div class="group"><input type="checkbox" id="box"><div><button id="trigger"></button></div></div>';
    const trigger = document.getElementById('trigger');
    const row = trigger.closest('.group');
    expect(confirmationReturnTarget({ trigger, row })).toBe(trigger);
    trigger.remove();
    expect(confirmationReturnTarget({ trigger, row })).toBe(document.getElementById('box'));
    row.remove();
    expect(confirmationReturnTarget({ trigger, row })).toBeNull();
    expect(confirmationReturnTarget(null)).toBeNull();
  });
});

describe('formatPurgeEverywhereOutcome', () => {
  it('returns null for a clean run (nothing to warn about)', async () => {
    const { formatPurgeEverywhereOutcome } = await import('../EmailList.jsx');
    expect(formatPurgeEverywhereOutcome({ deleted: 5, failed: 0, queuedBackup: 0, needsResync: 0 })).toBeNull();
  });

  it('returns null when there is no result (non-delete_everywhere actions)', async () => {
    const { formatPurgeEverywhereOutcome } = await import('../EmailList.jsx');
    expect(formatPurgeEverywhereOutcome(undefined)).toBeNull();
    expect(formatPurgeEverywhereOutcome(null)).toBeNull();
  });

  it('names the queuedBackup count when the backup drive was unreachable', async () => {
    const { formatPurgeEverywhereOutcome } = await import('../EmailList.jsx');
    const msg = formatPurgeEverywhereOutcome({ deleted: 3, failed: 0, queuedBackup: 2, needsResync: 0 });
    expect(msg).toContain('3 removed');
    expect(msg).toContain('2 backup copies will be removed when the backup drive reconnects');
    expect(msg).not.toMatch(/could not be deleted|resync/);
  });

  it('names the failed count and states the local copies were left alone', async () => {
    const { formatPurgeEverywhereOutcome } = await import('../EmailList.jsx');
    const msg = formatPurgeEverywhereOutcome({ deleted: 4, failed: 1, queuedBackup: 0, needsResync: 0 });
    expect(msg).toContain('4 removed');
    expect(msg).toContain('1 could not be deleted from the server and was left untouched locally');
  });

  it('names the needsResync count and tells the user to resync rather than retry', async () => {
    const { formatPurgeEverywhereOutcome } = await import('../EmailList.jsx');
    const msg = formatPurgeEverywhereOutcome({ deleted: 0, failed: 0, queuedBackup: 0, needsResync: 3 });
    expect(msg).toContain('0 removed');
    expect(msg).toContain('3 were skipped because this mailbox needs to resync');
    expect(msg).toContain('resync it, then try again');
  });

  it('composes every non-zero outcome in one message when several happen at once', async () => {
    const { formatPurgeEverywhereOutcome } = await import('../EmailList.jsx');
    const msg = formatPurgeEverywhereOutcome({ deleted: 2, failed: 1, queuedBackup: 3, needsResync: 4 });
    expect(msg).toContain('2 removed');
    expect(msg).toContain('1 could not be deleted from the server');
    expect(msg).toContain('3 backup copies will be removed');
    expect(msg).toContain('4 were skipped because this mailbox needs to resync');
  });

  it('says a message deleted on the server but kept locally was not a server failure', async () => {
    const { formatPurgeEverywhereOutcome } = await import('../EmailList.jsx');
    const one = formatPurgeEverywhereOutcome({ deleted: 0, failed: 0, keptLocal: 1, queuedBackup: 0, needsResync: 0 });
    expect(one).toContain('0 removed');
    expect(one).toContain('1 was deleted from the server but kept locally');
    expect(one).not.toMatch(/could not be deleted/);
    const many = formatPurgeEverywhereOutcome({ deleted: 1, failed: 0, keptLocal: 2, queuedBackup: 0, needsResync: 0 });
    expect(many).toContain('2 were deleted from the server but kept locally');
  });

  // A different message now holds the uid: nothing failed on the server, and a
  // resync is no answer; the list shows what the server holds now.
  it('says a message that changed on the server was not deleted, not that the server failed', async () => {
    const { formatPurgeEverywhereOutcome } = await import('../EmailList.jsx');
    const one = formatPurgeEverywhereOutcome({ deleted: 0, failed: 0, changed: 1, queuedBackup: 0, needsResync: 0 });
    expect(one).toContain('0 removed');
    expect(one).toContain('1 had changed on the server, so nothing was deleted. The list will refresh.');
    expect(one).not.toMatch(/could not be deleted|resync/);
    const mixed = formatPurgeEverywhereOutcome({ deleted: 1, failed: 1, changed: 2, queuedBackup: 0, needsResync: 0 });
    expect(mixed).toContain('1 could not be deleted from the server');
    expect(mixed).toContain('2 had changed on the server, so nothing was deleted');
  });

  it('uses singular wording for a count of exactly one', async () => {
    const { formatPurgeEverywhereOutcome } = await import('../EmailList.jsx');
    const msg = formatPurgeEverywhereOutcome({ deleted: 0, failed: 1, queuedBackup: 1, needsResync: 1 });
    expect(msg).toContain('1 could not be deleted from the server and was left untouched locally');
    expect(msg).toContain('1 backup copy will be removed');
    expect(msg).toContain('1 was skipped because this mailbox needs to resync');
  });
});

describe('formatArchiveBackupDeleteOutcome', () => {
  const run = async (result) => (await import('../EmailList.jsx')).formatArchiveBackupDeleteOutcome(result);

  it('says nothing about a clean run, and nothing when there is no result', async () => {
    expect(await run({ removed: 5, keptNotArchived: 0, keptBackupUnreachable: 0, keptCopyMismatch: 0 })).toBeNull();
    expect(await run(undefined)).toBeNull();
    expect(await run(null)).toBeNull();
  });

  it('names how many stayed on the server when the backup drive could not be reached', async () => {
    const msg = await run({ removed: 0, keptNotArchived: 0, keptBackupUnreachable: 3, keptCopyMismatch: 0 });
    expect(msg).toContain('0 removed from the server.');
    expect(msg).toContain('3 emails were kept on the server because your backup drive could not be reached.');
    expect(msg).not.toMatch(/did not match|vault/);
  });

  it('names a copy that did not match, in the singular for one', async () => {
    const msg = await run({ removed: 2, keptNotArchived: 0, keptBackupUnreachable: 0, keptCopyMismatch: 1 });
    expect(msg).toContain('2 removed from the server.');
    expect(msg).toContain('1 email was kept on the server because its copy on your backup drive did not match.');
  });

  it('names emails the vault could not confirm', async () => {
    const msg = await run({ removed: 1, keptNotArchived: 4, keptBackupUnreachable: 0, keptCopyMismatch: 0 });
    expect(msg).toContain('4 emails were kept on the server because they could not be verified in your vault.');
  });

  it('names emails the server refused to delete, so "removed" is only what really went', async () => {
    const msg = await run({ removed: 2, keptNotArchived: 0, keptBackupUnreachable: 0, keptCopyMismatch: 0, keptDeleteFailed: 3 });
    expect(msg).toContain('2 removed from the server.');
    expect(msg).toContain('3 emails could not be removed from the server and were left there.');
  });

  it('gives every reason its own clause when several apply', async () => {
    const msg = await run({ removed: 10, keptNotArchived: 1, keptBackupUnreachable: 2, keptCopyMismatch: 3 });
    expect(msg).toContain('10 removed from the server.');
    expect(msg).toContain('2 emails were kept on the server because your backup drive could not be reached.');
    expect(msg).toContain('3 emails were kept on the server because their copy on your backup drive did not match.');
    expect(msg).toContain('1 email was kept on the server because it could not be verified in your vault.');
  });
});

// ── Unread-only filter ────────────────────────────────────────────────────
// The filter is a view concern: the store keeps handing out the full window
// (bulk operations, the viewer's own lookups and the unread badges all read
// it), and the list narrows what it draws. These drive the real component so
// a filter that is never wired to the virtualizer cannot pass.
describe('unread-only filter', () => {
  const mixed = (count) =>
    Array.from({ length: count }, (_, i) => ({
      uid: i + 1,
      subject: `Email ${i + 1}`,
      from: [{ address: `sender${i}@test.com`, name: `Sender ${i}` }],
      to: [{ address: 'me@test.com' }],
      date: new Date(2024, 0, 1, 0, 0, i).toISOString(),
      // Odd uids unread, even read — the same split the mock IMAP server uses.
      flags: (i + 1) % 2 === 0 ? ['\\Seen'] : [],
      source: 'server',
      snippet: 'test snippet',
      has_attachments: false,
      isArchived: false,
    }));

  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({
      unreadOnly: false,
      sortedEmails: mockEmails,
      totalEmails: 500,
      selectedEmailId: null,
      activeMailbox: 'INBOX',
      getChatEmails: vi.fn(() => []),
    });
  });

  it('draws every row when the filter is off', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({ sortedEmails: mixed(10), totalEmails: 10, unreadOnly: false });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    expect(lastVirtualizerConfig.count).toBe(10);
  });

  it('draws only unread rows when the filter is on', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({ sortedEmails: mixed(10), totalEmails: 10, unreadOnly: true });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    expect(lastVirtualizerConfig.count).toBe(5);
  });

  // Opening an unread message marks it read a beat later. Dropping its row at
  // that moment yanks the message out from under the reader, so the open one
  // stays until the selection moves on.
  it('keeps the open message on screen after it turns read', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    // uid 2 is read — it only survives because it is the selected message.
    useMailStore.setState({ sortedEmails: mixed(10), totalEmails: 10, unreadOnly: true, selectedEmailId: 'acc1:INBOX:2' });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    expect(lastVirtualizerConfig.count).toBe(6);
  });

  it('keeps the open read row in a spanning unread list', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const rows = [
      { ...mixed(1)[0], _accountId: 'acc1', _mailbox: 'INBOX' },
      { ...mixed(2)[1], _accountId: 'acc2', _mailbox: 'Archive' },
    ];
    useMailStore.setState({
      activeMailbox: 'UNIFIED', sortedEmails: rows, totalEmails: 2,
      unreadOnly: true, selectedEmailId: 'acc2:Archive:2',
      // All Inboxes threads the INBOX+Sent merge, as an account's INBOX does:
      // the list's pool is getChatEmails, here the rows themselves.
      getChatEmails: () => useMailStore.getState().sortedEmails,
    });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    expect(lastVirtualizerConfig.count).toBe(2);
  });

  // Reading a message marks it read. Once the selection moves on, only the
  // keep set holds its row — and it has to hold it until the filter is
  // toggled, not until the next repaint.
  it('keeps a message read earlier in this filter session, after the selection moves on', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({
      sortedEmails: mixed(10), totalEmails: 10, unreadOnly: true,
      selectedEmailId: 'acc1:INBOX:3', unreadKeep: new Set(['acc1:INBOX:2']),
    });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    // 5 unread + uid 2 (read, kept) — uid 3 is unread and already counted.
    expect(lastVirtualizerConfig.count).toBe(6);
    useMailStore.setState({ unreadKeep: new Set() });
  });

  it('counts the unread rows in the header, not the whole window', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({ sortedEmails: mixed(10), totalEmails: 10, unreadOnly: true });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    expect(screen.getByTestId('email-list-count').textContent).toBe('5 unread');
  });

  it('toggles the filter from the list header', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.getState().toggleUnreadOnly.mockClear();
    useMailStore.setState({ sortedEmails: mixed(10), totalEmails: 10, unreadOnly: false });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    fireEvent.click(screen.getByTestId('unread-filter-toggle'));
    expect(useMailStore.getState().toggleUnreadOnly).toHaveBeenCalled();
  });

  // A filter that hides everything must say so, and offer the way back —
  // otherwise a filtered list is indistinguishable from lost mail.
  it('offers a way out when the filter empties the list', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.getState().toggleUnreadOnly.mockClear();
    useMailStore.setState({
      sortedEmails: mockEmails.slice(0, 4), // every fixture email carries \\Seen
      totalEmails: 4,
      unreadOnly: true,
    });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    expect(screen.getByText(/No unread mail/i)).toBeTruthy();
    fireEvent.click(screen.getByText(/Clear filter/i));
    expect(useMailStore.getState().toggleUnreadOnly).toHaveBeenCalled();
  });
});

// The rows a person sees ARE the store's own email objects: `deriveDisplayRows`
// writes isLocal/isArchived/source onto them in place and hands the same objects
// back (messageListSlice.js — copying every row on every derivation is what this
// list cannot afford). Archiving therefore changes nothing about a row's `email`
// identity. That was harmless while `style={{height}}` and inline row callbacks
// made React.memo a no-op; b7dc706 made every row prop referentially stable, the
// memo started working, and the state icon froze on "on the server" for the rest
// of the session. Two connected-* e2e specs caught it. This pins it in CI.
describe('rows repaint when the derivation mutates them in place', () => {
  it('flips the state icon after an in-place archive', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const rows = mockEmails.slice(0, 5);
    for (const e of rows) { e.isArchived = false; e.source = 'server'; }
    useMailStore.setState({
      sortedEmails: rows,
      totalEmails: rows.length,
      unreadOnly: false,
      archivedEmailIds: new Set(),
    });

    const { EmailList } = await import('../EmailList.jsx');
    // EmailList is memo'd and takes no props, so a changing throwaway prop is
    // what forces the re-render an archive would really cause.
    const { rerender, container } = render(React.createElement(EmailList, { 'data-render': 1 }));

    const stateOf = () => container.querySelector('[data-testid="msg-state-icon"]')?.getAttribute('data-state');
    expect(stateOf()).toMatch(/^server-only/);

    // Exactly what archiving does: the uid joins archivedEmailIds and the
    // derivation stamps the SAME object, returning a fresh array around it.
    rows[0].isArchived = true;
    rows[0].source = 'local';
    useMailStore.setState({
      sortedEmails: [...rows],
      archivedEmailIds: new Set([`acc1:INBOX:${rows[0].uid}`]),
    });
    rerender(React.createElement(EmailList, { 'data-render': 2 }));

    // Same assertion the e2e specs make: the id prefix, not the exact variant.
    expect(stateOf()).toMatch(/^archived/);
  });
});

// The header line is the only place that says how much of the mailbox the
// list is actually showing. It has to stay honest in both directions: the
// filter only sees the loaded window, so "12 unread" on a half-loaded 15k
// mailbox would be a claim the app cannot back.
describe('formatListCount', () => {
  it('reports the mailbox total once the window covers it', async () => {
    const { formatListCount } = await import('../EmailList.jsx');
    expect(formatListCount({ shown: 500, loaded: 500, total: 500, unreadOnly: false })).toBe('500 emails');
  });

  it('reports how much of the mailbox is loaded while it is short', async () => {
    const { formatListCount } = await import('../EmailList.jsx');
    expect(formatListCount({ shown: 741, loaded: 741, total: 15067, unreadOnly: false })).toBe('741 of 15,067 emails');
  });

  it('counts unread when the filter is on and the window is complete', async () => {
    const { formatListCount } = await import('../EmailList.jsx');
    expect(formatListCount({ shown: 12, loaded: 500, total: 500, unreadOnly: true })).toBe('12 unread');
  });

  it('names the loaded window when the filter can only see part of the mailbox', async () => {
    const { formatListCount } = await import('../EmailList.jsx');
    expect(formatListCount({ shown: 12, loaded: 741, total: 15067, unreadOnly: true })).toBe('12 unread of 741 loaded');
  });
});

// The thread cache key used to name only account, mailbox, view mode, row
// count, and the first and last UID. Switching into unified inbox produces two
// lists that agree on every one of those — the account's own INBOX rows, and a
// moment later the same messages re-stamped with `_accountId` once the unified
// load lands. The threads built from the un-stamped rows survived the swap,
// `threadedDisplay` matched them by `accountId:uid`, nothing matched, and the
// list rendered zero rows with a full store behind it. The stamps are part of
// the key now.
describe('thread cache follows the list it was built from', () => {
  const rows = (count, stamped) =>
    Array.from({ length: count }, (_, i) => ({
      uid: i + 1,
      subject: `Email ${i + 1}`,
      from: [{ address: `sender${i}@test.com`, name: `Sender ${i}` }],
      to: [{ address: 'me@test.com' }],
      date: new Date(2024, 0, 1, 0, 0, i).toISOString(),
      flags: ['\\Seen'],
      source: 'server',
      isArchived: false,
      ...(stamped ? { _accountId: 'acc1', _mailbox: 'INBOX' } : {}),
    }));

  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      sortedEmails: mockEmails,
      totalEmails: 500,
      getChatEmails: vi.fn(() => []),
    });
  });

  it('rebuilds when a same-length list is replaced by account-stamped rows', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    // The frame right after the click: the view is already unified, the rows
    // are still the outgoing account's.
    useMailStore.setState({
      activeMailbox: 'UNIFIED',
      unifiedInbox: true,
      sortedEmails: rows(3, false),
      totalEmails: 3,
      // All Inboxes threads the INBOX+Sent merge, so the thread cache under
      // test is fed by getChatEmails: the live rows, no Sent.
      getChatEmails: () => useMailStore.getState().sortedEmails,
    });

    // `.type` is the unmemoized component. The export is `memo()`d and takes no
    // props, so a plain rerender bails out before the body runs — and this test
    // is about what the body's caches do on a re-render, not about memo.
    const { EmailList } = await import('../EmailList.jsx');
    const { rerender } = render(React.createElement(EmailList.type));
    await settle();
    expect(lastVirtualizerConfig.count).toBe(3);

    // The unified load lands: same three messages, same UIDs, now stamped.
    useMailStore.setState({ sortedEmails: rows(3, true) });
    rerender(React.createElement(EmailList.type));
    await settle();

    expect(lastVirtualizerConfig.count).toBe(3);
  });

  // Undo re-keys a restored message to the uid the server gave it: one uid
  // changes in the middle of the list, and the length and both end uids stay.
  // The cache kept the threads built from the old uid, so the new row matched
  // none of them and never reached the screen (Windows e2e delete-undo).
  it('rebuilds when one uid inside a same-length list is swapped for another', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      sortedEmails: rows(3, false),
      totalEmails: 3,
      getChatEmails: () => useMailStore.getState().sortedEmails,
    });

    const { EmailList } = await import('../EmailList.jsx');
    const { rerender } = render(React.createElement(EmailList.type));
    await settle();
    expect(lastVirtualizerConfig.count).toBe(3);

    const swapped = rows(3, false);
    swapped[1] = { ...swapped[1], uid: 9 };
    useMailStore.setState({ sortedEmails: swapped });
    rerender(React.createElement(EmailList.type));
    await settle();

    expect(lastVirtualizerConfig.count).toBe(3);
  });
});

// The reading pane's open thread is a snapshot of one entry in the map built
// below. This list is the only place the whole pool is threaded, so it is the
// only place that snapshot can be re-read — without this call a reply you just
// sent lands in the list row and never in the thread you sent it from.
describe('the open thread is re-read from the map the list builds', () => {
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

  const message = (uid, date) => ({
    uid,
    subject: 'Quote request',
    from: [{ address: 'them@test.com', name: 'Them' }],
    to: [{ address: 'me@test.com' }],
    date,
    flags: ['\\Seen'],
    source: 'server',
    isArchived: false,
  });

  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({
      sortedEmails: mockEmails, totalEmails: 500, selectedThread: null,
      getChatEmails: vi.fn(() => []),
    });
  });

  it('hands the fresh threads to syncSelectedThread once a reply joins the pool', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const opened = message(1, '2026-09-07T09:00:00Z');
    useMailStore.setState({
      sortedEmails: [opened],
      totalEmails: 1,
      // An INBOX list threads over INBOX + Sent, which is where the reply lands.
      getChatEmails: () => useMailStore.getState().sortedEmails,
      // What clicking the row left behind: one message, threaded alone.
      selectedThread: { threadId: '1', subject: 'Quote request', emails: [opened], lastEmail: opened, messageCount: 1 },
    });
    const sync = useMailStore.getState().syncSelectedThread;
    sync.mockClear();

    const { EmailList } = await import('../EmailList.jsx');
    const { rerender } = render(React.createElement(EmailList.type));
    await settle();

    // The reply lands in the pool the way the compose window's staged copy does.
    const reply = message(2, '2026-09-07T09:05:00Z');
    useMailStore.setState({ sortedEmails: [opened, reply], totalEmails: 2 });
    rerender(React.createElement(EmailList.type));
    await settle();

    expect(sync).toHaveBeenCalled();
    // (this file's buildThreads stub keys its map by subject, so read the entry
    // out rather than by threadId — what matters is that the map it hands over
    // is the one built from the pool the reply is now in.)
    const threads = sync.mock.calls[sync.mock.calls.length - 1][0];
    const thread = [...threads.values()].find(t => t.threadId === '1');
    expect(thread.emails.map(e => e.uid)).toEqual([1, 2]);
  });
});

// "1,213 of 1,630 loaded in your vault" was read as a download progress bar,
// and it sat one line under a count whose "of" meant the SERVER total. Two
// adjacent lines, two populations, one preposition.
describe('vault share line', () => {
  const row = (uid, isArchived) => ({
    uid, isArchived, subject: `s${uid}`, from: 'a@b.c', date: '2026-01-01T00:00:00Z', flags: ['\\Seen'],
  });

  it('leads with the vault and counts only the loaded window', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({
      totalEmails: 5000,
      sortedEmails: [row(1, true), row(2, true), row(3, false)],
    });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList.type));

    const text = screen.getByTestId('email-list-vault-share').textContent;
    expect(text).toBe('In your vault: 2 of 3 loaded');
    // The server total is the OTHER line's denominator and must not leak here.
    expect(text).not.toContain('5,000');
  });

  it('drops the "loaded" suffix once the whole mailbox is in hand', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({
      totalEmails: 3,
      sortedEmails: [row(1, true), row(2, true), row(3, false)],
    });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList.type));

    // Nothing left to page in, so "loaded" would invite a scroll that can never
    // move either number.
    expect(screen.getByTestId('email-list-vault-share').textContent).toBe('In your vault: 2 of 3');
  });

  it('never calls the vault view partial, however big the server total is', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({
      viewMode: 'local',
      totalEmails: 5000,
      sortedEmails: [row(1, true), row(2, true)],
    });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList.type));

    // These rows come off disk. totalEmails still counts the SERVER, so a bare
    // `loaded < totalEmails` would promise a scroll that pages in nothing.
    expect(screen.getByTestId('email-list-vault-share').textContent).toBe('In your vault: 2 of 2');
    useMailStore.setState({ viewMode: 'all' });
  });

  it('renders nothing at all when no window is loaded', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({ totalEmails: 0, sortedEmails: [] });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList.type));

    expect(screen.queryByTestId('email-list-vault-share')).toBeNull();
  });
});


describe('thread modes', () => {
  const reply = (uid, subject) => ({
    uid, subject,
    from: [{ address: `p${uid}@test.com`, name: `P${uid}` }],
    to: [{ address: 'me@test.com' }],
    date: new Date(2024, 0, 1, 0, 0, uid).toISOString(),
    flags: ['\\Seen'], source: 'server', isArchived: false,
    _accountId: 'acc1', _mailbox: 'INBOX',
  });
  const conversation = [reply(1, 'Re: Plan'), reply(2, 'Re: Plan'), reply(3, 'Re: Plan')];
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

  const mount = async (threadMode, chat = conversation) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    // Threading in INBOX runs off getChatEmails (INBOX + Sent merged), not
    // sortedEmails — the default `() => []` mock would hand buildThreads an
    // empty list and every mode would render flat for the wrong reason.
    useMailStore.setState({ sortedEmails: conversation, totalEmails: 3, getChatEmails: () => chat });
    useSettingsStore.setState({ threadMode });
    const { EmailList } = await import('../EmailList.jsx');
    const utils = render(React.createElement(EmailList.type));
    await settle();
    return utils;
  };

  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    useMailStore.setState({ sortedEmails: mockEmails, totalEmails: 500, getChatEmails: vi.fn(() => []) });
    useSettingsStore.setState({ threadMode: 'grouped' });
    useSettingsStore.getState().setThreadMode.mockClear();
  });

  it('grouped: three replies collapse into one thread row', async () => {
    const { container } = await mount('grouped');
    expect(lastVirtualizerConfig.count).toBe(1);
    expect(container.querySelector('[data-thread-count="3"]')).not.toBeNull();
  });

  it('flat: every message is its own row and nothing is threaded', async () => {
    const { container } = await mount('flat');
    expect(lastVirtualizerConfig.count).toBe(3);
    expect(container.querySelector('[data-thread-count]')).toBeNull();
  });

  // The mode is a setting (Settings > Reading), not a list control.
  it('the list header carries no conversation mode picker', async () => {
    for (const mode of ['grouped', 'expandable', 'flat']) {
      await mount(mode);
      expect(screen.queryByTestId('thread-mode-toggle')).toBeNull();
      expect(screen.queryByRole('combobox', { name: 'Conversations' })).toBeNull();
      cleanup();
    }
  });

  // A click (or tap) on the conversation opens it and unfolds its replies in
  // place; a second click keeps it unfolded. Only the chevron folds it.
  it('expandable: clicking the thread row unfolds it and opens it', async () => {
    const { container } = await mount('expandable');
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.getState().selectThread.mockClear();
    const row = () => container.querySelector('[data-thread-count="3"]');
    fireEvent.click(row());
    await settle();
    expect(useMailStore.getState().selectThread).toHaveBeenCalledTimes(1);
    expect(lastVirtualizerConfig.count).toBe(4);
    expect(container.querySelectorAll('[data-testid="thread-member-row"]').length).toBe(3);

    fireEvent.click(row());
    await settle();
    expect(lastVirtualizerConfig.count).toBe(4);
  });

  it('grouped: clicking the thread row opens it without unfolding', async () => {
    const { container } = await mount('grouped');
    fireEvent.click(container.querySelector('[data-thread-count="3"]'));
    await settle();
    expect(lastVirtualizerConfig.count).toBe(1);
  });

  it('expandable: the chevron unfolds the replies under the thread row, and folds them back', async () => {
    const { container } = await mount('expandable');
    expect(lastVirtualizerConfig.count).toBe(1);
    const chevron = screen.getByTestId('thread-expand');
    expect(chevron.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(chevron);
    await settle();
    expect(lastVirtualizerConfig.count).toBe(4);
    const members = container.querySelectorAll('[data-testid="thread-member-row"]');
    expect(members.length).toBe(3);
    expect([...members].map(n => n.querySelector('[data-testid="email-row"]').getAttribute('data-uid'))).toEqual(['1', '2', '3']);
    expect(screen.getByTestId('thread-expand').getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByTestId('thread-expand'));
    await settle();
    expect(lastVirtualizerConfig.count).toBe(1);
    expect(container.querySelector('[data-testid="thread-member-row"]')).toBeNull();
  });

  // The chevron lives in the row's leading gutter, and every row of an
  // unfolding list reserves its column: a message row beside a thread row, or
  // a reply under it, starts its text at the same x as the thread row does.
  it('expandable: every row reserves the disclosure column in its gutter', async () => {
    const { container } = await mount('expandable');
    fireEvent.click(screen.getByTestId('thread-expand'));
    await settle();
    const rows = [...container.querySelectorAll('[data-testid="email-row"]')];
    expect(rows.length).toBe(4);
    for (const row of rows) {
      expect(row.querySelector('[data-testid="row-gutter"] [data-testid="row-disclosure-slot"]')).not.toBeNull();
    }
    expect(rows[0].querySelector('[data-testid="row-disclosure-slot"] [data-testid="thread-expand"]')).not.toBeNull();
  });

  it('grouped: no row reserves a disclosure column', async () => {
    const { container } = await mount('grouped');
    expect(container.querySelector('[data-testid="email-row"] [data-testid="row-gutter"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="row-disclosure-slot"]')).toBeNull();
  });

  // A reply you wrote lives in Sent; the INBOX list merges it into the thread
  // for context (getChatEmails). It unfolds with the rest, and its row keys by
  // folder — a Sent uid that collides with an INBOX uid is still its own row.
  it('expandable: your own replies from Sent unfold with the rest', async () => {
    const mine = {
      ...reply(2, 'Re: Plan'), from: [{ address: 'me@test.com', name: 'Me' }],
      date: new Date(2024, 0, 1, 0, 0, 2, 500).toISOString(), _fromSentFolder: true, _mailbox: 'Sent',
    };
    const { container } = await mount('expandable', [conversation[0], conversation[1], mine, conversation[2]]);
    fireEvent.click(screen.getByTestId('thread-expand'));
    await settle();
    expect(lastVirtualizerConfig.count).toBe(5);
    const rows = [...container.querySelectorAll('[data-testid="thread-member-row"] [data-testid="email-row"]')];
    expect(rows.map(n => n.getAttribute('data-uid'))).toEqual(['1', '2', '2', '3']);
    // The Sent copy is drawn as itself — not as INBOX's message 2, which it
    // shares a uid with and which `freshen` used to hand back in its place.
    // The Sent copy names its RECIPIENT, the way every outgoing row does.
    expect(rows.map(n => n.querySelector('[dir="auto"]').textContent)).toEqual(['P1', 'P2', 'To: me@test.com', 'P3']);
    // And opening it opens it in its own folder.
    const { useMailStore } = await import('../../stores/mailStore');
    fireEvent.click(rows[2]);
    expect(useMailStore.getState().selectEmail).toHaveBeenLastCalledWith(
      'acc1:Sent:2', 'server', 'Sent', null, expect.objectContaining({ uid: 2, _mailbox: 'Sent', _fromSentFolder: true }),
    );
  });

  it('expandable: members follow threadSortOrder', async () => {
    const { useSettingsStore } = await import('../../stores/settingsStore');
    useSettingsStore.setState({ threadSortOrder: 'newest-first' });
    try {
      const { container } = await mount('expandable');
      fireEvent.click(screen.getByTestId('thread-expand'));
      await settle();
      const subjects = [...container.querySelectorAll('[data-testid="thread-member-row"] [data-testid="email-row"]')]
        .map(n => n.getAttribute('data-uid'));
      expect(subjects).toEqual(['3', '2', '1']);
    } finally {
      useSettingsStore.setState({ threadSortOrder: 'oldest-first' });
    }
  });

  it('expandable: changing threadSortOrder while unfolded re-orders the members in place', async () => {
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { container, rerender } = await mount('expandable');
    fireEvent.click(screen.getByTestId('thread-expand'));
    await settle();
    const uids = () => [...container.querySelectorAll('[data-testid="thread-member-row"] [data-testid="email-row"]')].map(n => n.getAttribute('data-uid'));
    expect(uids()).toEqual(['1', '2', '3']);
    try {
      useSettingsStore.setState({ threadSortOrder: 'newest-first' });
      const { EmailList } = await import('../EmailList.jsx');
      rerender(React.createElement(EmailList.type));
      await settle();
      expect(uids()).toEqual(['3', '2', '1']);
    } finally {
      useSettingsStore.setState({ threadSortOrder: 'oldest-first' });
    }
  });

  it('grouped: no chevron is drawn', async () => {
    await mount('grouped');
    expect(screen.queryByTestId('thread-expand')).toBeNull();
  });

  it('clicking the chevron does not open the thread', async () => {
    await mount('expandable');
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.getState().selectThread.mockClear();
    fireEvent.click(screen.getByTestId('thread-expand'));
    expect(useMailStore.getState().selectThread).not.toHaveBeenCalled();
  });

  // A mode switch is a live setting change, not a remount: the row cache must
  // notice that the same threads now want different rows.
  it('switching to expandable while mounted grows a chevron that still unfolds', async () => {
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { rerender } = await mount('grouped');
    expect(screen.queryByTestId('thread-expand')).toBeNull();
    expect(lastVirtualizerConfig.count).toBe(1);

    const { EmailList } = await import('../EmailList.jsx');
    useSettingsStore.setState({ threadMode: 'expandable' });
    rerender(React.createElement(EmailList.type));
    await settle();

    const chevron = screen.getByTestId('thread-expand');
    expect(chevron).not.toBeNull();
    fireEvent.click(chevron);
    await settle();
    expect(lastVirtualizerConfig.count).toBe(4);
  });
});


// Five identical-subject contact-form messages from one sender are five separate
// threads. Keying their topic rows by subject collapsed them onto one key, which
// broke the virtualizer's per-key size cache and stacked the rows on top of
// each other.
describe('sender grouping keys topics per thread', () => {
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  const SUBJ = 'Contact form — Robertgat';
  const msg = (uid) => ({
    uid, subject: SUBJ,
    from: [{ address: 'forms@test.com', name: 'Contact form' }],
    to: [{ address: 'me@test.com' }],
    date: new Date(2024, 0, uid).toISOString(),
    flags: ['\\Seen'], source: 'server', isArchived: false,
    _accountId: 'acc1', _mailbox: 'INBOX',
  });
  const topic = (topicId, emails) => ({
    topicId, subject: SUBJ, originalSubject: SUBJ, emails,
    participants: ['forms@test.com'], lastDate: emails[0].date, unreadCount: 0,
  });

  it('gives two same-subject topics two virtualizer keys, and renders both rows', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { groupBySender } = await import('../../utils/emailParser');
    virtualizerConfigs = [];

    const emails = [msg(1), msg(2)];
    groupBySender.mockReturnValue([{
      senderEmail: 'forms@test.com',
      senderName: 'Contact form',
      unreadCount: 0,
      totalEmails: 2,
      lastDate: emails[1].date,
      topics: [topic('t1', [emails[0]]), topic('t2', [emails[1]])],
    }]);
    useMailStore.setState({ sortedEmails: emails, totalEmails: 2, getChatEmails: () => emails });
    useSettingsStore.setState({ emailListGrouping: 'sender' });

    try {
      const { EmailList } = await import('../EmailList.jsx');
      const { container } = render(React.createElement(EmailList.type));
      await settle();

      fireEvent.click(screen.getByTestId('sender-group-row'));
      await settle();

      const rows = container.querySelectorAll('[data-testid="sender-topic-row"]');
      expect(rows.length).toBe(2);

      // The real virtualizer takes its item key from here; two equal keys is
      // the defect.
      const senderCfg = virtualizerConfigs
        .filter(c => String(c.getItemKey?.(0) ?? '').startsWith('s-'))
        .pop();
      expect(senderCfg).toBeTruthy();
      const { getItemKey, count } = senderCfg;
      expect(count).toBe(3); // sender + two topics
      const keys = Array.from({ length: count }, (_, i) => getItemKey(i));
      expect(new Set(keys).size).toBe(count);
    } finally {
      useSettingsStore.setState({ emailListGrouping: 'chronological' });
      groupBySender.mockReturnValue([]);
    }
  });

  // Sender grouping collapses the list into a tree, and the open message can be
  // two levels down inside it. Without a mark on the sender and the topic that
  // hold it, the tree says nothing about where you are — and the topic rows had
  // no separator either, so a run of them read as one block of text.
  it('separates topic rows and marks the sender and topic holding the open message', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { groupBySender } = await import('../../utils/emailParser');

    const emails = [msg(1), msg(2)];
    groupBySender.mockReturnValue([{
      senderEmail: 'forms@test.com',
      senderName: 'Contact form',
      unreadCount: 0,
      totalEmails: 2,
      lastDate: emails[1].date,
      topics: [topic('t1', [emails[0]]), topic('t2', [emails[1]])],
    }]);
    useMailStore.setState({ sortedEmails: emails, totalEmails: 2, getChatEmails: () => emails, selectedEmailId: 'acc1:INBOX:2' });
    useSettingsStore.setState({ emailListGrouping: 'sender' });

    try {
      const { EmailList } = await import('../EmailList.jsx');
      const { container } = render(React.createElement(EmailList.type));
      await settle();

      fireEvent.click(screen.getByTestId('sender-group-row'));
      await settle();

      const topics = container.querySelectorAll('[data-testid="sender-topic-row"]');
      expect(topics.length).toBe(2);
      for (const row of topics) expect(row.className).toMatch(/\bborder-b\b/);

      // Second topic holds uid 2, keyed by account, folder and uid.
      expect(topics[1].className).toContain('bg-mail-accent-tint');
      expect(topics[0].className).not.toContain('bg-mail-accent-tint');
      // Equal-specificity utilities race, so the marked row must not also ask
      // for the hover surface it would otherwise carry.
      expect(topics[1].className.split(/\s+/)).not.toContain('bg-mail-surface-hover/50');
      // Nor the hover ground: hovering the row you are in must not hide the mark.
      expect(topics[1].className.split(/\s+/)).not.toContain('hover:bg-mail-surface-hover');
      expect(topics[0].className.split(/\s+/)).toContain('hover:bg-mail-surface-hover');

      expect(screen.getByTestId('sender-group-row').className).toContain('border-l-mail-accent');
    } finally {
      useSettingsStore.setState({ emailListGrouping: 'chronological' });
      useMailStore.setState({ selectedEmailId: null });
      groupBySender.mockReturnValue([]);
    }
  });
});


// `emailRowHighlight: 'selection'` marks the open message and, a step lighter,
// the rest of its conversation. The sibling set is derived from the thread
// model, so it has to survive the two things a uid alone gets wrong: a merged
// Sent copy that shares its number with an INBOX message, and flat mode, where
// no thread model existed at all.
describe('the related set marks the open message’s thread', () => {
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

  const msg = (uid, subject, extra = {}) => ({
    uid, subject,
    from: [{ address: `p${uid}@test.com`, name: `P${uid}` }],
    to: [{ address: 'me@test.com' }],
    date: new Date(2024, 0, 1, 0, 0, uid).toISOString(),
    flags: ['\\Seen'], source: 'server', isArchived: false,
    _accountId: 'acc1', _mailbox: 'INBOX', ...extra,
  });

  // A reply of yours, in Sent, carrying the SAME uid as the open INBOX
  // message. Its selection key is the three-part `acc1:Sent:1`, so only a set
  // built from selection keys can tell it apart from the row that is open.
  const open = msg(1, 'Re: Plan');
  const sibling = msg(2, 'Re: Plan');
  const mine = msg(1, 'Re: Plan', { _mailbox: 'Sent', _fromSentFolder: true, from: [{ address: 'me@test.com', name: 'Me' }] });
  const stranger = msg(9, 'Unrelated');
  const list = [open, sibling, mine, stranger];

  const mount = async (emailRowHighlight) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    useMailStore.setState({
      sortedEmails: list, totalEmails: list.length,
      getChatEmails: () => list, selectedEmailId: 'acc1:INBOX:1',
    });
    // Flat, deliberately: it is the one view where every sibling is already a
    // separate row, and the one that used to skip threading entirely.
    useSettingsStore.setState({ threadMode: 'flat', emailRowHighlight });
    const { EmailList } = await import('../EmailList.jsx');
    const utils = render(React.createElement(EmailList.type));
    await settle();
    return utils;
  };

  const grounds = (container) =>
    [...container.querySelectorAll('[data-testid="email-row"]')].map(n => n.className.split(/\s+/));

  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    useMailStore.setState({
      sortedEmails: mockEmails, totalEmails: 500,
      getChatEmails: vi.fn(() => []), selectedEmailId: null,
    });
    useSettingsStore.setState({ threadMode: 'grouped', emailRowHighlight: 'hover' });
  });

  it('lights the open row and the two others in its thread, and nothing else', async () => {
    const { container } = await mount('selection');
    const [openRow, siblingRow, sentRow, strangerRow] = grounds(container);

    expect(openRow).toContain('bg-mail-row-selected');
    expect(openRow).not.toContain('bg-mail-row-related');
    expect(siblingRow).toContain('bg-mail-row-related');
    // The Sent copy shares the open message's uid and is still a sibling.
    expect(sentRow).toContain('bg-mail-row-related');
    expect(sentRow).not.toContain('bg-mail-row-selected');
    expect(strangerRow).not.toContain('bg-mail-row-related');
    expect(strangerRow).not.toContain('bg-mail-row-selected');
  });

  it('keeps the list flat — the threads exist only to name the siblings', async () => {
    const { container } = await mount('selection');
    expect(lastVirtualizerConfig.count).toBe(4);
    expect(container.querySelector('[data-thread-count]')).toBeNull();
  });

  it('marks nothing at all while hover is the mode', async () => {
    const { container } = await mount('hover');
    const rows = grounds(container);
    for (const cls of rows) {
      expect(cls).not.toContain('bg-mail-row-related');
      expect(cls).not.toContain('bg-mail-row-selected');
    }
    // And today's mark is untouched.
    expect(rows[0]).toContain('bg-mail-accent-tint');
  });
});

describe('Download attachments beside a search', () => {
  it.each([
    ['typed', { searchQuery: 'invoice has:attachment' }, true],
    ['picked in the filters', { searchQuery: 'invoice', searchFilters: { hasAttachments: true } }, true],
    ['not asked for', { searchQuery: 'invoice attachment' }, false],
  ])('for a filter %s', async (_name, asked, offered) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { EmailList } = await import('../EmailList.jsx');
    const search = useSearchStore.getState();
    const previous = { ...search };
    useMailStore.setState({ sortedEmails: makeEmails(2), activeMailbox: 'INBOX', activeAccountId: 'acc1' });
    try {
      Object.assign(search, { searchActive: true, searchResults: makeEmails(1), ...asked });
      const { container } = render(React.createElement(EmailList.type));
      expect(!!container.querySelector('[data-testid="view-download-attachments"]')).toBe(offered);
    } finally {
      cleanup();
      for (const key of Object.keys(search)) delete search[key];
      Object.assign(search, previous);
    }
  });
});

describe('Explorer search conversation scope', () => {
  it('keeps loaded conversation members while search narrows the browsed emails', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const settings = useSettingsStore.getState();
    const search = useSearchStore.getState();
    const previousMail = { ...mail };
    const previousSettings = { ...settings };
    const previousSearch = { ...search };
    const previousChat = mail.getChatEmails.getMockImplementation();
    const members = makeEmails(2).map(e => ({ ...e, subject: 'Shared conversation', _mailbox: 'INBOX' }));
    try {
      Object.assign(settings, { emailListView: 'explorer', explorerGrouping: 'conversation', explorerPaths: {} });
      Object.assign(search, { searchActive: true, searchResults: [members[0]] });
      Object.assign(mail, { sortedEmails: members, selectedThread: { emails: members }, selectedEmailIds: new Set(), activeMailbox: 'INBOX', unreadOnly: false });
      mail.getChatEmails.mockReturnValue(members);
      mail.syncSelectedThread.mockClear();
      const { container } = render(React.createElement(EmailList));
      const threads = mail.syncSelectedThread.mock.lastCall[0];
      expect([...threads.values()].find(thread => thread.subject === 'Shared conversation').emails.map(e => e.uid)).toEqual([1, 2]);
      expect(container.querySelector('.explorer-summary').textContent).toContain('1 email');
    } finally {
      cleanup();
      Object.assign(mail, previousMail);
      Object.assign(settings, previousSettings);
      Object.assign(search, previousSearch);
      mail.getChatEmails.mockImplementation(previousChat);
    }
  });

  // The Explorer keeps the loaded conversations for its "Open full conversation" and for an open
  // one. A hit clicked opens alone in both layouts: the same answer, the message that matched.
  it.each([
    ['list', false], ['list', true], ['explorer', false], ['explorer', true],
  ])('opens a hit alone in the %s (saved view: %s)', async (layout, inView) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { useViewStore } = await import('../../stores/viewStore');
    const { EmailList } = await import('../EmailList.jsx');
    const [mail, settings, search] = [useMailStore.getState(), useSettingsStore.getState(), useSearchStore.getState()];
    const previous = [{ ...mail }, { ...settings }, { ...search }];
    const previousChat = mail.getChatEmails.getMockImplementation();
    const members = makeEmails(2).map(e => ({ ...e, subject: 'Shared conversation', _accountId: 'acc1', _mailbox: 'INBOX' }));
    const clickRow = async (container) => {
      // Year, then month.
      for (let i = 0; i < 2; i++) {
        const group = container.querySelector('button[aria-label^="Open group "]');
        if (group) fireEvent.click(group);
      }
      fireEvent.click(container.querySelector('[data-testid="email-row"]'));
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    };
    try {
      Object.assign(settings, { emailListView: layout, explorerGrouping: 'date', explorerPaths: {}, threadMode: 'grouped',
        setExplorerPath: (scope, path) => useSettingsStore.setState(s => ({ explorerPaths: { ...s.explorerPaths, [scope]: path } })) });
      Object.assign(mail, { sortedEmails: members, selectedEmailIds: new Set(), activeMailbox: 'INBOX', unreadOnly: false });
      mail.getChatEmails.mockReturnValue(members);
      Object.assign(search, { searchActive: true, searchResults: [members[0]] });
      if (inView) useViewStore.setState({ views: [{ id: 'v1', name: 'Shared', def: { listView: layout } }], activeViewId: 'v1' });
      mail.selectEmail.mockClear();
      mail.selectThread.mockClear();
      const { container } = render(React.createElement(EmailList));
      expect(!!container.querySelector('.explorer-summary')).toBe(layout === 'explorer');
      await clickRow(container);
      expect(mail.selectThread).not.toHaveBeenCalled();
      expect(mail.selectEmail).toHaveBeenLastCalledWith(expect.anything(), members[0].source, 'INBOX', null, members[0]);
    } finally {
      cleanup();
      useViewStore.setState({ views: [], activeViewId: null });
      Object.assign(mail, previous[0]);
      useSettingsStore.setState(previous[1], true);
      Object.assign(search, previous[2]);
      mail.getChatEmails.mockImplementation(previousChat);
    }
  });

  // A lesson's Show more opens its search in the List for as long as the search lasts, the saved
  // List / Explorer choice untouched (`searchInList`): the box shows, the Explorer does not.
  it('shows a search opened in the List as the List, the Explorer kept for afterwards', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const settings = useSettingsStore.getState();
    const search = useSearchStore.getState();
    const previousMail = { ...mail };
    const previousSettings = { ...settings };
    const previousSearch = { ...search };
    try {
      Object.assign(settings, { emailListView: 'explorer', explorerGrouping: 'date', explorerPaths: {} });
      Object.assign(search, { searchActive: true, searchInList: true, searchResults: makeEmails(2) });
      Object.assign(mail, { sortedEmails: makeEmails(2), selectedEmailIds: new Set(), activeMailbox: 'INBOX', unreadOnly: false });
      const { container } = render(React.createElement(EmailList));
      expect(container.querySelector('#mail-search-panel')).toBeTruthy();
      expect(container.querySelector('.explorer-summary')).toBeNull();
      expect(screen.getByTestId('mail-view-list').getAttribute('aria-pressed')).toBe('true');
    } finally {
      cleanup();
      Object.assign(mail, previousMail);
      Object.assign(settings, previousSettings);
      Object.assign(search, { searchInList: false }, previousSearch);
    }
  });

  // The Explorer's own "Search whole mailbox" works like a lesson's Show more: the search box and
  // its hits in the List while the search lasts, the saved Explorer choice never written, and the
  // Explorer back once the search is cleared.
  it('opens Search whole mailbox in the List for that search only, the Explorer choice untouched', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const settings = useSettingsStore.getState();
    const search = useSearchStore.getState();
    const previousMail = { ...mail };
    const previousSettings = { ...settings };
    const previousSearch = { ...search };
    const setEmailListView = vi.fn();
    const setSearchInList = vi.fn(on => { search.searchInList = !!on; });
    try {
      Object.assign(settings, { emailListView: 'explorer', explorerGrouping: 'date', explorerPaths: {}, setEmailListView });
      Object.assign(search, { searchActive: false, searchInList: false, searchResults: [], setSearchInList });
      Object.assign(mail, { sortedEmails: makeEmails(2), selectedEmailIds: new Set(), activeMailbox: 'INBOX', unreadOnly: false });
      const { container } = render(React.createElement(EmailList));
      // The list is memoised and the search store mock does not notify: a settings change it reads
      // draws it again with the search state as it now is.
      const redraw = () => act(() => { useSettingsStore.setState(s => ({ listTimelineVisible: !s.listTimelineVisible })); });
      expect(container.querySelector('.explorer-summary')).toBeTruthy();

      fireEvent.click(container.querySelector('.explorer-mailbox-search'));
      expect(setEmailListView).not.toHaveBeenCalled();
      expect(setSearchInList).toHaveBeenLastCalledWith(true);
      expect(container.querySelector('#mail-search-panel')).toBeTruthy();
      expect(container.querySelector('.explorer-summary')).toBeNull();
      expect(screen.getByTestId('mail-view-list').getAttribute('aria-pressed')).toBe('true');

      // The search runs: its hits show in the List.
      Object.assign(search, { searchActive: true, searchResults: makeEmails(2) });
      redraw();
      expect(container.querySelector('.explorer-summary')).toBeNull();
      expect(screen.getByTestId('mail-view-list').getAttribute('aria-pressed')).toBe('true');

      // Cleared (the store drops `searchInList` with it): the Explorer is back.
      Object.assign(search, { searchActive: false, searchInList: false, searchResults: [] });
      redraw();
      expect(container.querySelector('.explorer-summary')).toBeTruthy();
      expect(container.querySelector('#mail-search-panel')).toBeNull();
      expect(setEmailListView).not.toHaveBeenCalled();
    } finally {
      cleanup();
      Object.assign(mail, previousMail);
      useSettingsStore.setState({ ...previousSettings }, true);
      Object.assign(search, { searchInList: false }, previousSearch);
      if (!('setSearchInList' in previousSearch)) delete search.setSearchInList;
    }
  });

  it('scopes the Explorer drill path to the open account group', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { EmailList } = await import('../EmailList.jsx');
    const mail = useMailStore.getState();
    const settings = useSettingsStore.getState();
    const previousMail = { ...mail };
    const previousSettings = { ...settings };
    const setExplorerPath = vi.fn();
    try {
      Object.assign(settings, { emailListView: 'explorer', explorerGrouping: 'date', explorerPaths: {}, setExplorerPath });
      Object.assign(mail, { sortedEmails: makeEmails(2), selectedEmailIds: new Set(), activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedGroup: 'Work', unreadOnly: false });
      render(React.createElement(EmailList));
      fireEvent.click(screen.getAllByRole('button', { name: /^Open group / })[0]);
      expect(JSON.parse(setExplorerPath.mock.lastCall[0])).toContain('Work');
    } finally {
      cleanup();
      Object.assign(mail, previousMail);
      Object.assign(settings, previousSettings);
    }
  });
});


// Searching narrows the list to the hits, and "Select messages" has to mean
// those hits. It opened the bulk modal instead — a date-range picker over the
// whole mailbox, which is a different question from the one the search asked.
describe('select messages while a search is on', () => {
  afterEach(async () => {
    cleanup();
    const { useSearchStore } = await import('../../stores/searchStore');
    Object.assign(useSearchStore.getState(), { searchActive: false, searchResults: [] });
  });

  it('selects every visible hit instead of opening the bulk modal', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const hits = makeEmails(3);
    Object.assign(useSearchStore.getState(), { searchActive: true, searchResults: hits });
    useMailStore.getState().setEmailsSelected.mockClear();
    useMailStore.getState().openBulkModal.mockClear();
    useMailStore.setState({ unreadOnly: false, selectedEmailIds: new Set() });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    fireEvent.click(screen.getByTitle('Select messages…'));

    expect(useMailStore.getState().openBulkModal).not.toHaveBeenCalled();
    const [rows, selected] = useMailStore.getState().setEmailsSelected.mock.calls[0];
    expect(rows.map(e => e.uid)).toEqual([1, 2, 3]);
    expect(selected).toBe(true);
  });

  it('still opens the bulk modal when no search is on', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.getState().openBulkModal.mockClear();
    useMailStore.setState({ sortedEmails: mockEmails, totalEmails: 500, selectedEmailIds: new Set() });

    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));

    fireEvent.click(screen.getByTitle('Select messages…'));
    expect(useMailStore.getState().openBulkModal).toHaveBeenCalled();
  });
});


// A saved view that groups opens in Explorer with the view's grouping whatever
// `emailListView` says. The reader can still switch it — for that view only —
// and Reset takes it back to how it was saved.
describe('a saved view drives the grouping', () => {
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

  const mount = async ({ def = null, fields = {}, byRow = {}, emails = makeEmails(2) } = {}) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useViewStore } = await import('../../stores/viewStore');
    const { useFieldStore } = await import('../../stores/fieldStore');
    useMailStore.setState({
      sortedEmails: emails, totalEmails: emails.length,
      activeMailbox: 'INBOX', activeAccountId: 'acc1',
      unreadOnly: false, selectedEmailIds: new Set(), selectedThread: null,
    });
    // The list mode stays 'list' for every case below: the view, not the
    // setting, is what is under test.
    useSettingsStore.setState({ emailListView: 'list', emailListGrouping: 'chronological', explorerPaths: {}, viewOverrides: {} });
    useViewStore.setState({ views: def ? [{ id: 'v1', name: 'Saved', def }] : [], activeViewId: def ? 'v1' : null });
    // Only ever setState on these two — an action would call the daemon.
    useFieldStore.setState({ fields, byRow });
    const { EmailList } = await import('../EmailList.jsx');
    const utils = render(React.createElement(EmailList.type));
    await settle();
    return utils;
  };

  // These are real module singletons, shared with every other test in this
  // file: a leaked activeViewId makes `isExplorer` true for all of them.
  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useViewStore } = await import('../../stores/viewStore');
    const { useFieldStore } = await import('../../stores/fieldStore');
    useMailStore.setState({ sortedEmails: mockEmails, totalEmails: 500, activeMailbox: 'INBOX' });
    useSettingsStore.setState({ emailListView: 'list', explorerGrouping: 'date', viewOverrides: {} });
    useViewStore.setState({ views: [], activeViewId: null, loading: false, pickerMembers: null });
    useFieldStore.setState({ fields: {}, byRow: {} });
  });

  // A view narrowed to one of its folders says which: folded away in the
  // sidebar, the title is the only place that shows it.
  it('titles a view narrowed to a folder "view - folder", and the whole view by its name', async () => {
    const { useViewStore } = await import('../../stores/viewStore');
    useViewStore.setState({
      viewFolders: [
        { key: 'inbox', role: 'inbox', name: 'INBOX', count: 2, targets: {} },
        { key: 'sent', role: 'sent', name: 'Sent Items', count: 1, targets: {} },
        { key: 'box:Projects', name: 'Projects', count: 1, targets: {} },
      ],
      activeFolderKey: 'inbox',
    });
    try {
      await mount({ def: {} });
      expect(screen.getByTestId('mailbox-title').textContent).toBe('Saved - Inbox');
      act(() => useViewStore.setState({ activeFolderKey: 'sent' }));
      expect(screen.getByTestId('mailbox-title').textContent).toBe('Saved - Sent');
      act(() => useViewStore.setState({ activeFolderKey: 'box:Projects' }));
      expect(screen.getByTestId('mailbox-title').textContent).toBe('Saved - Projects');
      act(() => useViewStore.setState({ activeFolderKey: null }));
      expect(screen.getByTestId('mailbox-title').textContent).toBe('Saved');
    } finally {
      useViewStore.setState({ viewFolders: [], activeFolderKey: null });
    }
  });

  // The open thread is re-read only from a folder's own threads. Inside a
  // saved view (its rows not yet shown, or shown as search results) the
  // folder's threads say nothing about it, and re-reading from them could add
  // or drop members ("hide view mail" leaves held mail out of the folder).
  it('never re-reads the open thread from the folder behind a saved view', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.getState().syncSelectedThread.mockClear();
    await mount({ def: {} });
    expect(useMailStore.getState().syncSelectedThread).not.toHaveBeenCalled();
    cleanup();
    await mount();
    expect(useMailStore.getState().syncSelectedThread).toHaveBeenCalled();
  });

  // Opening a view is a daemon round trip. While it ran, the list kept the
  // folder behind the view on screen under the view's name: its rows, its
  // count, its date range and its vault share, with no sign anything was
  // still coming. Both surfaces, since a grouped view opens in the explorer.
  for (const [surface, def] of [['list', {}], ['explorer', { group: 'sender' }]]) {
    it(`a view still running shows the skeleton in the ${surface}, never the folder behind it`, async () => {
      const { container } = await mount({ def });
      const { useViewStore } = await import('../../stores/viewStore');
      act(() => { useViewStore.setState({ loading: true }); });
      await settle();
      expect(container.querySelector('[data-testid="email-list-skeleton"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="email-row"]')).toBeNull();
      expect(container.querySelector('[data-testid="explorer-view"]')).toBeNull();
      expect(container.querySelector('[data-testid="email-list-count"]').textContent).toBe('');
      expect(container.querySelector('.mail-list-date-range')).toBeNull();
      expect(container.querySelector('[data-testid="email-list-vault-share"]')).toBeNull();

      act(() => { useViewStore.setState({ loading: false }); });
      await settle();
      expect(container.querySelector('[data-testid="email-list-skeleton"]')).toBeNull();
    });
  }

  // Once the view's rows landed the count still read the folder's total
  // ("76 of 4,094 emails"), a claim about the folder under the view's name.
  it('counts the view’s own mail, not the folder behind it', async () => {
    const { container } = await mount({ def: {} });
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { useViewStore } = await import('../../stores/viewStore');
    const search = useSearchStore.getState();
    try {
      Object.assign(search, { searchActive: true, searchResults: makeEmails(3) });
      act(() => {
        useMailStore.setState({ totalEmails: 4094 });
        useViewStore.setState({ moreCursor: [3], foundTotal: 9 });
      });
      await settle();
      expect(container.querySelector('[data-testid="email-list-count"]').textContent).toBe('3 of 9 emails');
      // Every message listed: no total beside them, whatever a badge counted.
      act(() => { useViewStore.setState({ moreCursor: null, counts: { v1: 9 } }); });
      await settle();
      expect(container.querySelector('[data-testid="email-list-count"]').textContent).toBe('3 emails');
    } finally {
      Object.assign(search, { searchActive: false, searchResults: [] });
      useViewStore.setState({ counts: {} });
    }
  });

  // The Unread filter over a view: the header says as many as the badge, a
  // message read since (still on screen for this filter session) not one of them.
  it('counts the view’s unread mail under the Unread filter', async () => {
    const { container } = await mount({ def: {} });
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { useViewStore } = await import('../../stores/viewStore');
    const search = useSearchStore.getState();
    const rows = makeEmails(3).map((email, i) => ({ ...email, flags: i ? [] : ['\\Seen'] }));
    try {
      Object.assign(search, { searchActive: true, searchResults: rows });
      act(() => {
        useViewStore.setState({ counts: { v1: 57 }, moreCursor: [3], foundTotal: 3 });
        useMailStore.setState({ unreadOnly: true, unreadKeep: new Set([rows[0].uid, `acc1:INBOX:${rows[0].uid}`]) });
      });
      await settle();
      expect(container.querySelectorAll('[data-testid="email-row"]')).toHaveLength(3);
      expect(container.querySelector('[data-testid="email-list-count"]').textContent).toBe('2 unread');
    } finally {
      Object.assign(search, { searchActive: false, searchResults: [] });
      useMailStore.setState({ unreadOnly: false, unreadKeep: new Set() });
      useViewStore.setState({ counts: {}, moreCursor: null, foundTotal: 0 });
    }
  });

  // The Inbox rows on screen may hold no unread mail while the view's other
  // folders do: no "No unread mail" before the daemon has said so.
  it('waits for the view’s unread mail before calling it empty', async () => {
    const { container } = await mount({ def: {} });
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSearchStore } = await import('../../stores/searchStore');
    const { useViewStore } = await import('../../stores/viewStore');
    const search = useSearchStore.getState();
    try {
      Object.assign(search, { searchActive: true, searchResults: makeEmails(2).map(email => ({ ...email, flags: ['\\Seen'] })) });
      act(() => { useViewStore.setState({ refiltering: true }); useMailStore.setState({ unreadOnly: true, unreadKeep: new Set() }); });
      await settle();
      expect(container.querySelector('[data-testid="email-list-skeleton"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="email-list-count"]').textContent).toBe('');
      act(() => { useViewStore.setState({ refiltering: false }); });
      await settle();
      expect(container.querySelector('[data-testid="email-list-skeleton"]')).toBeNull();
      expect(container.textContent).toContain('No unread mail');
      // Rows on screen are no better a count than none: "1 unread" of a view that holds more.
      Object.assign(search, { searchResults: makeEmails(1).map(email => ({ ...email, flags: [] })) });
      act(() => { useViewStore.setState({ refiltering: true }); useMailStore.setState({ unreadKeep: new Set() }); });
      await settle();
      expect(container.querySelector('[data-testid="email-list-skeleton"]')).toBeNull();
      expect(container.querySelector('[data-testid="email-list-count"]').textContent).toBe('');
    } finally {
      Object.assign(search, { searchActive: false, searchResults: [] });
      act(() => { useMailStore.setState({ unreadOnly: false }); useViewStore.setState({ refiltering: false }); });
    }
  });

  it('renders the explorer surface with the view’s grouping while the list mode is still “list”', async () => {
    const { container } = await mount({ def: { group: 'sender' } });
    expect(container.querySelector('[data-testid="explorer-view"]').dataset.grouping).toBe('sender');
  });

  it('groups by the chosen choice’s label, and gathers the rows the field never answered for', async () => {
    const { container } = await mount({
      def: { group: 'field:f1' },
      fields: { acc1: [{ id: 'f1', name: 'Priority', kind: 'select', options: [{ id: 'hi', label: 'High' }] }] },
      // Only uid 1 carries a value; uid 2 is the null side of `valueOf`.
      byRow: { 'acc1|INBOX|1': { f1: 'hi' } },
    });
    const groups = [...container.querySelectorAll('[data-testid="explorer-group-row"]')];
    // 'High', not the stored 'hi' — and the no-value group for the other row.
    expect(groups.map(n => n.dataset.label)).toEqual(['High', '-']);
    // The field's own name, which only the schema knows: without it the memo
    // fell back to ''.
    expect(groups[0].dataset.detail).toBe('Priority');
  });

  // Grouped by recipient a view is one list to read through: a heading per
  // address, never the Explorer's folders and never the Senders tree, whatever
  // the app's own list modes are.
  describe('grouped by recipient', () => {
    const to = (uid, address, day, extra = {}) => ({ ...makeEmails(1)[0], uid, subject: `Mail ${uid}`, flags: ['\\Seen'],
      messageId: `<m${uid}@x.test>`, date: new Date(2024, 0, day, 14, 5).toISOString(), to: [{ address }], ...extra });
    const MAIL = [
      to(1, 'Tom@mine.test', 20), to(2, 'amazon@mine.test', 19, { flags: [] }), to(3, 'someone@else.test', 18),
      to(4, 'tom@mine.test', 17),
    ];
    const mountMail = async (def, settings = {}) => {
      const { useSettingsStore } = await import('../../stores/settingsStore');
      const utils = await mount({ def, emails: MAIL });
      act(() => useSettingsStore.setState(settings));
      await settle();
      return utils;
    };
    const heads = container => [...container.querySelectorAll('[data-testid="list-recipient-header"]')].map(n => n.dataset.recipient);
    const subjects = container => [...container.querySelectorAll('[data-testid="email-row"]')].map(n => n.textContent.match(/Mail \d/)?.[0]);

    it('heads each address A to Z, keeps its mail newest first, and puts mail to others last', async () => {
      const { container } = await mountMail({ group: 'recipient', to: '@mine.test' }, { emailListView: 'explorer', emailListGrouping: 'sender' });
      expect(container.querySelector('[data-testid="explorer-view"]')).toBeNull();
      expect(container.querySelector('[data-testid="sender-group-row"]')).toBeNull();
      expect(heads(container)).toEqual(['amazon@mine.test', 'tom@mine.test', '']);
      expect(subjects(container)).toEqual(['Mail 2', 'Mail 1', 'Mail 4', 'Mail 3']);
      expect(container.querySelector('[data-testid="view-reset-layout"]').disabled).toBe(true);
    });

    it('orders the addresses by their newest mail when the view says so', async () => {
      const { container } = await mountMail({ group: 'recipient:recent', to: '@mine.test' });
      expect(heads(container)).toEqual(['tom@mine.test', 'amazon@mine.test', '']);
    });

    it('says when each message arrived, date and time', async () => {
      const { container } = await mountMail({ group: 'recipient', to: '@mine.test' });
      expect(container.querySelector('[data-testid="email-row"]').textContent).toContain(`${MAIL[1].date} with time`);
    });

    it('offers no timeline: its rows are not in date order', async () => {
      const { container } = await mountMail({ group: 'recipient', to: '@mine.test', showTimeline: true });
      expect(heads(container)).toHaveLength(3);
      expect(container.querySelector('[data-testid="timeline-toggle"]')).toBeNull();
      expect(container.querySelector('[data-testid="list-month-header"]')).toBeNull();
    });

    it('groups the Explorer by recipient too, for a reader who switches to it', async () => {
      const { container } = await mountMail({ group: 'recipient', to: '@mine.test' });
      fireEvent.click(container.querySelector('[data-testid="mail-view-explorer"]'));
      await settle();
      expect([...container.querySelectorAll('[data-testid="explorer-group-row"]')].map(n => n.dataset.label))
        .toEqual(['amazon@mine.test', 'tom@mine.test', '-']);
      expect(container.querySelector('[data-testid="explorer-grouping"]').value).toBe('recipient');
    });
  });

  // Both buttons were disabled while a grouped view was open: a saved view
  // could never be read as a plain list.
  it('switches a grouped view to List for that view only', async () => {
    const { container } = await mount({ def: { group: 'sender' } });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const listButton = container.querySelector('[data-testid="mail-view-list"]');
    expect(listButton.disabled).toBe(false);
    fireEvent.click(listButton);
    await settle();
    expect(container.querySelector('[data-testid="explorer-view"]')).toBeNull();
    expect(container.querySelector('[data-testid="mail-view-list"]').getAttribute('aria-pressed')).toBe('true');
    expect(useSettingsStore.getState().viewOverrides.v1.listView).toBe('list');
  });

  it('switching an ungrouped view to Explorer leaves the global list mode alone', async () => {
    const { container } = await mount({ def: {} });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(container.querySelector('[data-testid="mail-view-explorer"]'));
    await settle();
    expect(container.querySelector('[data-testid="explorer-view"]')).not.toBeNull();
    expect(useSettingsStore.getState().emailListView).toBe('list');
  });

  // Leaving for another view or a mailbox and coming back reopens the view
  // the way it was left, not the way it was saved.
  it('reopens a view with its last layout after visiting another view and a mailbox', async () => {
    const { container } = await mount({ def: { group: 'sender' } });
    const { useViewStore } = await import('../../stores/viewStore');
    fireEvent.click(container.querySelector('[data-testid="mail-view-list"]'));
    await settle();
    act(() => { useViewStore.setState({
      views: [{ id: 'v1', name: 'Saved', def: { group: 'sender' } }, { id: 'v2', name: 'Other', def: { group: 'date' } }],
      activeViewId: 'v2',
    }); });
    await settle();
    // The other view is untouched by v1's choice.
    expect(container.querySelector('[data-testid="explorer-view"]').dataset.grouping).toBe('date');
    act(() => { useViewStore.setState({ activeViewId: null }); });
    await settle();
    act(() => { useViewStore.setState({ activeViewId: 'v1' }); });
    await settle();
    expect(container.querySelector('[data-testid="explorer-view"]')).toBeNull();
    expect(container.querySelector('[data-testid="mail-view-list"]').getAttribute('aria-pressed')).toBe('true');
  });

  it('Reset takes the view back to how it was saved, and is only enabled once something changed', async () => {
    const { container } = await mount({ def: { group: 'sender' } });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const reset = () => container.querySelector('[data-testid="view-reset-layout"]');
    expect(reset().disabled).toBe(true);
    fireEvent.click(container.querySelector('[data-testid="mail-view-list"]'));
    await settle();
    expect(reset().disabled).toBe(false);
    fireEvent.click(reset());
    await settle();
    expect(container.querySelector('[data-testid="explorer-view"]').dataset.grouping).toBe('sender');
    expect(reset().disabled).toBe(true);
    expect(useSettingsStore.getState().viewOverrides.v1).toBeUndefined();
  });

  // Reset used to appear, labelled, the moment a click made the view differ
  // from its saved layout. That label is ~100px in a right-pinned group, so
  // clicking Timeline pushed List and Explorer onto a second line and the
  // toolbar grew a row under the pointer. The button is part of the switch
  // from the start, icon-only, and a click only changes whether it is enabled.
  describe('the toolbar a click cannot reshape', () => {
    const reset = container => container.querySelector('[data-testid="view-reset-layout"]');
    const shape = container => [...container.querySelector('[role="toolbar"]').querySelectorAll('button, select')]
      .map(node => [node.tagName, node.dataset.testid || '', node.textContent].join('|'));

    it('has Reset in the view switch from the start, icon-only, named for assistive tech', async () => {
      const { container } = await mount({ def: {} });
      expect(reset(container).parentElement).toBe(container.querySelector('.mail-list-view-switch'));
      expect(reset(container).disabled).toBe(true);
      expect(reset(container).getAttribute('aria-label')).toBe('Reset view');
      expect(reset(container).textContent).toBe('');
    });

    it('lists the same controls before and after Timeline is toggled in a view', async () => {
      const { container } = await mount({ def: {} });
      const before = shape(container);
      fireEvent.click(container.querySelector('[data-testid="timeline-toggle"]'));
      await settle();
      expect(shape(container)).toEqual(before);
      expect(reset(container).disabled).toBe(false);
    });

    it('lists the same controls before and after the mode is switched in a view', async () => {
      const { container } = await mount({ def: {} });
      fireEvent.click(container.querySelector('[data-testid="mail-view-explorer"]'));
      await settle();
      const inExplorer = shape(container);
      expect(inExplorer).toContain('BUTTON|view-reset-layout|');
      fireEvent.click(container.querySelector('[data-testid="mail-view-list"]'));
      await settle();
      expect(shape(container)).toContain('BUTTON|view-reset-layout|');
    });

    it('offers no Reset when no view is open', async () => {
      const { container } = await mount();
      expect(reset(container)).toBeNull();
    });

    // Below a pane width the labels are hidden so the toolbar stays one row.
    // Each label is a span of its own so CSS can hide it without removing it
    // from the accessibility tree, and every button that can lose its label
    // names itself on hover.
    it('puts every toolbar label in its own span and gives each icon-only button a tooltip', async () => {
      const { container } = await mount({ def: {} });
      const toolbar = container.querySelector('[role="toolbar"]');
      const labelled = [...toolbar.querySelectorAll('button')].filter(button => button.querySelector('.mail-toolbar-label'));
      expect(labelled.map(button => button.querySelector('.mail-toolbar-label').textContent))
        .toEqual(['Unread', 'Senders', 'Timeline', 'List', 'Explorer']);
      for (const button of labelled) {
        expect(button.getAttribute('title'), button.textContent).toBeTruthy();
      }
    });
  });

  // Switching away and back again leaves the view exactly as it was saved:
  // Reset view has nothing to reset.
  it('disables Reset view when the layout is back to how the view was saved', async () => {
    const { container } = await mount({ def: {} });
    const reset = () => container.querySelector('[data-testid="view-reset-layout"]');
    fireEvent.click(container.querySelector('[data-testid="mail-view-explorer"]'));
    await settle();
    expect(reset().disabled).toBe(false);
    fireEvent.click(container.querySelector('[data-testid="mail-view-list"]'));
    await settle();
    expect(reset().disabled).toBe(true);
    fireEvent.click(container.querySelector('[data-testid="timeline-toggle"]'));
    await settle();
    fireEvent.click(container.querySelector('[data-testid="timeline-toggle"]'));
    await settle();
    expect(reset().disabled).toBe(true);
  });

  it('browsing a view by something else is kept for the view, not the global explorer grouping', async () => {
    const { container } = await mount({ def: { group: 'sender' } });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.change(container.querySelector('[data-testid="explorer-grouping"]'), { target: { value: 'conversation' } });
    await settle();
    expect(container.querySelector('[data-testid="explorer-view"]').dataset.grouping).toBe('conversation');
    expect(useSettingsStore.getState().explorerGrouping).toBe('date');
    expect(useSettingsStore.getState().viewOverrides.v1.grouping).toBe('conversation');
  });

  it('offers a field grouping the view was saved with as a browse-by choice', async () => {
    const { container } = await mount({
      def: { group: 'field:f1' },
      fields: { acc1: [{ id: 'f1', name: 'Priority', kind: 'select', options: [] }] },
    });
    const options = [...container.querySelectorAll('[data-testid="explorer-grouping"] option')];
    expect(options.map(o => o.value)).toContain('field:f1');
    expect(container.querySelector('[data-testid="explorer-grouping"]').value).toBe('field:f1');
  });

  // An edit in Settings is the new saved layout; an older toolbar click must
  // not keep hiding it.
  it('drops a layout change once the view is saved with a different layout', async () => {
    const { container } = await mount({ def: { group: 'sender' } });
    const { useViewStore } = await import('../../stores/viewStore');
    fireEvent.click(container.querySelector('[data-testid="mail-view-list"]'));
    await settle();
    act(() => { useViewStore.setState({ views: [{ id: 'v1', name: 'Saved', def: { group: 'date' } }] }); });
    await settle();
    expect(container.querySelector('[data-testid="explorer-view"]').dataset.grouping).toBe('date');
    expect(container.querySelector('[data-testid="view-reset-layout"]').disabled).toBe(true);
  });

  // The switch sat mid-toolbar in list mode and jumped to the right edge in
  // explorer, where the controls before it are hidden. It is the last child in
  // both, so the edge it is pinned to is the same one.
  it('keeps the list/explorer switch last in the toolbar in both modes', async () => {
    const last = container => container.querySelector('[role="toolbar"]').lastElementChild;
    const list = await mount();
    expect(last(list.container).classList.contains('mail-list-view-switch')).toBe(true);
    expect(list.container.querySelector('[data-testid="timeline-toggle"]').nextElementSibling)
      .toBe(last(list.container));
    cleanup();
    const explorer = await mount({ def: { group: 'sender' } });
    expect(explorer.container.querySelector('[data-testid="explorer-view"]')).not.toBeNull();
    expect(last(explorer.container).classList.contains('mail-list-view-switch')).toBe(true);
  });

  it('leaves both list-mode buttons alone when no view is open', async () => {
    const { container } = await mount();
    expect(container.querySelector('[data-testid="mail-view-list"]').disabled).toBe(false);
    expect(container.querySelector('[data-testid="mail-view-explorer"]').disabled).toBe(false);
  });
});

// A view's timeline choice is its own: opening one shows or hides the month
// scrubber by what the view saved, never by the global default, and the
// toolbar's Timeline button only overrides that one view for the session.
describe('the timeline toggle is per view', () => {
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });

  const mount = async ({ def = null, listTimelineVisible = false, emails = makeEmails(2) } = {}) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useViewStore } = await import('../../stores/viewStore');
    useMailStore.setState({
      sortedEmails: emails, totalEmails: emails.length,
      activeMailbox: 'INBOX', activeAccountId: 'acc1',
      unreadOnly: false, selectedEmailIds: new Set(), selectedThread: null,
    });
    useSettingsStore.setState({
      emailListView: 'list', emailListGrouping: 'chronological', explorerPaths: {}, listTimelineVisible, viewOverrides: {},
    });
    useViewStore.setState({ views: def ? [{ id: 'v1', name: 'Saved', def }] : [], activeViewId: def ? 'v1' : null });
    const { EmailList } = await import('../EmailList.jsx');
    const utils = render(React.createElement(EmailList.type));
    await settle();
    return utils;
  };

  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useViewStore } = await import('../../stores/viewStore');
    useMailStore.setState({ sortedEmails: mockEmails, totalEmails: 500, activeMailbox: 'INBOX' });
    useSettingsStore.setState({ emailListView: 'list', listTimelineVisible: false, viewOverrides: {} });
    useViewStore.setState({ views: [], activeViewId: null });
  });

  it('opens showing the timeline when the view saved it, even with the global default off', async () => {
    const { container } = await mount({ def: { showTimeline: true }, listTimelineVisible: false });
    expect(container.querySelector('[data-testid="timeline-toggle"]').getAttribute('aria-pressed')).toBe('true');
  });

  // The button reflects `timelineVisible`, but the scrubber itself is gated
  // on `showScrubber`, which also needs two months of rows. Two emails a
  // couple of months apart exercise that whole chain, not just the button.
  it('actually shows the month scrubber when the active view says to, with the global default off', async () => {
    const twoMonths = [
      { ...makeEmails(1)[0], uid: 1, subject: 'March', date: new Date(2024, 2, 15).toISOString() },
      { ...makeEmails(1)[0], uid: 2, subject: 'January', date: new Date(2024, 0, 5).toISOString() },
    ];
    const { container } = await mount({ def: { showTimeline: true }, listTimelineVisible: false, emails: twoMonths });
    expect(container.querySelector('.mail-list-with-timeline')).not.toBeNull();
  });

  it('opens with the timeline hidden when the view saved nothing, even with the global default on', async () => {
    const { container } = await mount({ def: {}, listTimelineVisible: true });
    expect(container.querySelector('[data-testid="timeline-toggle"]').getAttribute('aria-pressed')).toBe('false');
  });

  it('the toolbar toggle overrides only the open view, and never touches the global default', async () => {
    const { container } = await mount({ def: {}, listTimelineVisible: false });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(container.querySelector('[data-testid="timeline-toggle"]'));
    await settle();
    expect(container.querySelector('[data-testid="timeline-toggle"]').getAttribute('aria-pressed')).toBe('true');
    expect(useSettingsStore.getState().listTimelineVisible).toBe(false);
  });

  it('keeps each view\'s own choice: another view opens as saved, and the first comes back as left', async () => {
    const { container } = await mount({ def: {}, listTimelineVisible: false });
    const { useViewStore } = await import('../../stores/viewStore');
    fireEvent.click(container.querySelector('[data-testid="timeline-toggle"]'));
    await settle();
    expect(container.querySelector('[data-testid="timeline-toggle"]').getAttribute('aria-pressed')).toBe('true');

    act(() => { useViewStore.setState({
      views: [{ id: 'v1', name: 'Saved', def: {} }, { id: 'v2', name: 'Other', def: {} }],
      activeViewId: 'v2',
    }); });
    await settle();
    expect(container.querySelector('[data-testid="timeline-toggle"]').getAttribute('aria-pressed')).toBe('false');

    act(() => { useViewStore.setState({ activeViewId: 'v1' }); });
    await settle();
    expect(container.querySelector('[data-testid="timeline-toggle"]').getAttribute('aria-pressed')).toBe('true');
  });

  it('the toolbar toggle still flips the global default when no view is open', async () => {
    const { container } = await mount({ def: null, listTimelineVisible: false });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(container.querySelector('[data-testid="timeline-toggle"]'));
    await settle();
    expect(useSettingsStore.getState().listTimelineVisible).toBe(true);
  });
});

// A saved view whose timeline spans months offers each month's attachments,
// and each year's on the first header of that year, as a download of its
// own: the view's definition narrowed to that month or year.
describe('a view\'s timeline downloads a month or a year', () => {
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  const email = (uid, y, m) => ({ ...makeEmails(1)[0], uid, subject: `Email ${uid}`, date: new Date(y, m - 1, 15).toISOString() });
  const THREE_MONTHS = [email(1, 2025, 2), email(2, 2025, 1), email(3, 2024, 12)];
  const sec = (y, m) => Math.floor(new Date(y, m - 1, 1).getTime() / 1000);
  let exportAttachments;
  let realExport;

  const mount = async ({ def = { showTimeline: true }, emails = THREE_MONTHS } = {}) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useViewStore } = await import('../../stores/viewStore');
    useMailStore.setState({
      sortedEmails: emails, totalEmails: emails.length,
      activeMailbox: 'INBOX', activeAccountId: 'acc1',
      unreadOnly: false, selectedEmailIds: new Set(), selectedThread: null,
    });
    useSettingsStore.setState({
      emailListView: 'list', emailListGrouping: 'chronological', explorerPaths: {}, listTimelineVisible: true, viewOverrides: {},
    });
    realExport = useViewStore.getState().exportAttachments;
    exportAttachments = vi.fn(async () => ({ dir: '/picked/x', files: 2, skipped: 0 }));
    useViewStore.setState({ views: def ? [{ id: 'v1', name: 'Saved', def }] : [], activeViewId: def ? 'v1' : null, exportAttachments });
    const { EmailList } = await import('../EmailList.jsx');
    const utils = render(React.createElement(EmailList.type));
    await settle();
    return utils;
  };
  // The inline headers only: the pinned band repeats the top month's buttons.
  const inHeaders = (container, testid) => [...container.querySelectorAll(`[data-testid="list-month-header"] [data-testid="${testid}"]`)];

  beforeEach(() => {
    window.__TAURI__ = { core: { invoke: vi.fn(async (cmd) => (cmd === 'plugin:dialog|open' ? '/picked' : null)) } };
  });

  afterEach(async () => {
    cleanup();
    delete window.__TAURI__;
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useViewStore } = await import('../../stores/viewStore');
    useMailStore.setState({ sortedEmails: mockEmails, totalEmails: 500, activeMailbox: 'INBOX' });
    useSettingsStore.setState({ emailListView: 'list', listTimelineVisible: false, viewOverrides: {} });
    useViewStore.setState({ views: [], activeViewId: null, exportAttachments: realExport });
  });

  it('puts a month button on every month and a year button on the first month of each year', async () => {
    const { container } = await mount();
    expect(inHeaders(container, 'view-month-download')).toHaveLength(3);
    const years = inHeaders(container, 'view-year-download');
    expect(years).toHaveLength(2);
    // February 2025 opens 2025; December 2024 opens 2024.
    expect(years.map(b => b.closest('[data-testid="list-month-header"]').textContent)).toEqual([
      expect.stringContaining('2025-2'), expect.stringContaining('2024-12'),
    ]);
  });

  it('offers nothing for a view whose rows sit in one month', async () => {
    const { container } = await mount({ emails: [email(1, 2025, 2), email(2, 2025, 2)] });
    expect(container.querySelector('[data-testid="view-month-download"]')).toBeNull();
    expect(container.querySelector('[data-testid="view-year-download"]')).toBeNull();
  });

  // A mailbox has no definition the daemon could narrow.
  it('offers nothing in a mailbox, only in a saved view', async () => {
    const { container } = await mount({ def: null });
    expect(container.querySelector('[data-testid="list-month-header"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="view-month-download"]')).toBeNull();
  });

  it('starts the month band under a pinned reminder, not over it', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useFollowUpStore } = await import('../../stores/followUpStore');
    const { accounts } = useMailStore.getState();
    const { rows } = useFollowUpStore.getState();
    useMailStore.setState({ accounts: [{ id: 'acc1', email: 'me@x.test' }] });
    useFollowUpStore.setState({ rows: [{ id: 'f1', accountId: 'acc1', state: 'due', remindAt: 1, sentMailbox: 'Sent', sentUid: 7, subject: 'Quote?' }] });
    try {
      const { container } = await mount({ def: null });
      const pin = container.querySelector('[data-testid="follow-up-pinned"]');
      // The timeline covers the whole of the box it sits in.
      const overlay = container.querySelector('.pointer-events-none.absolute.inset-0.z-10');
      expect(pin).not.toBeNull();
      expect(overlay.parentElement.contains(pin)).toBe(false);
      expect(overlay.parentElement.contains(container.querySelector('[data-testid="list-month-header"]'))).toBe(true);
    } finally {
      useMailStore.setState({ accounts });
      useFollowUpStore.setState({ rows });
    }
  });

  it('downloads one month through the view, narrowed to that month, into the picked folder', async () => {
    const { container } = await mount();
    fireEvent.click(inHeaders(container, 'view-month-download')[1]);
    await settle();
    expect(window.__TAURI__.core.invoke).toHaveBeenCalledWith('plugin:dialog|open', expect.objectContaining({
      options: expect.objectContaining({ directory: true }),
    }));
    expect(exportAttachments).toHaveBeenCalledTimes(1);
    const [def, destDir] = exportAttachments.mock.calls[0];
    expect(def).toMatchObject({ showTimeline: true, range: null, withinDays: null, dateFrom: sec(2025, 1), dateTo: sec(2025, 2) - 1 });
    expect(destDir).toBe('/picked/Saved - 2025-1');
    // The picked folder itself, for the shell to hold access to during the job.
    expect(exportAttachments.mock.calls[0][2]).toBe('/picked');
  });

  it('downloads a whole year from the year button', async () => {
    const { container } = await mount();
    fireEvent.click(inHeaders(container, 'view-year-download')[1]);
    await settle();
    const [def, destDir] = exportAttachments.mock.calls[0];
    expect(def).toMatchObject({ dateFrom: sec(2024, 1), dateTo: sec(2025, 1) - 1 });
    expect(destDir).toBe('/picked/Saved - 2024');
  });

  it('saves nothing when the folder picker is cancelled', async () => {
    const { container } = await mount();
    window.__TAURI__.core.invoke.mockResolvedValue(null);
    fireEvent.click(inHeaders(container, 'view-month-download')[0]);
    await settle();
    expect(exportAttachments).not.toHaveBeenCalled();
  });

  it('locks every timeline button while one save runs, and says where it went', async () => {
    const { container } = await mount();
    let finish;
    exportAttachments.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(inHeaders(container, 'view-month-download')[0]);
    await settle();
    expect(inHeaders(container, 'view-month-download').every(b => b.disabled)).toBe(true);
    expect(inHeaders(container, 'view-year-download').every(b => b.disabled)).toBe(true);
    await act(async () => { finish({ dir: '/picked/Saved - 2025-2', files: 3, skipped: 0 }); });
    await settle();
    expect(container.textContent).toContain('Saved to Saved - 2025-2');
    // The pinned band repeats it pointer-only: one Show in Folder to find,
    // and the band's copy is out of the tab order.
    expect(container.querySelectorAll('[data-testid="attachment-export-show-folder"]')).toHaveLength(1);
    const copies = [...container.querySelectorAll('button[aria-label="Show in Folder"]')];
    expect(copies.filter(b => b.getAttribute('tabindex') === '-1')).toHaveLength(copies.length - 1);
    expect(inHeaders(container, 'view-year-download').every(b => !b.disabled)).toBe(true);
  });

  // Messages the vault never stored are not "no attachments".
  it('counts the messages it could not read instead of saying there was nothing', async () => {
    const { container } = await mount();
    exportAttachments.mockResolvedValue({ dir: '/picked/x', files: 0, skipped: 2 });
    fireEvent.click(inHeaders(container, 'view-month-download')[2]);
    await settle();
    expect(container.textContent).toContain('2 messages are not in the vault');
    expect(container.textContent).not.toContain('No attachments in');
  });

  // Another view with the same months must not show this view's save.
  it('keeps a save to the view it was started in', async () => {
    const { container } = await mount();
    const { useViewStore } = await import('../../stores/viewStore');
    fireEvent.click(inHeaders(container, 'view-month-download')[0]);
    await settle();
    expect(container.textContent).toContain('Saved to x');
    act(() => { useViewStore.setState({
      views: [{ id: 'v1', name: 'Saved', def: { showTimeline: true } }, { id: 'v2', name: 'Other', def: { showTimeline: true } }],
      activeViewId: 'v2',
    }); });
    await settle();
    expect(container.textContent).not.toContain('Saved to x');
    expect(inHeaders(container, 'view-month-download')).toHaveLength(3);
  });

  it('says a month had nothing to save', async () => {
    const { container } = await mount();
    exportAttachments.mockResolvedValue({ dir: '/picked/x', files: 0, skipped: 0 });
    fireEvent.click(inHeaders(container, 'view-month-download')[2]);
    await settle();
    expect(container.textContent).toContain('No attachments in 2024-12');
  });
});

describe('shift-click range selection', () => {
  const ten = Array.from({ length: 10 }, (_, i) => ({
    uid: i + 1,
    subject: `Email ${i + 1}`,
    from: [{ address: `sender${i}@test.com`, name: `Sender ${i}` }],
    to: [{ address: 'me@test.com' }],
    date: new Date(2024, 0, 1, 0, 0, i).toISOString(),
    flags: ['\\Seen'],
    source: 'server',
    snippet: 'test snippet',
    has_attachments: false,
    isArchived: false,
  }));

  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({ sortedEmails: mockEmails, totalEmails: 500, selectedEmailId: null, setEmailsSelected: vi.fn() });
  });

  const setup = async (state = {}) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const setEmailsSelected = vi.fn();
    useMailStore.setState({ sortedEmails: ten, totalEmails: 10, setEmailsSelected, ...state });
    const { EmailList } = await import('../EmailList.jsx');
    render(React.createElement(EmailList));
    // The flat test list draws in store order: the boxes run uid 1, 2, 3, ...
    return { boxes: screen.getAllByLabelText('Select message'), setEmailsSelected };
  };
  const uids = call => call[0].map(e => e.uid);

  it('ticks every row from the last ticked box to the shift-clicked one', async () => {
    const { boxes, setEmailsSelected } = await setup();
    fireEvent.click(boxes[1]);
    expect(uids(setEmailsSelected.mock.calls[0])).toEqual([2]);
    fireEvent.click(boxes[5], { shiftKey: true });
    expect(uids(setEmailsSelected.mock.calls[1])).toEqual([2, 3, 4, 5, 6]);
    expect(setEmailsSelected.mock.calls[1][1]).toBe(true);
  });

  it('ticks upward too', async () => {
    const { boxes, setEmailsSelected } = await setup();
    fireEvent.click(boxes[6]);
    fireEvent.click(boxes[2], { shiftKey: true });
    expect(uids(setEmailsSelected.mock.calls[1])).toEqual([3, 4, 5, 6, 7]);
  });

  it('with no box ticked yet, ranges from the open message', async () => {
    const { boxes, setEmailsSelected } = await setup({ selectedEmailId: 'acc1:INBOX:1' });
    fireEvent.click(boxes[3], { shiftKey: true });
    expect(uids(setEmailsSelected.mock.calls[0])).toEqual([1, 2, 3, 4]);
  });

  it('a plain click still ticks just its own row', async () => {
    const { boxes, setEmailsSelected } = await setup();
    fireEvent.click(boxes[1]);
    fireEvent.click(boxes[4]);
    expect(uids(setEmailsSelected.mock.calls[1])).toEqual([5]);
  });
});

describe('rows that join the list fade in', () => {
  const mail = (uid) => ({
    uid, subject: `Fresh ${uid}!`, from: [{ address: `s${uid}@test.com`, name: `S ${uid}` }], to: [{ address: 'me@test.com' }],
    date: new Date(2024, 0, 1, 0, 0, uid).toISOString(), flags: ['\\Seen'], source: 'server', snippet: '', has_attachments: false, isArchived: false,
  });
  const list = (...uids) => uids.map(mail);

  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({ sortedEmails: mockEmails, totalEmails: 500 });
  });

  const paint = async (uids, rerender) => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({ sortedEmails: list(...uids), totalEmails: uids.length });
    const { EmailList } = await import('../EmailList.jsx');
    // EmailList is memo'd and takes no props: a changing throwaway prop is
    // what re-renders it the way a store write does in the app.
    const el = React.createElement(EmailList, { 'data-render': uids.join(',') });
    const out = rerender ? (rerender(el), null) : render(el);
    await act(async () => {});
    return out;
  };
  const appearing = (container) => [...container.querySelectorAll('.row-appear')].map(el => el.textContent.match(/Fresh (\d+)!/)?.[1]);

  it('marks only the rows that arrived, never the first paint', async () => {
    const { container, rerender } = await paint([1, 2, 3]);
    expect(appearing(container)).toEqual([]);
    await paint([1, 2, 3, 4, 5], rerender);
    expect(appearing(container).sort()).toEqual(['4', '5']);
  });

  it('a list replaced wholesale does not animate', async () => {
    const { container, rerender } = await paint([1, 2, 3]);
    await paint([7, 8, 9], rerender);
    expect(appearing(container)).toEqual([]);
  });

  it('counts nothing while the first rows are on their way', async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({ loading: true });
    const { rerender } = await paint([]);
    expect(screen.queryByTestId('email-list-skeleton')).not.toBeNull();
    expect(screen.getByTestId('email-list-count').textContent).toBe('');
    useMailStore.setState({ loading: false });
    rerender(React.createElement((await import('../EmailList.jsx')).EmailList, { 'data-render': 'done' }));
    await act(async () => {});
    expect(screen.queryByTestId('email-list-skeleton')).toBeNull();
    expect(screen.getByTestId('email-list-count').textContent).not.toBe('');
  });

  it('rows arriving into an empty list (after the skeleton) fade in', async () => {
    const { container, rerender } = await paint([]);
    await paint([1, 2], rerender);
    expect(appearing(container).sort()).toEqual(['1', '2']);
  });
});

// "Hide view mail": a toolbar switch for the setting, and the header total
// that leaves out what the switch hides. The rows are filtered upstream
// (rowVisibility); the count is the server's total less what the daemon says
// the saved views hold, and never fewer than the rows on screen.
describe('the hide view mail toggle', () => {
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  const toggle = container => container.querySelector('[data-testid="hide-view-mail-toggle"]');
  const count = () => screen.getByTestId('email-list-count').textContent;

  const mount = async ({
    views = [{ id: 'v1', name: 'Saved', def: {} }], activeViewId = null, hideViewMail = false, hideViewMailViews = ['v1'], hideViewMailByMailbox = {},
    hideViewMailByAccount = {}, pickerMembers = null, accounts = [{ id: 'acc1', email: 'me@test.com' }],
    totalEmails = 2, sortedEmails = makeEmails(2), emails, activeMailbox = 'INBOX', mailboxScope = null,
    unifiedInbox = false, hiddenByMailbox = null, keys = null,
  } = {}) => {
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useViewStore } = await import('../../stores/viewStore');
    const { useViewHideStore } = await import('../../stores/viewHideStore');
    useMailStore.setState({
      sortedEmails, totalEmails, emails: emails ?? sortedEmails, activeMailbox, activeAccountId: 'acc1', mailboxScope, unifiedInbox, accounts,
      unreadOnly: false, selectedEmailIds: new Set(), selectedThread: null,
    });
    useSettingsStore.setState({ emailListView: 'list', emailListGrouping: 'chronological', viewOverrides: {}, hideViewMail, hideViewMailViews, hideViewMailByMailbox, hideViewMailByAccount });
    useViewStore.setState({ views, activeViewId, loadPickerMembers: vi.fn(async () => pickerMembers) });
    useViewHideStore.setState({ keys, hiddenByMailbox, unreadByMailbox: null });
    const { EmailList } = await import('../EmailList.jsx');
    const utils = render(React.createElement(EmailList.type));
    await settle();
    return utils;
  };

  afterEach(async () => {
    cleanup();
    const { useMailStore } = await import('../../stores/mailStore');
    const { useSettingsStore } = await import('../../stores/settingsStore');
    const { useViewStore } = await import('../../stores/viewStore');
    const { useViewHideStore } = await import('../../stores/viewHideStore');
    useMailStore.setState({ sortedEmails: mockEmails, totalEmails: 500, emails: undefined, activeMailbox: 'INBOX', mailboxScope: null, unifiedInbox: false, accounts: [{ id: 'acc1', email: 'me@test.com' }] });
    useSettingsStore.setState({ emailListView: 'list', hideViewMail: false, hideViewMailViews: null, hideViewMailByMailbox: {}, hideViewMailByAccount: {}, viewOverrides: {} });
    useSettingsStore.getState().setHideViewMailForAccount.mockClear();
    useSettingsStore.getState().setHideViewMail.mockClear();
    useSettingsStore.getState().setHideViewMailViews.mockClear();
    useSettingsStore.getState().setHideViewMailForMailbox.mockClear();
    useViewStore.setState({ views: [], activeViewId: null, loading: false, pickerMembers: null });
    useViewHideStore.setState({ keys: null, hiddenByMailbox: null, unreadByMailbox: null });
  });

  it('turns the setting on and off, and says which it is', async () => {
    const { container } = await mount();
    const { useSettingsStore } = await import('../../stores/settingsStore');
    expect(toggle(container).getAttribute('aria-pressed')).toBe('false');
    expect(toggle(container).classList.contains('is-active')).toBe(false);
    // Icon-only at every width: the words are its name and its tooltip, so
    // the toolbar's labelled budget never has to fit the longest locale's.
    expect(toggle(container).querySelector('.mail-toolbar-label')).toBeNull();
    expect(toggle(container).textContent).toBe('');
    expect(toggle(container).getAttribute('aria-label')).toBe('Hide view mail');
    expect(toggle(container).getAttribute('title')).toBe('Hide mail your views already hold');
    fireEvent.click(toggle(container));
    await settle();
    expect(useSettingsStore.getState().setHideViewMail).toHaveBeenLastCalledWith(true);
    expect(toggle(container).getAttribute('aria-pressed')).toBe('true');
    expect(toggle(container).classList.contains('is-active')).toBe(true);
    expect(toggle(container).getAttribute('title')).toBe('Showing folders without mail your views hold');
    fireEvent.click(toggle(container));
    await settle();
    expect(useSettingsStore.getState().setHideViewMail).toHaveBeenLastCalledWith(false);
    expect(toggle(container).getAttribute('aria-pressed')).toBe('false');
  });

  it('sits before the list/explorer switch, which stays last', async () => {
    const { container } = await mount();
    expect(container.querySelector('[data-testid="hide-view-mail-split"]').nextElementSibling.classList.contains('mail-list-view-switch')).toBe(true);
  });

  const config = container => container.querySelector('[data-testid="hide-view-mail-config"]');
  const picks = () => [...document.querySelectorAll('[data-testid="hide-view-mail-pick"]')];
  const pick = id => picks().find(button => button.dataset.viewId === id);
  const TWO = [{ id: 'v1', name: 'Saved', def: {} }, { id: 'v2', name: 'Bills', def: {} }];

  it('never picked: one button, and it opens the picker instead of hiding', async () => {
    const { container } = await mount({ hideViewMailViews: null, views: TWO });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    expect(toggle(container)).toBeNull();
    expect(config(container).getAttribute('aria-label')).toBe('Hide view mail');
    fireEvent.click(config(container));
    await settle();
    expect(useSettingsStore.getState().setHideViewMail).not.toHaveBeenCalled();
    expect(screen.getByTestId('hide-view-mail-modal')).toBeTruthy();
    expect(picks().map(button => button.textContent)).toEqual(['Saved', 'Bills']);
    expect(picks().map(button => button.getAttribute('aria-pressed'))).toEqual(['false', 'false']);
  });

  it('OK keeps the picked views and turns the hide on; after that the button is split', async () => {
    const { container } = await mount({ hideViewMailViews: null, views: TWO });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(config(container));
    await settle();
    fireEvent.click(pick('v2'));
    expect(pick('v2').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('hide-view-mail-ok'));
    await settle();
    expect(useSettingsStore.getState().setHideViewMailViews).toHaveBeenLastCalledWith(['v2']);
    expect(useSettingsStore.getState().setHideViewMail).toHaveBeenLastCalledWith(true);
    expect(screen.queryByTestId('hide-view-mail-modal')).toBeNull();
    expect(toggle(container).getAttribute('aria-pressed')).toBe('true');
    expect(config(container)).not.toBeNull();
    expect(config(container).getAttribute('title')).toBe('Choose which views to hide');
  });

  it('Cancel changes nothing, and the picker reopens on what was saved', async () => {
    const { container } = await mount({ hideViewMailViews: ['v1'], views: TWO });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(config(container));
    await settle();
    expect(pick('v1').getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(pick('v1'));
    fireEvent.click(pick('v2'));
    fireEvent.click(screen.getByText('Cancel'));
    await settle();
    expect(useSettingsStore.getState().setHideViewMailViews).not.toHaveBeenCalled();
    fireEvent.click(config(container));
    await settle();
    expect(picks().map(button => button.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
  });

  it('OK with nothing picked turns the hide off and leaves the switch inactive', async () => {
    const { container } = await mount({ hideViewMailViews: ['v1'], hideViewMail: true, views: TWO });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(config(container));
    await settle();
    fireEvent.click(pick('v1'));
    fireEvent.click(screen.getByTestId('hide-view-mail-ok'));
    await settle();
    expect(useSettingsStore.getState().setHideViewMailViews).toHaveBeenLastCalledWith([]);
    expect(useSettingsStore.getState().setHideViewMail).toHaveBeenLastCalledWith(false);
    expect(toggle(container).disabled).toBe(true);
    expect(toggle(container).getAttribute('title')).toBe('Pick a view to hide first');
  });

  // Views made in the Settings window (or by the daemon) since this window
  // loaded its list must be pickable: opening the picker asks again.
  it('the picker asks for the views again when it opens', async () => {
    const { container } = await mount({ hideViewMailViews: null });
    const { useViewStore } = await import('../../stores/viewStore');
    const original = useViewStore.getState().loadViews;
    useViewStore.setState({ loadViews: vi.fn(async () => useViewStore.setState({ views: TWO })) });
    try {
      fireEvent.click(config(container));
      await settle();
      expect(useViewStore.getState().loadViews).toHaveBeenCalledTimes(1);
      expect(picks().map(button => button.dataset.viewId)).toEqual(['v1', 'v2']);
    } finally {
      useViewStore.setState({ loadViews: original });
    }
  });

  // A picked view that was deleted since holds nothing: it does not count.
  it('a pick of only deleted views leaves the switch inactive', async () => {
    const { container } = await mount({ hideViewMailViews: ['gone'] });
    expect(toggle(container).disabled).toBe(true);
    expect(config(container).disabled).toBe(false);
  });

  const selectAll = () => screen.getByTestId('hide-view-mail-all');
  const scopeAll = () => screen.queryByRole('radio', { name: 'All accounts' });
  const scopeAccount = () => screen.queryByRole('radio', { name: 'me@test.com' });
  const scopeFolder = () => screen.queryByRole('radio', { name: 'Only INBOX' });
  const pressed = () => picks().map(button => button.getAttribute('aria-pressed'));

  it('Select all picks every view, and then clears them all', async () => {
    const { container } = await mount({ hideViewMailViews: null, views: TWO });
    fireEvent.click(config(container));
    await settle();
    expect(selectAll().textContent).toBe('Select all');
    fireEvent.click(pick('v1'));
    fireEvent.click(selectAll());
    expect(pressed()).toEqual(['true', 'true']);
    expect(selectAll().textContent).toBe('Clear all');
    fireEvent.click(selectAll());
    expect(pressed()).toEqual(['false', 'false']);
    expect(selectAll().textContent).toBe('Select all');
  });

  it('a pick for this folder alone keeps the all-folders pick and turns the hide on', async () => {
    const { container } = await mount({ hideViewMailViews: ['v1'], views: TWO });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(config(container));
    await settle();
    expect(scopeAll().getAttribute('aria-checked')).toBe('true');
    fireEvent.click(scopeFolder());
    expect(scopeFolder().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Mail any picked view holds is left out of INBOX.')).toBeTruthy();
    // A folder with no pick of its own starts on the all-folders pick.
    expect(pressed()).toEqual(['true', 'false']);
    fireEvent.click(pick('v1'));
    fireEvent.click(pick('v2'));
    fireEvent.click(screen.getByTestId('hide-view-mail-ok'));
    await settle();
    expect(useSettingsStore.getState().setHideViewMailForMailbox).toHaveBeenLastCalledWith('acc1', 'INBOX', ['v2']);
    expect(useSettingsStore.getState().hideViewMailViews).toEqual(['v1']);
    expect(useSettingsStore.getState().setHideViewMail).toHaveBeenLastCalledWith(true);
  });

  it('a folder with its own pick opens on it, and can go back to the all-folders pick', async () => {
    const { container } = await mount({ hideViewMailViews: ['v1'], hideViewMailByMailbox: { acc1: { INBOX: [] } }, views: TWO });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(config(container));
    await settle();
    expect(scopeFolder().getAttribute('aria-checked')).toBe('true');
    expect(pressed()).toEqual(['false', 'false']);
    fireEvent.click(screen.getByTestId('hide-view-mail-follow-default'));
    expect(pressed()).toEqual(['true', 'false']);
    fireEvent.click(screen.getByTestId('hide-view-mail-ok'));
    await settle();
    expect(useSettingsStore.getState().setHideViewMailForMailbox).toHaveBeenLastCalledWith('acc1', 'INBOX', null);
    expect(useSettingsStore.getState().hideViewMailByMailbox.acc1).toEqual({});
  });

  it('emptying one folder\'s pick leaves the hide on for the others', async () => {
    const { container } = await mount({ hideViewMailViews: ['v1'], hideViewMail: true, views: TWO });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(config(container));
    await settle();
    fireEvent.click(scopeFolder());
    fireEvent.click(pick('v1'));
    fireEvent.click(screen.getByTestId('hide-view-mail-ok'));
    await settle();
    expect(useSettingsStore.getState().setHideViewMailForMailbox).toHaveBeenLastCalledWith('acc1', 'INBOX', []);
    expect(useSettingsStore.getState().setHideViewMail).not.toHaveBeenCalledWith(false);
    expect(useSettingsStore.getState().hideViewMail).toBe(true);
  });

  it('a pick that only some folder holds still makes the switch live', async () => {
    const { container } = await mount({ hideViewMailViews: [], hideViewMailByMailbox: { acc1: { Work: ['v1'] } } });
    expect(toggle(container).disabled).toBe(false);
  });

  it('offers no folder or account pick in the unified inbox, and no folder pick over a folder branch', async () => {
    const first = await mount({ unifiedInbox: true, views: TWO });
    fireEvent.click(config(first.container));
    await settle();
    expect(scopeFolder()).toBeNull();
    expect(scopeAll()).toBeNull();
    cleanup();
    const second = await mount({ mailboxScope: { paths: ['Work', 'Work/Bills'] }, activeMailbox: 'Work', views: TWO });
    fireEvent.click(config(second.container));
    await settle();
    // A branch is one account: its account pick is on offer, a folder's is not.
    expect(screen.queryByRole('radio', { name: /^Only / })).toBeNull();
    expect(scopeAccount()).not.toBeNull();
  });

  const counts = () => picks().map(button => button.querySelector('[data-testid="hide-view-mail-pick-count"]')?.textContent ?? null);
  const summary = () => screen.queryByTestId('hide-view-mail-summary');

  it('each view shows its mail in the scope, and one with none in this folder cannot be picked there', async () => {
    const { container } = await mount({ views: TWO, pickerMembers: { v1: { acc1: { INBOX: [1, 2], Work: [7] } }, v2: { acc1: { Work: [5] } } } });
    fireEvent.click(config(container));
    await settle();
    expect(counts()).toEqual(['3', '1']);
    expect(picks().map(button => button.disabled)).toEqual([false, false]);
    fireEvent.click(scopeFolder());
    expect(counts()).toEqual(['2', '0']);
    expect(pick('v2').disabled).toBe(true);
    expect(pick('v2').getAttribute('title')).toBe('No mail from this view in INBOX');
    expect(pick('v1').disabled).toBe(false);
  });

  it('opens with the last numbers at once, and swaps in the fresh ones when they come', async () => {
    let answer;
    const { container } = await mount({ views: TWO });
    const { useViewStore } = await import('../../stores/viewStore');
    useViewStore.setState({
      pickerMembers: { v1: { acc1: { INBOX: [1] } } },
      loadPickerMembers: vi.fn(() => new Promise(resolve => { answer = resolve; })),
    });
    fireEvent.click(config(container));
    expect(counts()).toEqual(['1', '0']);
    await act(async () => { answer({ v1: { acc1: { INBOX: [1, 2] } }, v2: { acc1: { INBOX: [3] } } }); });
    expect(counts()).toEqual(['2', '1']);
  });

  it('the folder tab is off, with a note, when no view holds mail in this folder', async () => {
    const { container } = await mount({ views: TWO, pickerMembers: { v2: { acc1: { Work: [5] } } } });
    fireEvent.click(config(container));
    await settle();
    expect(scopeFolder().disabled).toBe(true);
    expect(screen.getByTestId('hide-view-mail-scope-note').textContent).toBe('No view holds mail in INBOX');
    expect(scopeAccount().disabled).toBe(false);
  });

  it('an account pick keeps the all-accounts pick, and the folder starts from it', async () => {
    const { container } = await mount({ hideViewMailViews: ['v1'], views: TWO });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    fireEvent.click(config(container));
    await settle();
    fireEvent.click(scopeAccount());
    expect(scopeAccount().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('Mail any picked view holds is left out of every folder in me@test.com.')).toBeTruthy();
    expect(pressed()).toEqual(['true', 'false']);
    fireEvent.click(pick('v1'));
    fireEvent.click(pick('v2'));
    fireEvent.click(screen.getByTestId('hide-view-mail-ok'));
    await settle();
    expect(useSettingsStore.getState().setHideViewMailForAccount).toHaveBeenLastCalledWith('acc1', ['v2']);
    expect(useSettingsStore.getState().hideViewMailViews).toEqual(['v1']);
    expect(useSettingsStore.getState().setHideViewMail).toHaveBeenLastCalledWith(true);

    fireEvent.click(config(container));
    await settle();
    expect(scopeAccount().getAttribute('aria-checked')).toBe('true');
    expect(pressed()).toEqual(['false', 'true']);
    fireEvent.click(scopeFolder());
    expect(pressed()).toEqual(['false', 'true']);
    fireEvent.click(scopeAccount());
    fireEvent.click(screen.getByTestId('hide-view-mail-follow-default'));
    expect(pressed()).toEqual(['true', 'false']);
    fireEvent.click(screen.getByTestId('hide-view-mail-ok'));
    await settle();
    expect(useSettingsStore.getState().setHideViewMailForAccount).toHaveBeenLastCalledWith('acc1', null);
  });

  it('says which accounts the picks hide mail in, and how much, as you pick', async () => {
    const { container } = await mount({
      views: TWO, hideViewMailViews: ['v1', 'v2'],
      accounts: [{ id: 'acc1', email: 'me@test.com' }, { id: 'acc2', email: 'two@test.com', name: 'Second' }],
      pickerMembers: { v1: { acc1: { INBOX: [1, 2], Work: [7] }, acc2: { INBOX: [9] } }, v2: { acc1: { INBOX: [2, 3] } } },
    });
    fireEvent.click(config(container));
    await settle();
    expect(summary().textContent).toBe('Hides mail in 2 accounts');
    expect(summary().getAttribute('title')).toBe('me@test.com: 4\nSecond: 1');
    // INBOX alone stops hiding v2's mail: 1, 2 and Work's 7 are left.
    fireEvent.click(scopeFolder());
    fireEvent.click(pick('v2'));
    expect(summary().getAttribute('title')).toBe('me@test.com: 3\nSecond: 1');
    fireEvent.click(scopeAll());
    fireEvent.click(selectAll());
    expect(summary().textContent).toBe('Hides mail in 1 account');
    expect(summary().getAttribute('title')).toBe('me@test.com: 2');
  });

  it('shows no summary or numbers while they are unknown', async () => {
    const { container } = await mount({ views: TWO });
    fireEvent.click(config(container));
    await settle();
    expect(summary()).toBeNull();
    expect(counts()).toEqual([null, null]);
  });

  it('is not offered inside a view', async () => {
    const { container } = await mount({ activeViewId: 'v1' });
    expect(toggle(container)).toBeNull();
  });

  // The view's row may not be loaded yet: an open view id is enough to be
  // inside one, for the button and for the header total alike.
  it('is not offered, and subtracts nothing, while a view id is open whose view is not loaded', async () => {
    const { container } = await mount({
      activeViewId: 'not-loaded', hideViewMail: true, totalEmails: 2000, hiddenByMailbox: { 'acc1|INBOX': 2 },
    });
    expect(toggle(container)).toBeNull();
    expect(count()).toBe('2 of 2,000 emails');
  });

  it('is not offered when there are no views to hold anything', async () => {
    const { container } = await mount({ views: [] });
    expect(toggle(container)).toBeNull();
  });

  it('counts a folder without the mail the views hold there', async () => {
    await mount({ hideViewMail: true, totalEmails: 2000, hiddenByMailbox: { 'acc1|INBOX': 2, 'acc1|Work': 7 } });
    expect(count()).toBe('2 of 1,998 emails');
  });

  it('counts the whole folder with the switch off, whatever the views hold', async () => {
    await mount({ hideViewMail: false, totalEmails: 2000, hiddenByMailbox: { 'acc1|INBOX': 2 } });
    expect(count()).toBe('2 of 2,000 emails');
  });

  it('subtracts nothing while the membership is unknown', async () => {
    await mount({ hideViewMail: true, totalEmails: 2000, hiddenByMailbox: null });
    expect(count()).toBe('2 of 2,000 emails');
  });

  it('never counts fewer than the rows on screen', async () => {
    await mount({ hideViewMail: true, totalEmails: 5, hiddenByMailbox: { 'acc1|INBOX': 10 } });
    expect(count()).toBe('2 emails');
  });

  it('counts a folder branch without what the views hold in each of its folders', async () => {
    await mount({
      hideViewMail: true, totalEmails: 300, activeMailbox: 'Projects',
      mailboxScope: { root: 'Projects', paths: ['Projects', 'Projects/A'] },
      hiddenByMailbox: { 'acc1|Projects': 3, 'acc1|Projects/A': 4, 'acc1|INBOX': 50 },
    });
    expect(count()).toBe('2 of 293 emails');
  });

  it('in All Inboxes, counts the loaded rows the views hold off the total', async () => {
    const row = (uid, account) => ({ ...makeEmails(1)[0], uid, subject: `u${uid}${account}`, _accountId: account, _mailbox: 'INBOX' });
    const loaded = [row(1, 'acc1'), row(2, 'acc1'), row(1, 'acc2'), row(3, 'acc2')];
    await mount({
      hideViewMail: true, totalEmails: 100, activeMailbox: 'UNIFIED',
      emails: loaded, sortedEmails: [loaded[0], loaded[3]],
      // acc1|Work|9 is held but never loaded here, so it cannot be counted off.
      keys: new Set(['acc1|INBOX|2', 'acc2|INBOX|1', 'acc1|Work|9']),
      hiddenByMailbox: { 'acc1|INBOX': 40, 'acc2|INBOX': 40 },
    });
    expect(count()).toBe('2 of 98 emails');
  });

  it('reads a unified store as spanning even when its mailbox names a folder', async () => {
    const row = (uid, account) => ({ ...makeEmails(1)[0], uid, subject: `u${uid}${account}`, _accountId: account, _mailbox: 'INBOX' });
    const loaded = [row(1, 'acc1'), row(1, 'acc2')];
    await mount({
      hideViewMail: true, totalEmails: 50, activeMailbox: 'INBOX', unifiedInbox: true,
      emails: loaded, sortedEmails: [loaded[0]],
      keys: new Set(['acc2|INBOX|1']),
      // One account's folder count must not be taken off a cross-account total.
      hiddenByMailbox: { 'acc1|INBOX': 30 },
    });
    expect(count()).toBe('1 of 49 emails');
  });

  it('calls a folder whose shown rows are all loaded complete, not "loaded"', async () => {
    await mount({ hideViewMail: true, totalEmails: 4, hiddenByMailbox: { 'acc1|INBOX': 2 } });
    expect(count()).toBe('2 emails');
    expect(screen.getByTestId('email-list-vault-share').textContent).toBe('In your vault: 0 of 2');
  });

  it('leaves a search alone: its rows are not hidden, so neither is its count', async () => {
    const { useSearchStore } = await import('../../stores/searchStore');
    Object.assign(useSearchStore.getState(), { searchActive: true, searchResults: makeEmails(2) });
    try {
      await mount({ hideViewMail: true, totalEmails: 2000, hiddenByMailbox: { 'acc1|INBOX': 2 } });
      expect(count()).toBe('2 of 2,000 emails');
    } finally {
      Object.assign(useSearchStore.getState(), { searchActive: false, searchResults: [] });
    }
  });
});

// The list used to repaint every visible row on every re-derivation: a row
// took `derivedFrom={displayEmails}`, a fresh array each time, so a flag flip
// on one message (or a sync batch landing) re-rendered all of them and the
// list read as constantly reloading. A row now repaints only when what it
// paints changed.
describe('a change to one message repaints that row only', () => {
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
  const rows = (count) =>
    Array.from({ length: count }, (_, i) => ({
      uid: i + 1,
      subject: `Email ${i + 1}`,
      from: [{ address: `sender${i}@test.com`, name: `Sender ${i}` }],
      to: [{ address: 'me@test.com' }],
      date: new Date(2024, 0, 1, 0, 0, i).toISOString(),
      flags: ['\\Seen'],
      source: 'server',
      isArchived: false,
    }));

  const mount = async (list) => {
    const { useMailStore } = await import('../../stores/mailStore');
    useMailStore.setState({
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      sortedEmails: list,
      totalEmails: list.length,
      getChatEmails: () => useMailStore.getState().sortedEmails,
    });
    const { EmailList } = await import('../EmailList.jsx');
    const view = render(React.createElement(EmailList.type));
    await settle();
    return { useMailStore, view, EmailList };
  };

  it('does not repaint its neighbours when one flag flips', async () => {
    const list = rows(5);
    const { useMailStore, view, EmailList } = await mount(list);
    stateIconRenders.length = 0;

    const next = [...list];
    next[2] = { ...list[2], flags: [] };
    useMailStore.setState({ sortedEmails: next, _flagSeq: useMailStore.getState()._flagSeq + 1 });
    view.rerender(React.createElement(EmailList.type));
    await settle();

    expect([...new Set(stateIconRenders)]).toEqual([3]);
  });

  it('repaints nothing when a re-derivation hands back the same rows', async () => {
    const list = rows(5);
    const { useMailStore, view, EmailList } = await mount(list);
    stateIconRenders.length = 0;

    useMailStore.setState({ sortedEmails: [...list] });
    view.rerender(React.createElement(EmailList.type));
    await settle();

    expect(stateIconRenders).toEqual([]);
  });

  it('paints only the row that arrived', async () => {
    const list = rows(5);
    const { useMailStore, view, EmailList } = await mount(list);
    stateIconRenders.length = 0;

    const arrived = { ...rows(6)[5], uid: 99, date: new Date(2024, 5, 1).toISOString() };
    useMailStore.setState({ sortedEmails: [arrived, ...list], totalEmails: 6 });
    view.rerender(React.createElement(EmailList.type));
    await settle();

    expect([...new Set(stateIconRenders)]).toEqual([99]);
  });
});

// A daily tip is drawn in the inbox list at the time it was delivered, among the
// mail, and sinks with it as new mail comes. It is never a row of the list: no
// selection, bulk action, swipe, keyboard delete, count or search reaches it,
// and it shows only where the notes from MailVault show (an INBOX, All inboxes).
describe('daily tips sit in the inbox list among the mail', () => {
  const H = 3600e3;
  const NOW = Date.UTC(2026, 11, 10, 12);
  // Newest first, as the store sorts them: 1h, 3h, 5h, 7h, 9h and 11h ago.
  const MAIL = Array.from({ length: 6 }, (_, i) => ({
    ...makeEmails(1)[0], uid: 100 + i, subject: `Mail ${i}`, date: new Date(NOW - (2 * i + 1) * H).toISOString(),
  }));
  const tip = (n, hoursAgo, seen = false) => ({ id: `tip:${n}`, kind: 'tip', atMs: NOW - hoursAgo * H, seen, dismissed: false });
  const KEYS = ['sortedEmails', 'totalEmails', 'hasMoreEmails', 'loadingProgress', 'activeMailbox', 'unifiedFolder', 'unifiedInbox', 'selectedEmailIds', 'selectedEmailId', 'unreadOnly'];
  let previous;
  let mail;
  let lifecycle;
  const tipRows = () => [...document.querySelectorAll('[data-testid="lifecycle-list-row"]')];
  const wrapperOf = (el) => el.closest('[data-index]');
  const emailRow = (uid) => document.querySelector(`[data-testid="email-row"][data-uid="${uid}"]`);
  const drawList = async () => {
    const { EmailList } = await import('../EmailList.jsx');
    return render(React.createElement(EmailList));
  };

  beforeEach(async () => {
    const { useMailStore } = await import('../../stores/mailStore');
    ({ useLifecycleStore: lifecycle } = await import('../../stores/lifecycleStore'));
    mail = useMailStore.getState();
    previous = Object.fromEntries(KEYS.map((key) => [key, mail[key]]));
    Object.assign(mail, {
      sortedEmails: MAIL, totalEmails: MAIL.length, hasMoreEmails: false, activeMailbox: 'INBOX', unifiedFolder: null,
      unifiedInbox: false, selectedEmailIds: new Set(), selectedEmailId: null, unreadOnly: false,
    });
    for (const fn of ['setEmailsSelected', 'selectEmail', 'deleteEmailFromServer', 'removeLocalEmail', 'saveEmailLocally']) mail[fn].mockClear();
    lifecycle.setState({ rows: [tip(1, 4)], openId: null });
  });
  afterEach(async () => {
    cleanup();
    Object.assign(mail, previous);
    lifecycle.setState({ rows: [], openId: null });
    const { useSearchStore } = await import('../../stores/searchStore');
    Object.assign(useSearchStore.getState(), { searchActive: false, searchResults: [] });
    const { useSettingsStore } = await import('../../stores/settingsStore');
    useSettingsStore.setState({ emailListGrouping: 'chronological', trackpadSwipeEnabled: undefined });
  });

  it('draws the tip at its delivery time, above the first mail older than it, and not pinned above the list', async () => {
    await drawList();
    const [row] = tipRows();
    expect(row).toBeTruthy();
    expect(wrapperOf(row).dataset.index).toBe('2');
    expect(row.compareDocumentPosition(emailRow(102)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector('[data-testid="lifecycle-pinned-row"]')).toBeNull();
    // The virtualizer gives that slot one row more; the others keep theirs.
    expect(lastVirtualizerConfig.estimateSize(2)).toBe(2 * lastVirtualizerConfig.estimateSize(1));
    expect(lastVirtualizerConfig.estimateSize(3)).toBe(lastVirtualizerConfig.estimateSize(1));
    expect(lastVirtualizerConfig.count).toBe(MAIL.length);
  });

  it('the Explorer shows no lessons, pinned or in the list: it browses mail only', async () => {
    const { useSettingsStore } = await import('../../stores/settingsStore');
    useSettingsStore.setState({ emailListView: 'explorer' });
    try {
      await drawList();
      expect(document.querySelector('[data-testid="explorer-view"]')).toBeTruthy();
      expect(document.querySelector('[data-testid="lifecycle-pinned-row"]')).toBeNull();
      expect(tipRows()).toEqual([]);
      // Browse by and Date detail sit behind the More button, not in a row of their own.
      const controls = document.querySelector('.explorer-controls');
      expect(controls.hidden).toBe(true);
      fireEvent.click(document.querySelector('[data-testid="explorer-options"]'));
      expect(controls.hidden).toBe(false);
      expect(controls.querySelector('[data-testid="explorer-grouping"]')).toBeTruthy();
    } finally {
      useSettingsStore.setState({ emailListView: 'list' });
    }
  });

  it('the lessons are one thread row at the newest one\'s time; bold while any is unread, plain once all are read', async () => {
    lifecycle.setState({ rows: [tip(2, 0.5), tip(1, 4, true)] });
    let view = await drawList();
    let rows = tipRows();
    expect(rows.map((r) => wrapperOf(r).dataset.index)).toEqual(['0']);
    expect(rows.map((r) => r.dataset.unread)).toEqual(['true']);
    expect(rows[0].querySelector('[data-testid="lifecycle-thread-count"]').textContent).toBe('2');
    view.unmount();
    lifecycle.setState({ rows: [tip(2, 0.5, true), tip(1, 4, true)] });
    view = await drawList();
    rows = tipRows();
    expect(rows.map((r) => r.dataset.unread)).toEqual(['false']);
  });

  it('a tip older than all the mail follows the list once it is all loaded, and waits while more can load', async () => {
    lifecycle.setState({ rows: [tip(1, 30)] });
    const view = await drawList();
    expect(present(document.querySelector('[data-testid="lifecycle-list-tail"] [data-testid="lifecycle-list-row"]'))).toBeTruthy();
    view.unmount();
    mail.hasMoreEmails = true;
    await drawList();
    expect(tipRows()).toHaveLength(0);
  });

  it('waits too while All inboxes is still being put on screen, and follows the list once it all is', async () => {
    lifecycle.setState({ rows: [tip(1, 30)] });
    Object.assign(mail, { activeMailbox: 'UNIFIED', unifiedFolder: 'INBOX', unifiedInbox: true, loadingProgress: { loaded: 6, total: 200 } });
    const view = await drawList();
    expect(tipRows()).toHaveLength(0);
    view.unmount();
    mail.loadingProgress = null;
    await drawList();
    expect(present(document.querySelector('[data-testid="lifecycle-list-tail"] [data-testid="lifecycle-list-row"]'))).toBeTruthy();
  });

  it('waits while mail that came into the list is not in its rows yet', async () => {
    const chat = mail.getChatEmails;
    try {
      lifecycle.setState({ rows: [tip(1, 4)] });
      mail.sortedEmails = MAIL.slice(0, 2);
      mail.getChatEmails = () => mail.sortedEmails;
      const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
      const { EmailList } = await import('../EmailList.jsx');
      const view = render(React.createElement(EmailList));
      await settle();
      expect(tipRows()).toHaveLength(1);
      expect(wrapperOf(tipRows()[0])).toBeNull();
      mail.sortedEmails = MAIL;
      view.rerender(React.createElement(EmailList, { stacked: true }));
      // The rows are still the two of before: the tip is not the oldest of the list.
      expect(tipRows()).toHaveLength(0);
      await settle();
      expect(wrapperOf(tipRows()[0]).dataset.index).toBe('2');
    } finally {
      mail.getChatEmails = chat;
    }
  });

  it('is not counted with the mail', async () => {
    const view = await drawList();
    const withTip = screen.getByTestId('email-list-count').textContent;
    view.unmount();
    lifecycle.setState({ rows: [] });
    await drawList();
    expect(screen.getByTestId('email-list-count').textContent).toBe(withTip);
  });

  it('shows in an INBOX and All inboxes only, and never in search results', async () => {
    const { useSearchStore } = await import('../../stores/searchStore');
    let view = await drawList();
    expect(tipRows()).toHaveLength(1);
    view.unmount();
    Object.assign(mail, { activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedFolder: 'INBOX' });
    view = await drawList();
    expect(tipRows()).toHaveLength(1);
    view.unmount();
    Object.assign(mail, { activeMailbox: 'Sent', unifiedInbox: false, unifiedFolder: null });
    view = await drawList();
    expect(tipRows()).toHaveLength(0);
    view.unmount();
    mail.activeMailbox = 'INBOX';
    Object.assign(useSearchStore.getState(), { searchActive: true, searchResults: MAIL });
    await drawList();
    expect(tipRows()).toHaveLength(0);
  });

  it('a click, a shift-click or a cmd-click opens the tip and selects no mail', async () => {
    await drawList();
    fireEvent.click(tipRows()[0], { shiftKey: true });
    fireEvent.click(tipRows()[0], { metaKey: true });
    fireEvent.click(tipRows()[0]);
    expect(lifecycle.getState().openId).toBe('tip:1');
    expect(mail.setEmailsSelected).not.toHaveBeenCalled();
    expect(mail.selectEmail).not.toHaveBeenCalled();
  });

  it('its Delete and the Delete key remove the lessons only', async () => {
    // A keydown on the tip either never reaches the window or reaches it marked handled, so the
    // app's delete shortcut (it skips a handled key) cannot act; LifecycleListRow.test.jsx runs the
    // real shortcut layer against it.
    const seen = [];
    const onKey = (event) => seen.push(event.defaultPrevented);
    window.addEventListener('keydown', onKey);
    try {
      lifecycle.setState({ rows: [tip(1, 4)] });
      mail.selectedEmailId = 'acc1:101';
      let view = await drawList();
      fireEvent.keyDown(tipRows()[0], { key: 'Delete' });
      // A keydown that reaches the window at all comes marked handled: the shortcut skips it.
      expect(seen.every(Boolean)).toBe(true);
      expect(lifecycle.getState().rows).toEqual([]);
      view.unmount();
      // The lessons' thread: its Delete removes every lesson in it.
      lifecycle.setState({ rows: [tip(1, 4), tip(2, 0.5)] });
      view = await drawList();
      fireEvent.keyDown(tipRows()[0], { key: 'Delete' });
      expect(lifecycle.getState().rows).toEqual([]);
      expect(tipRows()).toHaveLength(0);
      for (const fn of ['deleteEmailFromServer', 'removeLocalEmail', 'setEmailsSelected', 'selectEmail']) expect(mail[fn], fn).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', onKey);
    }
  });

  it('select all counts the mail alone, and a bulk delete of it carries no tip', async () => {
    lifecycle.setState({ rows: [tip(1, 4), tip(2, 0.5)] });
    mail.selectedEmailIds = new Set(MAIL.map((e) => e.uid));
    bulkManager.start.mockImplementation(async () => { bulkManager.operation = { status: 'complete', skipped: 0 }; });
    try {
      await drawList();
      // Every mail ticked is "all selected": the tips are not rows to tick.
      expect(screen.getByTitle('Clear selection')).toBeTruthy();
      await act(() => bulkModal.props.onConfirm({ action: 'delete', uids: MAIL.map((e) => e.uid) }));
      const [{ scope }] = bulkManager.start.mock.calls.at(-1);
      expect(scope.keys).toEqual(MAIL.map((e) => e.uid));
      expect(JSON.stringify(bulkManager.start.mock.calls)).not.toContain('tip:');
      // The tips are still there, untouched.
      expect(lifecycle.getState().rows.map((r) => r.id)).toEqual(['tip:1', 'tip:2']);
    } finally {
      bulkManager.start.mockReset();
      bulkManager.operation = null;
    }
  });

  it('a swipe over the tip moves no mail; over a mail row it does', async () => {
    const { useSettingsStore } = await import('../../stores/settingsStore');
    useSettingsStore.setState({ trackpadSwipeEnabled: true });
    vi.useFakeTimers();
    try {
      await drawList();
      const swipeOver = (el) => {
        for (let i = 0; i < 8; i++) fireEvent.wheel(el, { deltaX: -30, deltaY: 0 });
      };
      swipeOver(tipRows()[0]);
      expect(emailRow(102).closest('.virtual-row').style.transform).toBe('');
      expect(document.querySelector('[data-testid="swipe-backdrop"]')).toBeNull();
      act(() => { vi.advanceTimersByTime(1000); });
      // The control: the same swipe over a mail row moves it.
      swipeOver(emailRow(103));
      expect(emailRow(103).closest('.virtual-row').style.transform).not.toBe('');
      act(() => { vi.advanceTimersByTime(1000); });
    } finally {
      vi.useRealTimers();
    }
  });

  it('where the list has no time order (grouped by sender) the tip is pinned above it', async () => {
    const { useSettingsStore } = await import('../../stores/settingsStore');
    useSettingsStore.setState({ emailListGrouping: 'sender' });
    await drawList();
    expect(tipRows()).toHaveLength(0);
    expect(document.querySelectorAll('[data-testid="lifecycle-pinned-row"]')).toHaveLength(1);
  });
});

function present(el) {
  expect(el).toBeTruthy();
  return el;
}
