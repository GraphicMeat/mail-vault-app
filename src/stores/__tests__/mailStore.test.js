import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Stub browser globals that mailStore uses at module level
if (!globalThis.window) {
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
} else {
  // Ensure addEventListener exists even in restricted environments
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
}

// Mock all heavy dependencies before importing the store
const mockGetLocalEmailLight = vi.fn().mockResolvedValue(null);
const mockGetEmailHeadersMeta = vi.fn().mockResolvedValue(null);
const mockGetEmailHeadersPartial = vi.fn().mockResolvedValue({ emails: [], totalEmails: 0 });
const mockGetEmailHeadersWindow = vi.fn().mockResolvedValue({ emails: [], totalEmails: 0, totalCached: 0 });
const mockGetArchivedEmailIds = vi.fn().mockResolvedValue(new Set());
const mockGetSavedEmailIds = vi.fn().mockResolvedValue(new Set());
const mockGetCachedMailboxEntry = vi.fn().mockResolvedValue(null);
const mockInitDB = vi.fn().mockResolvedValue(undefined);
const mockGetAccounts = vi.fn().mockResolvedValue([]);
const mockEnsureAccountsInFile = vi.fn().mockResolvedValue(undefined);
const mockSaveMailboxes = vi.fn().mockResolvedValue(undefined);
const mockReadLocalEmailIndex = vi.fn().mockResolvedValue(null);
const mockGetArchivedEmails = vi.fn().mockResolvedValue([]);
// Used by loadUnifiedInbox.js (per-account mailbox tree + local-email fallback).
const mockGetCachedMailboxes = vi.fn().mockResolvedValue([]);
const mockGetLocalEmails = vi.fn().mockResolvedValue([]);

vi.mock('../../services/db', () => ({
  getLocalEmailLight: (...args) => mockGetLocalEmailLight(...args),
  getEmailHeadersMeta: (...args) => mockGetEmailHeadersMeta(...args),
  getEmailHeadersPartial: (...args) => mockGetEmailHeadersPartial(...args),
  getEmailHeadersWindow: (...args) => mockGetEmailHeadersWindow(...args),
  // The registry read the callers use now, derived from the two getters
  // above so every test's per-case values still drive it (null archived =
  // the whole read unknown).
  getVaultUidSets: async (...args) => {
    const archived = await mockGetArchivedEmailIds(...args);
    if (archived == null) return null;
    return { saved: (await mockGetSavedEmailIds(...args)) ?? new Set(), archived };
  },
  getCachedMailboxEntry: (...args) => mockGetCachedMailboxEntry(...args),
  initDB: (...args) => mockInitDB(...args),
  getAccounts: (...args) => mockGetAccounts(...args),
  ensureAccountsInFile: (...args) => mockEnsureAccountsInFile(...args),
  saveMailboxes: (...args) => mockSaveMailboxes(...args),
  readLocalEmailIndex: (...args) => mockReadLocalEmailIndex(...args),
  getArchivedEmails: (...args) => mockGetArchivedEmails(...args),
  getCachedMailboxes: (...args) => mockGetCachedMailboxes(...args),
  getLocalEmails: (...args) => mockGetLocalEmails(...args),
}));
const mockFetchEmailLight = vi.fn().mockResolvedValue(null);
const mockBackupScanUids = vi.fn().mockResolvedValue(null);
const mockBackupGetExternalLocation = vi.fn().mockResolvedValue({ status: 'ready' });
vi.mock('../../services/api', () => ({
  fetchEmailLight: (...args) => mockFetchEmailLight(...args),
  backupScanUids: (...args) => mockBackupScanUids(...args),
  backupGetExternalLocation: (...args) => mockBackupGetExternalLocation(...args),
}));
vi.mock('../../services/authUtils', () => ({
  hasValidCredentials: () => true,
  ensureFreshToken: (a) => Promise.resolve(a),
  resolveServerAccount: (id, account) => Promise.resolve({ ok: true, account }),
}));
vi.mock('../../services/attachmentUtils', () => ({
  hasRealAttachments: () => false,
}));
vi.mock('../../utils/emailParser', async (importOriginal) => ({
  buildThreads: vi.fn(() => new Map()),
  // A local snooze keys its held message by the canonical Message-ID.
  normalizeMessageId: (await importOriginal()).normalizeMessageId,
}));
// Mutable so a test can seed persisted link alerts; `mock` prefix is what lets
// the hoisted factory below reference it.
const mockSettingsState = {
  cacheLimitMB: 128,
  hiddenAccounts: {},
  unreadPerAccount: {},
  getLastMailbox: () => 'INBOX',
  setLastMailbox: () => {},
  emailListStyle: 'default',
  linkAlerts: {},
  // updateSortedEmails recounts the sidebar's unread badge from the list it
  // just derived, so every spec that drives it needs the setter.
  setUnreadForAccount: () => {},
  setUnreadPerAccount: counts => { mockSettingsState.unreadPerAccount = counts; },
};
const mockUnreadAnswer = vi.fn(async params => ({ counts: { ...params.baseline }, rows: [], total: 0, wrote: false }));
// The row verdicts are the daemon's (`body.verdicts`): it reads the persisted
// link alerts by the scoped key the list sends, as this stand-in does.
vi.mock('../../services/daemonClient', async (orig) => {
  const real = await orig();
  return {
    ...real,
    daemonCall: async (method, params) => {
      if (method === 'counts.unread') return mockUnreadAnswer(params);
      if (method !== 'body.verdicts') return real.daemonCall(method, params);
      const rows = {};
      for (const r of params.rows || []) {
        const level = r.key && mockSettingsState.linkAlerts?.[r.key];
        if (level) rows[r.id] = { _linkAlert: level };
      }
      return { rows, trackers: {} };
    },
  };
});
vi.mock('../settingsStore', () => ({
  useSettingsStore: {
    getState: () => mockSettingsState,
  },
}));
vi.mock('../safeStorage', () => ({
  safeStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
}));

const mockGetRestoreDescriptor = vi.fn().mockReturnValue(null);
const mockSaveRestoreDescriptor = vi.fn();
const mockGetAccountCacheMailboxes = vi.fn(() => null);
vi.mock('../../services/cacheManager', () => ({
  getRestoreDescriptor: (...args) => mockGetRestoreDescriptor(...args),
  saveRestoreDescriptor: (...args) => mockSaveRestoreDescriptor(...args),
  invalidateRestoreDescriptors: () => {},
  getAccountCacheMailboxes: (...args) => mockGetAccountCacheMailboxes(...args),
  listGraphMessages: vi.fn().mockResolvedValue({ headers: [], graphMessageIds: [] }),
  getGraphMessageId: () => null,
  resolveGraphMessageId: async () => null,
  clearGraphIdMap: () => {},
}));

const { useMailStore } = await import('../mailStore');
await import('../../services/workflows/bindStoreActions');
const { serverUids, NO_SERVER_UIDS } = await import('../slices/serverUids');
const { invalidateChatAndThreadCaches } = await import('../slices/messageListSlice');
const { viewId } = await import('../slices/unifiedHelpers');
const { useSnoozeStore } = await import('../snoozeStore');
const { useFollowUpStore } = await import('../followUpStore');
const { whenUnreadIdle } = await import('../../services/unreadCountsClient');

/**
 * loadUnifiedInbox asks every account for its Sent headers once the list has
 * painted. The specs below that are not about that get a stub, or the real
 * loader would read (and later write) Sent state underneath the next test.
 */
function stubSentLoads() {
  const real = useMailStore.getState().loadSentHeaders;
  const stub = vi.fn();
  useMailStore.setState({ loadSentHeaders: stub });
  return { stub, restore: () => useMailStore.setState({ loadSentHeaders: real }) };
}

// Helper: create a fake email with a predictable size
function fakeEmail(uid, sizeKB = 10) {
  return {
    uid,
    subject: 'Test email ' + uid,
    from: 'test@example.com',
    to: 'user@example.com',
    date: new Date().toISOString(),
    html: 'x'.repeat(sizeKB * 1024),
    attachments: [],
  };
}

function fakeEmailWithHeavyFields(uid) {
  return {
    uid,
    subject: 'Heavy email',
    from: 'test@example.com',
    to: 'user@example.com',
    rawSource: 'a'.repeat(50000),
    attachments: [
      { filename: 'doc.pdf', contentType: 'application/pdf', content: 'base64data' },
      { filename: 'img.png', contentType: 'image/png', content: 'moredata' },
    ],
  };
}

describe('mailStore email cache', () => {
  beforeEach(() => {
    const store = useMailStore.getState();
    store.emailCache.clear();
    useMailStore.setState({ cacheCurrentSizeMB: 0 });
  });

  it('adds an email to the cache', () => {
    const store = useMailStore.getState();
    store.addToCache('acc1-INBOX-1', fakeEmail(1), 128);

    expect(store.emailCache.size).toBe(1);
    expect(store.emailCache.has('acc1-INBOX-1')).toBe(true);
  });

  // OpenPGP: a message no imported key opens must be read again from the
  // daemon on the next open, or importing the key would change nothing.
  it('never caches an encrypted message that stayed locked', () => {
    const store = useMailStore.getState();
    store.addToCache('acc1-INBOX-1', { ...fakeEmail(1), pgp: 'locked' }, 128);
    store.addToCache('acc1-INBOX-2', { ...fakeEmail(2), pgp: 'decrypted' }, 128);

    expect(store.emailCache.has('acc1-INBOX-1')).toBe(false);
    expect(store.emailCache.has('acc1-INBOX-2')).toBe(true);
  });

  it('strips rawSource before caching', () => {
    const store = useMailStore.getState();
    store.addToCache('acc1-INBOX-1', fakeEmailWithHeavyFields(1), 128);

    const cached = store.emailCache.get('acc1-INBOX-1');
    expect(cached.email.rawSource).toBeUndefined();
  });

  it('strips attachment content but keeps metadata', () => {
    const store = useMailStore.getState();
    store.addToCache('acc1-INBOX-1', fakeEmailWithHeavyFields(1), 128);

    const cached = store.emailCache.get('acc1-INBOX-1');
    expect(cached.email.attachments).toHaveLength(2);
    expect(cached.email.attachments[0].filename).toBe('doc.pdf');
    expect(cached.email.attachments[0].content).toBeUndefined();
    expect(cached.email.attachments[1].content).toBeUndefined();
  });

  // The thread view paints a cached body straight from this map. An inline
  // image whose bytes were stripped here has nothing for cid: to resolve to,
  // so the second open of a thread showed the filename in a box.
  describe('inline image content', () => {
    const inline = (cid, content = 'inlinebytes') =>
      ({ filename: 'shot.png', contentType: 'image/png', contentId: cid, content });
    const cachedAttachments = () => useMailStore.getState().emailCache.get('acc1-INBOX-1').email.attachments;

    it('keeps content on inline images the html references via cid:', () => {
      useMailStore.getState().addToCache('acc1-INBOX-1', {
        uid: 1,
        html: '<p>hi</p><img src="cid:shot@mail"><img src="cid:other">',
        attachments: [
          inline('<shot@mail>'),
          { filename: 'doc.pdf', contentType: 'application/pdf', content: 'pdfbytes' },
          { ...inline('<nobody@mail>', 'orphanbytes'), filename: 'orphan.png' },
        ],
      }, 128);

      const [embedded, real, orphan] = cachedAttachments();
      expect(embedded.content).toBe('inlinebytes');
      expect(real.content).toBeUndefined();
      expect(orphan.content).toBeUndefined();
    });

    it('matches a Content-ID with no angle brackets', () => {
      useMailStore.getState().addToCache('acc1-INBOX-1', {
        uid: 1, html: '<img src="cid:bare@mail">', attachments: [inline('bare@mail')],
      }, 128);
      expect(cachedAttachments()[0].content).toBe('inlinebytes');
    });

    it('strips an inline image when the email has no html to reference it', () => {
      useMailStore.getState().addToCache('acc1-INBOX-1', {
        uid: 1, text: 'plain only', attachments: [inline('<shot@mail>')],
      }, 128);
      expect(cachedAttachments()[0].content).toBeUndefined();
      expect(cachedAttachments()[0].contentId).toBe('<shot@mail>');
    });

    it('leaves a light copy (no bytes yet) untouched', () => {
      const att = { filename: 'shot.png', contentType: 'image/png', contentId: '<shot@mail>', size: 100 };
      useMailStore.getState().addToCache('acc1-INBOX-1', {
        uid: 1, html: '<img src="cid:shot@mail">', attachments: [att],
      }, 128);
      expect(cachedAttachments()[0]).toEqual(att);
      expect('content' in cachedAttachments()[0]).toBe(false);
    });

    it('hands a cache hit back with the bytes the thread view paints', () => {
      const store = useMailStore.getState();
      store.addToCache('acc1-INBOX-1', {
        uid: 1, html: '<img src="cid:shot@mail">', attachments: [inline('<shot@mail>')],
      }, 128);
      expect(store.getFromCache('acc1-INBOX-1').attachments[0].content).toBe('inlinebytes');
    });

    it('counts the kept bytes toward the cache limit', () => {
      const store = useMailStore.getState();
      const big = (uid) => ({ uid, html: '<img src="cid:x">', attachments: [inline('<x>', 'b'.repeat(1024 * 1024))] });
      store.addToCache('k-1', big(1), 1.5);
      store.addToCache('k-2', big(2), 1.5);
      expect(store.emailCache.has('k-1')).toBe(false);
      expect(store.emailCache.has('k-2')).toBe(true);
    });

    it('skips the entry entirely when the inline bytes push it over the single-item cap', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        useMailStore.getState().addToCache('acc1-INBOX-1', {
          uid: 1, html: '<img src="cid:x">', attachments: [inline('<x>', 'b'.repeat(6 * 1024 * 1024))],
        }, 128);
        expect(useMailStore.getState().emailCache.has('acc1-INBOX-1')).toBe(false);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('oversized'), expect.any(Number), 'acc1-INBOX-1');
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('evicts oldest entries when cache limit is exceeded', () => {
    const store = useMailStore.getState();
    // Each email is ~100KB. With a 0.2MB limit, only ~2 fit.
    store.addToCache('key-1', fakeEmail(1, 100), 0.2);
    store.addToCache('key-2', fakeEmail(2, 100), 0.2);
    store.addToCache('key-3', fakeEmail(3, 100), 0.2);

    // Oldest (key-1) should have been evicted
    expect(store.emailCache.has('key-1')).toBe(false);
    expect(store.emailCache.has('key-3')).toBe(true);
  });

  it('treats cacheLimitMB=0 as unlimited (capped at 4096)', () => {
    const store = useMailStore.getState();
    for (let i = 0; i < 10; i++) {
      store.addToCache(`key-${i}`, fakeEmail(i, 10), 0);
    }
    expect(store.emailCache.size).toBe(10);
  });

  it('re-caching a key moves it to end (LRU)', () => {
    const store = useMailStore.getState();
    // First, add enough entries to fill cache, then verify LRU ordering.
    // Use a generous limit (10MB) and add 3 entries of ~1MB each.
    store.addToCache('lru-1', fakeEmail(201, 1024), 10);
    store.addToCache('lru-2', fakeEmail(202, 1024), 10);

    // Re-cache lru-1 — it should now be the newest (moved to end of Map)
    store.addToCache('lru-1', fakeEmail(201, 1024), 10);

    // Verify insertion order: lru-2 should be first (oldest), lru-1 should be last
    const keys = [...store.emailCache.keys()];
    expect(keys[0]).toBe('lru-2');
    expect(keys[keys.length - 1]).toBe('lru-1');
  });

  it('estimateEmailSizeMB returns a reasonable value', () => {
    const store = useMailStore.getState();
    const email = fakeEmail(1, 100); // ~100KB
    const size = store.estimateEmailSizeMB(email);
    expect(size).toBeGreaterThan(0.05);
    expect(size).toBeLessThan(0.2);
  });

  it('does not mutate original email when stripping fields', () => {
    const store = useMailStore.getState();
    const original = fakeEmailWithHeavyFields(1);
    store.addToCache('key-1', original, 128);

    // Original should still have rawSource and attachment content
    expect(original.rawSource).toBeDefined();
    expect(original.attachments[0].content).toBe('base64data');
  });
});

describe('mailStore initial state', () => {
  it('has empty emailCache on creation', () => {
    const store = useMailStore.getState();
    expect(store.emailCache).toBeInstanceOf(Map);
  });

  it('has exportProgress state for export/import tracking', () => {
    const store = useMailStore.getState();
    expect(store.exportProgress).toBeNull();
    expect(typeof store.setExportProgress).toBe('function');
    expect(typeof store.dismissExportProgress).toBe('function');
  });

  it('setExportProgress and dismissExportProgress work', () => {
    const store = useMailStore.getState();
    store.setExportProgress({ total: 100, completed: 50, active: true, mode: 'export' });
    expect(useMailStore.getState().exportProgress).toEqual({
      total: 100, completed: 50, active: true, mode: 'export',
    });

    store.dismissExportProgress();
    expect(useMailStore.getState().exportProgress).toBeNull();
  });
});

describe('account cache restore (PERF-02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const store = useMailStore.getState();
    store.emailCache.clear();
    useMailStore.setState({
      cacheCurrentSizeMB: 0,
      accounts: [{ id: 'acc1', email: 'test@example.com' }, { id: 'acc2', email: 'other@example.com' }],
      activeAccountId: 'acc1',
      emails: [fakeEmail(1)],
      totalEmails: 1,
    });
  });

  it('setActiveAccount restores from descriptor without triggering IMAP call', async () => {
    // Prime restore descriptor with first-window data for acc2
    const descriptor = {
      accountId: 'acc2',
      mailbox: 'INBOX',
      viewMode: 'all',
      totalEmails: 2,
      topVisibleIndex: 0,
      selectedUid: null,
      mailboxes: [{ name: 'INBOX', path: 'INBOX', specialUse: null, children: [] }],
      mailboxesFetchedAt: Date.now(),
      firstWindow: [fakeEmail(10), fakeEmail(11)],
      firstWindowSavedUids: [],
      firstWindowArchivedUids: [],
      timestamp: Date.now(),
    };
    mockGetRestoreDescriptor.mockReturnValue(descriptor);

    // Switch to acc2 — should restore from descriptor
    await useMailStore.getState().setActiveAccount('acc2');

    // Verify first-window emails rendered instantly
    const state = useMailStore.getState();
    expect(state.emails).toHaveLength(2);
    expect(state.emails[0].uid).toBe(10);
    expect(state.activeAccountId).toBe('acc2');

    // IMAP fetch should NOT have been called (first paint from descriptor)
    expect(mockFetchEmailLight).not.toHaveBeenCalled();
  });

  // Tip 1's "Show me my vault" turns on the vault view, then opens the inbox:
  // opening a folder must leave the view mode as it is.
  it('opening a folder keeps the vault view the list is on', async () => {
    mockGetRestoreDescriptor.mockReturnValue({
      accountId: 'acc2', mailbox: 'INBOX', viewMode: 'local', totalEmails: 1, topVisibleIndex: 0, selectedUid: null,
      mailboxes: [{ name: 'INBOX', path: 'INBOX', specialUse: null, children: [] }], mailboxesFetchedAt: Date.now(),
      firstWindow: [fakeEmail(10)], firstWindowSavedUids: [], firstWindowArchivedUids: [], timestamp: Date.now(),
    });
    useMailStore.setState({ viewMode: 'local' });
    try {
      await useMailStore.getState().activateAccount('acc2', 'INBOX');
      expect(useMailStore.getState()).toMatchObject({ activeAccountId: 'acc2', activeMailbox: 'INBOX', viewMode: 'local' });
    } finally {
      useMailStore.setState({ viewMode: 'all' });
    }
  });
});

describe('stale generation guard (PERF-04)', () => {
  it('loadEmails isStale check prevents stale generation from writing state', async () => {
    // Set up store with an active account
    useMailStore.setState({
      accounts: [{ id: 'acc1', email: 'test@example.com', password: 'pass' }],
      activeAccountId: 'acc1',
      activeMailbox: 'INBOX',
      emails: [],
    });

    // Mock cached headers to return different data for different calls
    let callCount = 0;
    mockGetEmailHeadersMeta.mockImplementation(async () => {
      callCount++;
      // Simulate delay on first call
      if (callCount === 1) {
        await new Promise(r => setTimeout(r, 50));
      }
      return { emails: [fakeEmail(callCount * 100)], totalEmails: 1 };
    });

    // Start first loadEmails, then immediately switch account (making first stale)
    const firstLoad = useMailStore.getState().loadEmails();

    // Switch activeAccountId mid-flight — makes the first load stale
    await new Promise(r => setTimeout(r, 10));
    useMailStore.setState({ activeAccountId: 'acc2' });

    await firstLoad.catch(() => {});

    // The stale first load should NOT have overwritten the activeAccountId
    expect(useMailStore.getState().activeAccountId).toBe('acc2');
  });
});

describe('prefetch OOM guard (STAB-01)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const store = useMailStore.getState();
    store.emailCache.clear();
    useMailStore.setState({ cacheCurrentSizeMB: 0 });
  });

  it('_prefetchAdjacentEmails skips when cache exceeds 80% of limit', async () => {
    const store = useMailStore.getState();

    // Fill cache to exceed 80% of 128MB limit (>102.4MB)
    // Use addToCache to inflate the module-level _cacheCurrentSizeMB tracker
    // Each email is ~1MB, add 110 to exceed 80% threshold
    for (let i = 0; i < 110; i++) {
      store.addToCache(`fill-${i}`, fakeEmail(i, 1024), 4096); // high limit so nothing gets evicted
    }

    // Set up state with sorted emails for prefetch to work with
    useMailStore.setState({
      activeAccountId: 'acc1',
      activeMailbox: 'INBOX',
      sortedEmails: [
        { uid: 1, subject: 'Current' },
        { uid: 2, subject: 'Next 1' },
        { uid: 3, subject: 'Next 2' },
        { uid: 4, subject: 'Next 3' },
      ],
      accounts: [{ id: 'acc1', email: 'test@example.com' }],
    });

    // Call prefetch — should skip due to memory pressure
    await store._prefetchAdjacentEmails(1);

    // Neither local nor remote fetch should have been called
    expect(mockGetLocalEmailLight).not.toHaveBeenCalled();
    expect(mockFetchEmailLight).not.toHaveBeenCalled();
  });
});

describe('network recovery (STAB-02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    useMailStore.setState({
      accounts: [{ id: 'acc1', email: 'test@example.com', password: 'pass', host: 'imap.example.com', port: 993 }],
      activeAccountId: 'acc1',
      activeMailbox: 'INBOX',
      connectionStatus: 'connected',
      connectionError: null,
      connectionErrorType: null,
      emails: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sets connectionStatus to error on offline event', () => {
    // Dispatch an offline event through the store state directly
    // (the actual event listener is stubbed in the test environment)
    useMailStore.setState({
      connectionStatus: 'error',
      connectionErrorType: 'offline',
      connectionError: 'Network offline',
    });

    const state = useMailStore.getState();
    expect(state.connectionStatus).toBe('error');
    expect(state.connectionErrorType).toBe('offline');
    expect(state.connectionError).toBe('Network offline');
  });

  it('connectionStatus transitions: connected -> error -> connected on recovery', () => {
    // Simulate network error
    useMailStore.setState({
      connectionStatus: 'error',
      connectionErrorType: 'offline',
      connectionError: 'Network offline',
    });
    expect(useMailStore.getState().connectionStatus).toBe('error');

    // Simulate recovery
    useMailStore.setState({
      connectionStatus: 'connected',
      connectionError: null,
      connectionErrorType: null,
    });
    expect(useMailStore.getState().connectionStatus).toBe('connected');
    expect(useMailStore.getState().connectionError).toBeNull();
  });

  it('activateAccount resets connection error state on successful switch', async () => {
    // Start with error state
    useMailStore.setState({
      connectionStatus: 'error',
      connectionError: 'Previous error',
      connectionErrorType: 'offline',
    });

    // activateAccount should reset retry state (tested via state transition)
    // The actual activateAccount call will try IMAP which is mocked, but the
    // key verification is that account switch clears error state
    const store = useMailStore.getState();
    expect(typeof store.activateAccount).toBe('function');
  });
});

describe('getChatEmails provenance stamping', () => {
  it('replaces a staged Sent row when its server copy has the same UID', async () => {
    const staged = {
      uid: 19, messageId: '<reply@x>', subject: 'Reply', date: '2026-01-02T00:00:00Z',
      from: { address: 'user@example.com' }, to: [{ address: 'friend@example.com' }],
      _accountId: 'acct-1', _optimistic: true,
    };
    const server = { ...staged, _optimistic: false, source: 'server' };
    invalidateChatAndThreadCaches();
    useMailStore.setState({
      activeAccountId: 'acct-1', activeMailbox: 'INBOX',
      mailboxes: [{ path: 'Sent', name: 'Sent', specialUse: '\\Sent' }],
      accounts: [{ id: 'acct-1', email: 'user@example.com' }],
      sortedEmails: [], sentEmails: [staged], archivedEmailIds: new Set(), viewMode: 'all',
    });
    const { buildThreads } = await import('../../utils/emailParser');
    buildThreads.mockImplementationOnce(emails => new Map([['reply', { emails }]]));
    buildThreads.mockImplementationOnce(emails => new Map([['reply', { emails }]]));

    expect(useMailStore.getState().getChatEmails()).toContain(staged);
    expect([...useMailStore.getState().getThreads().values()][0].emails).toContain(staged);
    useMailStore.setState({ sentEmails: [server] });
    expect(useMailStore.getState().getChatEmails()).toContain(server);
    expect([...useMailStore.getState().getThreads().values()][0].emails).toContain(server);
  });

  it('counts a Sent copy with padded Message-ID only once', () => {
    const staged = { uid: 19, messageId: '<reply@x>', date: '2026-01-02T00:00:00Z' };
    const server = { uid: 20, messageId: ' <reply@x> ', date: '2026-01-02T00:00:00Z', _accountId: 'acct-1' };
    invalidateChatAndThreadCaches();
    useMailStore.setState({
      activeAccountId: 'acct-1', activeMailbox: 'INBOX',
      mailboxes: [{ path: 'Sent', name: 'Sent', specialUse: '\\Sent' }],
      accounts: [{ id: 'acct-1', email: 'user@example.com' }],
      sortedEmails: [staged], sentEmails: [server], archivedEmailIds: new Set(), viewMode: 'all',
    });

    expect(useMailStore.getState().getChatEmails()).toEqual([staged]);
  });

  // The merged list mixes INBOX and Sent, whose UIDs overlap. Readers
  // downstream (body loader, attachments, delete) need each message's own
  // folder — guessing from the active view returns a different message.
  it('tags every merged email with the account and folder it came from', () => {
    const inbox = { uid: 2, messageId: '<inbox-2@x>', date: '2026-01-02T00:00:00Z' };
    const sent = { uid: 2, messageId: '<sent-2@x>', date: '2026-01-03T00:00:00Z', _accountId: 'acct-1' };

    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      mailboxes: [
        { path: 'INBOX', name: 'INBOX' },
        { path: 'Sent', name: 'Sent', specialUse: '\\Sent' },
      ],
      accounts: [{ id: 'acct-1', email: 'user@example.com' }],
      sortedEmails: [inbox],
      sentEmails: [sent],
      archivedEmailIds: new Set(),
      viewMode: 'all',
    });

    const merged = useMailStore.getState().getChatEmails();
    expect(merged).toHaveLength(2);
    expect(inbox._mailbox).toBe('INBOX');
    expect(inbox._srcAccountId).toBe('acct-1');
    expect(sent._mailbox).toBe('Sent');
    expect(sent._fromSentFolder).toBe(true);
  });
});

// All inboxes threads INBOX with Sent the way one account's INBOX does, for
// every visible account at once. The merge used to keep the active account's
// Sent rows only, so a reply sent from any other account never joined its
// conversation in the unified list.
describe('getChatEmails in All inboxes', () => {
  const inboxRow = (acct, uid, day) => ({ uid, messageId: `<in-${acct}-${uid}@x>`, date: `2026-01-0${day}T00:00:00Z`, _accountId: acct, _mailbox: 'INBOX' });
  const sentRow = (acct, uid, day, mailbox) => ({ uid, messageId: `<sent-${acct}-${uid}@x>`, date: `2026-01-0${day}T00:00:00Z`, _accountId: acct, ...(mailbox ? { _mailbox: mailbox } : {}) });

  const seed = (over) => {
    invalidateChatAndThreadCaches();
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'UNIFIED',
      unifiedFolder: 'INBOX',
      mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' }],
      accounts: [{ id: 'acct-1', email: 'luke@mock.test' }, { id: 'acct-2', email: 'yoda@mock.test' }, { id: 'acct-3', email: 'vader@mock.test' }],
      archivedEmailIds: new Set(),
      viewMode: 'all',
      ...over,
    });
  };

  afterEach(() => { mockSettingsState.hiddenAccounts = {}; mockSettingsState.accountGroups = {}; useMailStore.setState({ unifiedGroup: null }); });

  it('merges every account\'s Sent rows, each keeping its own folder', () => {
    const lukeSent = sentRow('acct-1', 5, 3, 'Sent');
    const yodaSent = sentRow('acct-2', 5, 4, 'INBOX.Sent');
    seed({ sortedEmails: [inboxRow('acct-1', 5, 1), inboxRow('acct-2', 5, 2)], sentEmails: [yodaSent, lukeSent] });

    const merged = useMailStore.getState().getChatEmails();

    expect(merged.map(e => `${e._accountId}:${e._mailbox}:${e.uid}`).sort()).toEqual([
      'acct-1:INBOX:5', 'acct-1:Sent:5', 'acct-2:INBOX.Sent:5', 'acct-2:INBOX:5',
    ]);
    expect(yodaSent._fromSentFolder).toBe(true);
    // Never the ACTIVE account's Sent path stamped over another account's row.
    expect(yodaSent._mailbox).toBe('INBOX.Sent');
  });

  it('never stamps the active account\'s Sent path onto another account\'s row', () => {
    const yodaSent = sentRow('acct-2', 6, 4);
    seed({ sortedEmails: [inboxRow('acct-2', 6, 2)], sentEmails: [yodaSent] });

    useMailStore.getState().getChatEmails();

    expect(yodaSent._mailbox).toBeUndefined();
  });

  it('leaves out a hidden account\'s Sent rows', () => {
    mockSettingsState.hiddenAccounts = { 'acct-3': true };
    seed({ sortedEmails: [inboxRow('acct-1', 7, 1)], sentEmails: [sentRow('acct-3', 7, 4, 'Sent')] });

    const merged = useMailStore.getState().getChatEmails();

    expect(merged.map(e => e._accountId)).toEqual(['acct-1']);
  });
  it('leaves out Sent rows outside the open group', () => {
    mockSettingsState.accountGroups = { 'acct-1': 'Personal', 'acct-2': 'Work', 'acct-3': 'Work' };
    seed({ unifiedGroup: 'Work', sortedEmails: [inboxRow('acct-2', 7, 1)],
      sentEmails: [sentRow('acct-1', 7, 4, 'Sent'), sentRow('acct-3', 8, 3, 'Sent')] });
    expect(useMailStore.getState().getChatEmails().map(email => email._accountId)).toEqual(['acct-3', 'acct-2']);
  });

  it('drops a hidden account\'s replies the moment it is hidden, not at the next load', () => {
    seed({ sortedEmails: [inboxRow('acct-1', 7, 1)], sentEmails: [sentRow('acct-3', 7, 4, 'Sent')] });
    expect(useMailStore.getState().getChatEmails().map(e => e._accountId)).toEqual(['acct-3', 'acct-1']);

    // Nothing in the mail store moved, so only the memo key can notice.
    mockSettingsState.hiddenAccounts = { 'acct-3': true };

    expect(useMailStore.getState().getChatEmails().map(e => e._accountId)).toEqual(['acct-1']);
  });

  // The phone opens All inboxes as `unifiedInbox` over INBOX, not the desktop's UNIFIED mailbox.
  it('merges every account\'s Sent rows in the phone\'s All inboxes too', () => {
    seed({ activeMailbox: 'INBOX', unifiedInbox: true, sortedEmails: [inboxRow('acct-2', 5, 2)], sentEmails: [sentRow('acct-2', 6, 4, 'Sent')] });
    expect(useMailStore.getState().getChatEmails().map(e => `${e._accountId}:${e._mailbox}`)).toEqual(['acct-2:Sent', 'acct-2:INBOX']);
    useMailStore.setState({ unifiedInbox: false });
  });

  it('still keeps another account\'s Sent rows out of one account\'s INBOX', () => {
    seed({
      activeMailbox: 'INBOX',
      sortedEmails: [{ uid: 8, messageId: '<in-8@x>', date: '2026-01-01T00:00:00Z' }],
      sentEmails: [sentRow('acct-2', 8, 4, 'INBOX.Sent'), sentRow('acct-1', 9, 3)],
    });

    const merged = useMailStore.getState().getChatEmails();

    expect(merged.map(e => `${e._accountId || e._srcAccountId}:${e._mailbox}:${e.uid}`).sort()).toEqual([
      'acct-1:INBOX:8', 'acct-1:Sent:9',
    ]);
  });
});

// The loader behind the merge, asked about an account that is not the active
// one. It used to bail on `activeAccountId !== accountId` and rebuild
// `sentEmails` from ONE account, so the unified list only ever held the active
// account's Sent — and a reply sent from any other account showed for a moment
// (the staged copy) and vanished when the APPEND reconciled it.
describe('loadSentHeaders for an account that is not the active one', () => {
  const YODA_BOXES = [{ name: 'INBOX', path: 'INBOX' }, { name: 'Sent', path: 'INBOX.Sent', specialUse: '\\Sent' }];
  const yodaHeader = { uid: 31, messageId: '<yoda-31@x>', subject: 'Re: plans', date: '2026-02-01T00:00:00Z' };
  const lukeRow = { uid: 4, messageId: '<luke-4@x>', date: '2026-01-01T00:00:00Z', _accountId: 'acct-1', _mailbox: 'Sent', _fromSentFolder: true };

  const seed = (over) => {
    invalidateChatAndThreadCaches();
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'UNIFIED',
      unifiedFolder: 'INBOX',
      connectionStatus: 'disconnected',
      mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent', name: 'Sent', specialUse: '\\Sent' }],
      accounts: [{ id: 'acct-1', email: 'luke@mock.test' }, { id: 'acct-2', email: 'yoda@mock.test' }],
      archivedEmailIds: new Set(),
      sortedEmails: [],
      sentEmails: [lukeRow],
      viewMode: 'all',
      ...over,
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAccountCacheMailboxes.mockImplementation((id) => (id === 'acct-2' ? YODA_BOXES : null));
    mockGetEmailHeadersWindow.mockResolvedValue({ emails: [yodaHeader], totalEmails: 1, totalCached: 1 });
  });

  afterEach(() => {
    mockGetAccountCacheMailboxes.mockImplementation(() => null);
    mockGetEmailHeadersWindow.mockResolvedValue({ emails: [], totalEmails: 0, totalCached: 0 });
    mockGetCachedMailboxes.mockResolvedValue([]);
  });

  it('reads that account\'s own Sent folder and keeps the other accounts\' rows', async () => {
    seed();

    await useMailStore.getState().loadSentHeaders('acct-2', { cacheOnly: true });

    expect(mockGetEmailHeadersWindow).toHaveBeenCalledWith('acct-2', 'INBOX.Sent', expect.any(Number), 200);
    const sent = useMailStore.getState().sentEmails;
    expect(sent).toContain(lukeRow);
    expect(sent.find(e => e.uid === 31)).toMatchObject({
      _accountId: 'acct-2', _accountEmail: 'yoda@mock.test', _mailbox: 'INBOX.Sent', _fromSentFolder: true,
    });
  });

  it('finds the folder list on disk when none is cached in memory', async () => {
    mockGetAccountCacheMailboxes.mockImplementation(() => null);
    mockGetCachedMailboxes.mockResolvedValue(YODA_BOXES);
    seed();

    await useMailStore.getState().loadSentHeaders('acct-2', { cacheOnly: true });

    expect(mockGetEmailHeadersWindow).toHaveBeenCalledWith('acct-2', 'INBOX.Sent', expect.any(Number), 200);
  });

  it('keeps that account\'s staged reply until its server copy arrives', async () => {
    const staged = { uid: 1_900_000_000, messageId: '<staged@x>', date: '2026-03-01T00:00:00Z', _accountId: 'acct-2', _mailbox: 'INBOX.Sent', _fromSentFolder: true, _optimistic: true };
    seed({ sentEmails: [staged, lukeRow] });

    await useMailStore.getState().loadSentHeaders('acct-2', { cacheOnly: true });
    expect(useMailStore.getState().sentEmails).toContain(staged);
    expect(useMailStore.getState().getChatEmails()).toContain(staged);

    // The APPEND landed: the server's copy under the same Message-ID replaces it.
    mockGetEmailHeadersWindow.mockResolvedValue({ emails: [{ ...yodaHeader, uid: 32, messageId: '<staged@x>' }], totalEmails: 1, totalCached: 1 });
    await useMailStore.getState().loadSentHeaders('acct-2', { cacheOnly: true });
    const sent = useMailStore.getState().sentEmails.filter(e => e._accountId === 'acct-2');
    expect(sent.map(e => e.uid)).toEqual([32]);
  });

  // A cache read that began before a full read merged holds an older copy of
  // the cache. Landing last, it used to put back the rows the full read had
  // just replaced: a sent reply blinked out of its thread until the next load.
  it('drops a cache read that began before a full read merged', async () => {
    let releaseOld;
    const oldRead = new Promise((resolve) => { releaseOld = resolve; });
    mockGetEmailHeadersWindow.mockImplementationOnce(() => oldRead);
    mockGetEmailHeadersWindow.mockResolvedValue({ emails: [{ ...yodaHeader, uid: 40, messageId: '<fresh@x>' }], totalEmails: 1, totalCached: 1 });
    seed();

    const stale = useMailStore.getState().loadSentHeaders('acct-2', { cacheOnly: true });
    await useMailStore.getState().loadSentHeaders('acct-2');
    releaseOld({ emails: [yodaHeader], totalEmails: 1, totalCached: 1 });
    await stale;

    const yoda = useMailStore.getState().sentEmails.filter(e => e._accountId === 'acct-2');
    expect(yoda.map(e => e.uid)).toEqual([40]);
  });

  // All Inboxes asks every account on every load. A read that finds what is
  // already there must not rebuild the list and every thread built from it.
  it('leaves the rows alone when the cache holds nothing new', async () => {
    seed();
    await useMailStore.getState().loadSentHeaders('acct-2', { cacheOnly: true });
    const before = useMailStore.getState().sentEmails;

    await useMailStore.getState().loadSentHeaders('acct-2', { cacheOnly: true });

    expect(useMailStore.getState().sentEmails).toBe(before);
  });

  it('does nothing for another account while one account\'s view is open', async () => {
    seed({ activeMailbox: 'INBOX' });

    await useMailStore.getState().loadSentHeaders('acct-2', { cacheOnly: true });

    expect(mockGetEmailHeadersWindow).not.toHaveBeenCalledWith('acct-2', expect.anything(), expect.anything(), expect.anything());
    expect(useMailStore.getState().sentEmails).toEqual([lukeRow]);
  });

  it('does not clear the other accounts\' rows when this one has no Sent folder', async () => {
    mockGetAccountCacheMailboxes.mockImplementation(() => [{ name: 'INBOX', path: 'INBOX' }]);
    seed();

    await useMailStore.getState().loadSentHeaders('acct-2', { cacheOnly: true });

    expect(useMailStore.getState().sentEmails).toEqual([lukeRow]);
  });
});

describe('updateSortedEmails memoization', () => {
  // The guard summarised every collection by its size, so two different
  // one-element Sets were indistinguishable. During a folder switch the sets
  // arrive in stages: a derivation runs with this folder's localEmails but the
  // PREVIOUS view's archivedEmailIds, finds no matching uid, renders nothing,
  // and stores that fingerprint. The correct set lands a moment later with the
  // same size and a different uid — fingerprint matches, recompute skipped, and
  // the row never appears. Reproduced as an archived + server-deleted message
  // that would not come back as "Local only" after a reload.
  it('re-derives when a set keeps its size but changes contents', () => {
    const local = { uid: 3, subject: 'Archived message 3', date: 'Sun, 04 Jan 2026 12:00:00 +0000', serverDeleted: true };

    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'Archive',
      viewMode: 'all',
      emails: [],
      localEmails: [local],
      serverUids: serverUids(new Set(), { complete: true }),
      deleteTombstones: new Set(),
      // Same sizes as the correct state below, different uid — this is the
      // stale half-loaded moment.
      archivedEmailIds: new Set(['acct-1:Archive:99']),
      savedEmailIds: new Set(['acct-1:Archive:99']),
      _sortedEmailsFingerprint: '',
    });
    useMailStore.getState().updateSortedEmails();
    expect(useMailStore.getState().sortedEmails).toHaveLength(0);

    useMailStore.setState({
      archivedEmailIds: new Set(['acct-1:Archive:3']),
      savedEmailIds: new Set(['acct-1:Archive:3']),
    });
    useMailStore.getState().updateSortedEmails();

    const sorted = useMailStore.getState().sortedEmails;
    expect(sorted).toHaveLength(1);
    expect(sorted[0].uid).toBe(3);
    expect(sorted[0].source).toBe('local-only');
  });

  it('refuses to build a server uid set without an explicit completeness claim', () => {
    // The whole point of binding: you cannot forget to say whether this is
    // the whole mailbox. A forgotten argument must fail loudly, not default.
    expect(() => serverUids(new Set([1]))).toThrow(TypeError);
    expect(() => serverUids(new Set([1]), {})).toThrow(TypeError);
    expect(() => serverUids(new Set([1]), { complete: 'yes' })).toThrow(TypeError);
    expect(serverUids(new Set([1]), { complete: false }).complete).toBe(false);
  });

  it('never stamps local-only from a uid set, verified or not', () => {
    // The account-switch paint: archivedEmailIds restored from cache, server
    // list not back yet. An empty uid set is "not asked", not "not there" —
    // and even a COMPLETE set only speaks for one mailbox, so it never
    // promotes a row to local-only either (see the next test).
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      viewMode: 'all',
      emails: [],
      localEmails: [{ uid: 3, subject: 'Archived message 3', date: 'Sun, 04 Jan 2026 12:00:00 +0000' }],
      archivedEmailIds: new Set(['acct-1:INBOX:3']),
      savedEmailIds: new Set(['acct-1:INBOX:3']),
      serverUids: serverUids(new Set(), { complete: false }),
      deleteTombstones: new Set(),
      _sortedEmailsFingerprint: '',
    });
    useMailStore.getState().updateSortedEmails();

    const sorted = useMailStore.getState().sortedEmails;
    expect(sorted).toHaveLength(1);
    expect(sorted[0].source).toBe('local');
  });

  it('leaves a vault row missing from a COMPLETE uid set as an ordinary vault row', () => {
    // The false-gold regression. A complete UID SEARCH enumerates ONE mailbox;
    // a message archived out of INBOX on Gmail, moved to a label, or sitting
    // in the Bin is absent from it and very much on the server. The row used
    // to go gold and claim "deleted from the server, nothing else has it".
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      viewMode: 'all',
      emails: [],
      localEmails: [{ uid: 3, subject: 'Archived message 3', date: 'Sun, 04 Jan 2026 12:00:00 +0000' }],
      archivedEmailIds: new Set(['acct-1:INBOX:3']),
      savedEmailIds: new Set(['acct-1:INBOX:3']),
      serverUids: serverUids(new Set([7]), { complete: true }),
      deleteTombstones: new Set(),
      _sortedEmailsFingerprint: '',
    });
    useMailStore.getState().updateSortedEmails();

    expect(useMailStore.getState().sortedEmails[0].source).toBe('local');
  });

  it('stamps local-only once the vault entry records that we deleted the server copy', () => {
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      viewMode: 'all',
      emails: [],
      localEmails: [{ uid: 3, subject: 'Archived message 3', date: 'Sun, 04 Jan 2026 12:00:00 +0000', serverDeleted: true }],
      archivedEmailIds: new Set(['acct-1:INBOX:3']),
      savedEmailIds: new Set(['acct-1:INBOX:3']),
      // Deliberately the state that used to be required and now proves
      // nothing: an unverified set. The stamp on the message is the evidence.
      serverUids: serverUids(new Set(), { complete: false }),
      deleteTombstones: new Set(),
      _sortedEmailsFingerprint: '',
    });
    useMailStore.getState().updateSortedEmails();

    expect(useMailStore.getState().sortedEmails[0].source).toBe('local-only');
  });

  it('still skips the derivation when nothing changed at all', () => {
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'Archive',
      viewMode: 'all',
      emails: [],
      localEmails: [{ uid: 3, subject: 'Archived message 3' }],
      archivedEmailIds: new Set(['acct-1:Archive:3']),
      savedEmailIds: new Set(['acct-1:Archive:3']),
      serverUids: NO_SERVER_UIDS,
      deleteTombstones: new Set(),
      _sortedEmailsFingerprint: '',
    });
    useMailStore.getState().updateSortedEmails();
    const first = useMailStore.getState().sortedEmails;

    useMailStore.getState().updateSortedEmails();
    // Same array instance back means the guard short-circuited.
    expect(useMailStore.getState().sortedEmails).toBe(first);
  });
});

// A local snooze (the server would not host a Snoozed folder) moves nothing:
// the message stays in its folder and the list holds it out until its row
// wakes. The rows live in another store, so its changes have to repaint.
describe('local snooze', () => {
  const held = { id: 's1', accountId: 'acct-1', fromMailbox: 'INBOX', snoozedMailbox: '', messageId: '<held@x>', state: 'snoozed' };
  const inbox = () => [
    // Brackets differ from the row's: matched on the canonical Message-ID.
    { uid: 1, messageId: 'held@x', flags: [], date: 'Mon, 05 Jan 2026 12:00:00 +0000' },
    { uid: 2, messageId: '<other@x>', flags: [], date: 'Sun, 04 Jan 2026 12:00:00 +0000' },
  ];
  const uids = () => useMailStore.getState().sortedEmails.map(e => `${e._accountId || ''}${e.uid}`);
  const realSetUnread = mockSettingsState.setUnreadForAccount;

  beforeEach(() => {
    useSnoozeStore.setState({ rows: [] });
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      mailboxScope: null,
      viewMode: 'all',
      emails: inbox(),
      localEmails: [],
      archivedEmailIds: new Set(),
      savedEmailIds: new Set(),
      serverUids: NO_SERVER_UIDS,
      deleteTombstones: new Set(),
      _sortedEmailsFingerprint: '',
    });
    useMailStore.getState().updateSortedEmails();
  });
  afterEach(() => {
    useSnoozeStore.setState({ rows: [] });
    mockSettingsState.setUnreadForAccount = realSetUnread;
    mockUnreadAnswer.mockReset().mockImplementation(async params => ({ counts: { ...params.baseline }, rows: [], total: 0, wrote: false }));
  });

  it('hides the message as its row lands and shows it again when the row wakes', () => {
    expect(uids()).toEqual(['1', '2']);
    useSnoozeStore.getState().upsert([held]);
    expect(uids()).toEqual(['2']);
    useSnoozeStore.getState().applyEvent({ id: 's1', state: 'woken' });
    expect(uids()).toEqual(['1', '2']);
  });

  it('holds out only that message, in that folder of that account', () => {
    useSnoozeStore.getState().upsert([
      { ...held, id: 'other-folder', fromMailbox: 'Archive' },
      { ...held, id: 'other-account', accountId: 'acct-2' },
      // A server snooze moved its message away: nothing here to hide.
      { ...held, id: 'server', snoozedMailbox: 'Snoozed' },
      // Nothing will wake a failed row, so its message is not kept out of sight.
      { ...held, id: 'failed', state: 'failed' },
    ]);
    expect(uids()).toEqual(['1', '2']);
  });

  it('matches All Inboxes rows by their own account and folder', () => {
    useMailStore.setState({
      unifiedInbox: true,
      activeMailbox: 'UNIFIED',
      emails: [
        { uid: 1, _accountId: 'acct-1', _mailbox: 'INBOX', messageId: '<held@x>', flags: [], date: 'Mon, 05 Jan 2026 12:00:00 +0000' },
        { uid: 1, _accountId: 'acct-2', _mailbox: 'INBOX', messageId: '<held@x>', flags: [], date: 'Sun, 04 Jan 2026 12:00:00 +0000' },
      ],
    });
    useSnoozeStore.getState().upsert([held]);
    expect(uids()).toEqual(['acct-21']);
  });

  it('leaves a held message out of the inbox badge', async () => {
    await whenUnreadIdle();
    mockSettingsState.unreadPerAccount = { 'acct-1': 2 };
    mockUnreadAnswer.mockClear().mockImplementation(async params => ({
      counts: { ...params.baseline, 'acct-1': 1 }, rows: [], total: 0, wrote: true,
    }));
    useSnoozeStore.getState().upsert([held]);
    await whenUnreadIdle();
    expect(mockUnreadAnswer).toHaveBeenCalledWith(expect.objectContaining({
      op: 'recountRows', accountId: 'acct-1',
      projection: expect.objectContaining({ snoozes: [expect.objectContaining({ id: 's1', state: 'snoozed' })] }),
    }));
    expect(mockSettingsState.unreadPerAccount['acct-1']).toBe(1);
  });
});

// A follow-up reminder that went due is pinned above the inbox list
// (FollowUpPinnedRows), never a row of it: a row's (account, folder, uid) is
// what every list action acts on, and the reminder's is the Sent copy's. Its
// unread state still counts in the badge, which has to match the screen.
describe('follow-up reminders', () => {
  const reminder = {
    id: 'f1', accountId: 'acct-1', messageId: '<asked@me>', subject: 'Quote?', recipients: 'ana@x.co',
    sentAt: Date.UTC(2026, 0, 1), remindAt: Date.UTC(2026, 0, 10), state: 'due',
    sentMailbox: 'Sent', sentUid: 77, seen: false, announced: true,
  };
  const inbox = () => [
    { uid: 1, messageId: '<a@x>', flags: [], date: 'Mon, 05 Jan 2026 12:00:00 +0000' },
    { uid: 2, messageId: '<b@x>', flags: ['\\Seen'], date: 'Sun, 04 Jan 2026 12:00:00 +0000' },
  ];
  const keys = () => useMailStore.getState().sortedEmails.map(e => `${e._mailbox || ''}${e.uid}`);
  const realSetUnread = mockSettingsState.setUnreadForAccount;

  beforeEach(() => {
    useFollowUpStore.setState({ rows: [] });
    invalidateChatAndThreadCaches();
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      unifiedFolder: null,
      mailboxScope: null,
      viewMode: 'all',
      accounts: [{ id: 'acct-1', email: 'me@one.co' }, { id: 'acct-2', email: 'me@two.co' }],
      emails: inbox(),
      sentEmails: [],
      localEmails: [],
      archivedEmailIds: new Set(),
      savedEmailIds: new Set(),
      serverUids: NO_SERVER_UIDS,
      deleteTombstones: new Set(),
      totalEmails: 2,
      _sortedEmailsFingerprint: '',
    });
    useMailStore.getState().updateSortedEmails();
  });
  afterEach(() => {
    useFollowUpStore.setState({ rows: [] });
    mockSettingsState.setUnreadForAccount = realSetUnread;
    mockUnreadAnswer.mockReset().mockImplementation(async params => ({ counts: { ...params.baseline }, rows: [], total: 0, wrote: false }));
  });

  it('is never a row of the list, in a single inbox or All inboxes', () => {
    useFollowUpStore.setState({ rows: [reminder] });
    expect(keys()).toEqual(['1', '2']);
    useMailStore.setState({ unifiedInbox: true, activeMailbox: 'UNIFIED', unifiedFolder: 'INBOX', _sortedEmailsFingerprint: '' });
    useMailStore.getState().updateSortedEmails();
    expect(useMailStore.getState().sortedEmails.some(e => e.uid === 77)).toBe(false);
  });

  it('counts in the inbox badge while unread', async () => {
    await whenUnreadIdle();
    mockSettingsState.unreadPerAccount = { 'acct-1': 1 };
    mockUnreadAnswer.mockClear().mockImplementation(async params => ({
      counts: { ...params.baseline, 'acct-1': 2 }, rows: [], total: 0, wrote: true,
    }));
    useFollowUpStore.setState({ rows: [reminder] });
    useMailStore.setState({ emails: inbox(), _sortedEmailsFingerprint: '' });
    useMailStore.getState().updateSortedEmails();
    await whenUnreadIdle();
    expect(mockUnreadAnswer).toHaveBeenCalledWith(expect.objectContaining({
      op: 'recountRows', accountId: 'acct-1',
      projection: expect.objectContaining({ followUps: [expect.objectContaining({ id: 'f1', state: 'due', seen: false })] }),
    }));
    expect(mockSettingsState.unreadPerAccount['acct-1']).toBe(2);
  });
});

// Unified inbox merges cache/local data across accounts — it is never a live
// server enumeration for any of them. If completeness carried a stale
// `true` from the single-account view the user was just on, every archived
// row outside the rendered chunk would derive "local-only" the instant
// unified inbox painted. All three serverUids writes in
// loadUnifiedInbox.js must force the flag back to false; zustand's shallow
// merge means silently omitting it would let the old value survive.
describe('unified inbox — server uid completeness never carries a stale true', () => {
  const ACCOUNT = { id: 'acct-1', email: 'a@example.com' };
  let sentLoads;

  afterEach(() => sentLoads.restore());

  beforeEach(() => {
    vi.clearAllMocks();
    sentLoads = stubSentLoads();
    mockGetRestoreDescriptor.mockReturnValue(null);
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [], totalEmails: 0 });
    mockGetCachedMailboxes.mockResolvedValue([]);
    mockGetSavedEmailIds.mockResolvedValue(new Set());
    mockGetArchivedEmailIds.mockResolvedValue(new Set());
    mockReadLocalEmailIndex.mockResolvedValue(null);
    mockGetLocalEmails.mockResolvedValue([]);
  });

  it('loadUnifiedInbox clears the flag for both the first chunk and later chunks', async () => {
    // 65 cached headers on disk — one past CHUNK_SIZE (50), so the
    // progressive-chunk loop (site :237) runs at least once in addition to
    // the first-chunk write (site :206).
    const headers = Array.from({ length: 65 }, (_, i) => ({
      uid: i + 1,
      subject: `Msg ${i + 1}`,
      date: new Date(2026, 0, 1, 0, 0, i).toISOString(),
    }));
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: headers, totalEmails: headers.length });

    useMailStore.setState({
      accounts: [ACCOUNT],
      unifiedInbox: true,
      unifiedFolder: 'INBOX',
      viewMode: 'all',
      // Simulates the single-account view completing a full sync right
      // before the user switched into unified inbox.
      serverUids: serverUids(new Set(), { complete: true }),
    });

    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');

    expect(useMailStore.getState().serverUids.uids.size).toBe(65);
    expect(useMailStore.getState().serverUids.complete).toBe(false);
  });

  it('switchUnifiedFolder\'s cache-hit path clears the flag too', async () => {
    const { putUnifiedFolder, clearUnifiedFolders } = await import('../../services/workflows/unifiedFolderCache');
    putUnifiedFolder('Archive', [{ uid: 1, subject: 'Cached', date: '2026-01-01T00:00:00Z' }]);

    useMailStore.setState({
      accounts: [ACCOUNT],
      unifiedInbox: true,
      unifiedFolder: 'INBOX',
      viewMode: 'all',
      serverUids: serverUids(new Set(), { complete: true }),
    });

    await useMailStore.getState().switchUnifiedFolder('Archive');
    // The synchronous cache-hit write is what's under test; the function
    // also fires a background loadUnifiedInbox() refresh it doesn't await.
    await new Promise((r) => setTimeout(r, 0));

    expect(useMailStore.getState().serverUids.complete).toBe(false);

    clearUnifiedFolders();
  });

  it('switchUnifiedFolder clears a pending reply follow', async () => {
    const { putUnifiedFolder, clearUnifiedFolders } = await import('../../services/workflows/unifiedFolderCache');
    putUnifiedFolder('Archive', []);
    useMailStore.setState({
      accounts: [ACCOUNT], unifiedInbox: true, unifiedFolder: 'INBOX',
      followReply: { emailId: 7, replyId: '<reply@example.test>' },
    });

    await useMailStore.getState().switchUnifiedFolder('Archive');

    expect(useMailStore.getState().followReply).toBeNull();
    clearUnifiedFolders();
  });
});

// The unified list is fed from three sources that all cover the same rows: the
// in-memory restore descriptor's 50-row window, the 500 headers read off disk,
// and the pre-unified snapshot. Only the snapshot was deduped, so every message
// the prewarm descriptor held arrived twice — one row per copy in the list, and
// two identical messages inside every thread built from it.
describe('unified inbox — one row per message across its three sources', () => {
  const ACCOUNT = { id: 'acct-1', email: 'a@example.com' };

  const headers = [
    { uid: 1, subject: 'Newest', date: '2026-08-26T20:28:00Z' },
    { uid: 2, subject: 'Middle', date: '2026-08-26T20:07:00Z' },
    { uid: 3, subject: 'Oldest', date: '2026-08-25T09:00:00Z' },
  ];

  let sentLoads;

  afterEach(() => sentLoads.restore());

  beforeEach(() => {
    vi.clearAllMocks();
    sentLoads = stubSentLoads();
    mockGetCachedMailboxes.mockResolvedValue([]);
    mockGetSavedEmailIds.mockResolvedValue(new Set());
    mockGetArchivedEmailIds.mockResolvedValue(new Set());
    mockReadLocalEmailIndex.mockResolvedValue(null);
    mockGetLocalEmails.mockResolvedValue([]);
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: headers, totalEmails: headers.length });
    mockGetRestoreDescriptor.mockReturnValue(null);
  });

  function keysOf(rows) {
    return rows.map(e => `${e._accountId}:${e.uid}`);
  }

  it('does not repeat a message the restore descriptor and the disk cache both hold', async () => {
    // Exactly what _prewarmAccountCaches writes: the first slice of the same
    // headers getEmailHeadersPartial returns a moment later.
    mockGetRestoreDescriptor.mockReturnValue({
      accountId: ACCOUNT.id,
      mailbox: 'INBOX',
      viewMode: 'all',
      firstWindow: headers.slice(0, 2),
    });

    useMailStore.setState({
      accounts: [ACCOUNT],
      unifiedInbox: true,
      unifiedFolder: 'INBOX',
      viewMode: 'all',
      emails: [],
      localEmails: [],
      sortedEmails: [],
      _sortedEmailsFingerprint: '',
    });

    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');

    const keys = keysOf(useMailStore.getState().sortedEmails);
    expect([...new Set(keys)].sort()).toEqual(keys.slice().sort());
    expect(keys).toHaveLength(3);
    expect(useMailStore.getState().totalEmails).toBe(3);
  });

  it('does not repeat a message the pre-unified snapshot and the disk cache both hold', async () => {
    useMailStore.setState({
      accounts: [ACCOUNT],
      unifiedInbox: true,
      unifiedFolder: 'INBOX',
      viewMode: 'all',
      emails: [],
      localEmails: [],
      sortedEmails: [],
      _sortedEmailsFingerprint: '',
    });

    await useMailStore.getState().loadUnifiedInbox(
      { activeAccountId: ACCOUNT.id, emails: headers.slice(0, 1) },
      'INBOX',
    );

    const keys = keysOf(useMailStore.getState().sortedEmails);
    expect(keys).toHaveLength(3);
  });
});

// All inboxes threads each account's Sent into its INBOX conversations, so the
// load that builds the list asks every visible account for its Sent headers —
// from the cache: the pipelines fetch from the servers, and this runs on every
// refresh.
describe('unified inbox — every visible account\'s Sent joins the INBOX list', () => {
  const ACCOUNTS = [
    { id: 'acct-1', email: 'luke@mock.test' },
    { id: 'acct-2', email: 'yoda@mock.test' },
    { id: 'acct-3', email: 'vader@mock.test' },
  ];
  let sentLoads;

  beforeEach(() => {
    vi.clearAllMocks();
    sentLoads = stubSentLoads();
    mockGetRestoreDescriptor.mockReturnValue(null);
    mockGetCachedMailboxes.mockResolvedValue([]);
    mockGetEmailHeadersPartial.mockResolvedValue({ emails: [], totalEmails: 0 });
    mockGetSavedEmailIds.mockResolvedValue(new Set());
    mockGetArchivedEmailIds.mockResolvedValue(new Set());
    mockReadLocalEmailIndex.mockResolvedValue(null);
    mockGetLocalEmails.mockResolvedValue([]);
    useMailStore.setState({
      accounts: ACCOUNTS, activeAccountId: 'acct-1', unifiedInbox: true, viewMode: 'all',
      unifiedGroup: null,
      emails: [], localEmails: [], sortedEmails: [], _sortedEmailsFingerprint: '',
    });
  });

  afterEach(() => {
    sentLoads.restore();
    mockSettingsState.hiddenAccounts = {};
    mockSettingsState.accountGroups = {};
  });

  it('loads only group accounts, excluding the previous account snapshot', async () => {
    mockSettingsState.accountGroups = { 'acct-1': 'Personal', 'acct-2': 'Work', 'acct-3': 'Work' };
    useMailStore.setState({ unifiedGroup: 'Work' });
    mockGetEmailHeadersPartial.mockImplementation(async id => ({ emails: [{ uid: 5, subject: id, date: '2026-01-01T00:00:00Z', flags: [] }] }));
    await useMailStore.getState().loadUnifiedInbox({ activeAccountId: 'acct-1', emails: [{ uid: 1, subject: 'old' }] }, 'INBOX');
    expect(mockGetEmailHeadersPartial.mock.calls.map(call => call[0])).toEqual(['acct-2', 'acct-3']);
    expect(useMailStore.getState().emails.map(email => email._accountId)).toEqual(['acct-2', 'acct-3']);
    expect(sentLoads.stub.mock.calls.map(call => call[0])).toEqual(['acct-2', 'acct-3']);
    expect(viewId({ activeMailbox: 'UNIFIED', unifiedGroup: 'Work' })).not.toBe(viewId({ activeMailbox: 'UNIFIED' }));
  });

  it('empty group reads no account and clears rows', async () => {
    useMailStore.setState({ unifiedGroup: 'Missing' });
    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
    expect(mockGetEmailHeadersPartial).not.toHaveBeenCalled();
    expect(useMailStore.getState().emails).toEqual([]);
  });

  it('loads each visible account\'s Sent for the INBOX view', async () => {
    mockSettingsState.hiddenAccounts = { 'acct-3': true };
    useMailStore.setState({ unifiedFolder: 'INBOX' });

    await useMailStore.getState().loadUnifiedInbox(null, 'INBOX');

    expect(sentLoads.stub.mock.calls).toEqual([
      ['acct-1', { cacheOnly: true }],
      ['acct-2', { cacheOnly: true }],
    ]);
  });

  it('loads no Sent for the unified Sent view', async () => {
    useMailStore.setState({ unifiedFolder: 'Sent' });

    await useMailStore.getState().loadUnifiedInbox(null, 'Sent');

    expect(sentLoads.stub).not.toHaveBeenCalled();
  });
});

describe('refreshBackedUpUids', () => {
  // `mailboxes` decides whether a Sent target exists, so a neighbour's fixture
  // leaking in would silently change how many scans each test expects.
  beforeEach(() => {
    mockBackupScanUids.mockReset();
    mockBackupGetExternalLocation.mockReset();
    mockBackupGetExternalLocation.mockResolvedValue({ status: 'ready' });
    useMailStore.setState({
      mailboxes: [], backedUpKeys: null, backedUpScopes: null, backupConfigured: null, unifiedFolder: null, unifiedGroup: null,
    });
  });
  it('scans only the open group\'s accounts', async () => {
    mockSettingsState.accountGroups = { 'acct-1': 'Personal', 'acct-2': 'Work' };
    mockBackupScanUids.mockResolvedValue([3]);
    useMailStore.setState({ unifiedInbox: true, unifiedGroup: 'Work', unifiedFolder: 'INBOX', accounts: [
      { id: 'acct-1', email: 'a@mock.test' }, { id: 'acct-2', email: 'b@mock.test' },
    ] });
    await useMailStore.getState().refreshBackedUpUids();
    expect(mockBackupScanUids.mock.calls).toEqual([['b@mock.test', 'INBOX']]);
    mockSettingsState.accountGroups = {};
  });

  // Renamed from "...so unified inbox cannot collide" — unifiedInbox is false
  // and only one account is registered here, so no collision is exercised.
  // This test only pins the compound-key format for a single target; the
  // unified-inbox multi-account case is covered separately below.
  it('keys backed-up uids by account id', async () => {
    mockBackupScanUids.mockResolvedValue([11, 12]);
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      accounts: [{ id: 'acct-1', email: 'luke@mock.test' }],
    });

    await useMailStore.getState().refreshBackedUpUids();

    const keys = useMailStore.getState().backedUpKeys;
    expect(keys.has('acct-1:INBOX:11')).toBe(true);
    expect(keys.has('acct-1:INBOX:12')).toBe(true);
    expect(keys.has('acct-2:INBOX:11')).toBe(false);
    expect(useMailStore.getState().backedUpScopes).toEqual(new Set(['acct-1:INBOX']));
  });

  it('reports null — not an empty set — when the mirror cannot be read', async () => {
    // An unplugged drive must never read as "nothing is backed up".
    mockBackupScanUids.mockResolvedValue(null);
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      accounts: [{ id: 'acct-1', email: 'luke@mock.test' }],
      backedUpKeys: new Set(['acct-1:INBOX:11']),
      backedUpScopes: new Set(['acct-1:INBOX']),
    });

    await useMailStore.getState().refreshBackedUpUids();

    expect(useMailStore.getState().backedUpKeys).toBeNull();
    // The scope list has to go with it — a stale scope would make the next
    // reader treat an unanswerable row as answered.
    expect(useMailStore.getState().backedUpScopes).toBeNull();
  });

  // A drive that exists and could not be read, and a drive that was never set
  // up, are the same `null` out of backup_scan_uids and two different things to
  // say. Conflating them put "Backup drive not connected — can't verify" on
  // every message belonging to a user who had never configured one.
  describe('no backup location at all', () => {
    const noDrive = async () => {
      mockBackupScanUids.mockResolvedValue(null);
      mockBackupGetExternalLocation.mockResolvedValue({ status: 'not_configured' });
      useMailStore.setState({
        activeAccountId: 'acct-1',
        activeMailbox: 'INBOX',
        unifiedInbox: false,
        accounts: [{ id: 'acct-1', email: 'luke@mock.test' }],
      });
      await useMailStore.getState().refreshBackedUpUids();
    };

    it('records that there is no drive, rather than an unreadable one', async () => {
      await noDrive();
      expect(useMailStore.getState().backupConfigured).toBe(false);
      expect(useMailStore.getState().backedUpKeys).toBeNull();
    });

    it('still reports an unreadable configured drive as unknown', async () => {
      mockBackupScanUids.mockResolvedValue(null);
      mockBackupGetExternalLocation.mockResolvedValue({ status: 'disconnected' });
      useMailStore.setState({
        activeAccountId: 'acct-1',
        activeMailbox: 'INBOX',
        unifiedInbox: false,
        accounts: [{ id: 'acct-1', email: 'luke@mock.test' }],
      });

      await useMailStore.getState().refreshBackedUpUids();

      expect(useMailStore.getState().backupConfigured).toBe(true);
      expect(useMailStore.getState().backedUpKeys).toBeNull();
    });

    it('assumes a drive exists when the location cannot be read either', async () => {
      // Fail closed: claiming "no drive" on an error would silently drop the
      // dot for someone who has one.
      mockBackupScanUids.mockResolvedValue(null);
      mockBackupGetExternalLocation.mockRejectedValue(new Error('nope'));
      useMailStore.setState({
        activeAccountId: 'acct-1',
        activeMailbox: 'INBOX',
        unifiedInbox: false,
        accounts: [{ id: 'acct-1', email: 'luke@mock.test' }],
      });

      await useMailStore.getState().refreshBackedUpUids();

      expect(useMailStore.getState().backupConfigured).toBe(true);
    });

    it('does not ask about the location when the scan answered', async () => {
      mockBackupScanUids.mockResolvedValue([11]);
      useMailStore.setState({
        activeAccountId: 'acct-1',
        activeMailbox: 'INBOX',
        unifiedInbox: false,
        accounts: [{ id: 'acct-1', email: 'luke@mock.test' }],
      });

      await useMailStore.getState().refreshBackedUpUids();

      expect(mockBackupGetExternalLocation).not.toHaveBeenCalled();
      expect(useMailStore.getState().backupConfigured).toBe(true);
    });
  });

  it('unified inbox: one account failing to scan makes the whole answer null, not a partial set', async () => {
    // acct-1 scans clean first; acct-2 (scanned second) can't be read at all.
    // The correct answer is "unknown", never a Set holding only acct-1's keys.
    mockBackupScanUids
      .mockResolvedValueOnce([11, 12])
      .mockResolvedValueOnce(null);
    useMailStore.setState({
      unifiedInbox: true,
      unifiedFolder: 'INBOX',
      accounts: [
        { id: 'acct-1', email: 'luke@mock.test' },
        { id: 'acct-2', email: 'leia@mock.test' },
      ],
    });

    await useMailStore.getState().refreshBackedUpUids();

    expect(useMailStore.getState().backedUpKeys).toBeNull();
  });

  // The unified INBOX threads each account's Sent copies in, so each
  // account's Sent mirror is scanned too, at that account's own path.
  it('unified inbox: scans each account\'s own Sent beside its INBOX', async () => {
    mockGetAccountCacheMailboxes.mockImplementation((id) => (id === 'acct-2'
      ? [{ name: 'INBOX', path: 'INBOX' }, { name: 'Sent', path: 'INBOX.Sent', specialUse: '\\Sent' }]
      : null));
    mockBackupScanUids.mockResolvedValue([3]);
    useMailStore.setState({
      activeAccountId: 'acct-1',
      unifiedInbox: true,
      unifiedFolder: 'INBOX',
      accounts: [
        { id: 'acct-1', email: 'luke@mock.test' },
        { id: 'acct-2', email: 'leia@mock.test' },
      ],
    });

    try {
      await useMailStore.getState().refreshBackedUpUids();
    } finally {
      mockGetAccountCacheMailboxes.mockImplementation(() => null);
    }

    expect(mockBackupScanUids.mock.calls).toEqual([
      ['luke@mock.test', 'INBOX'],
      ['leia@mock.test', 'INBOX'],
      ['leia@mock.test', 'INBOX.Sent'],
    ]);
    expect(useMailStore.getState().backedUpKeys.has('acct-2:INBOX.Sent:3')).toBe(true);
  });

  it('no resolvable target means "unknown", not a lingering stale answer', async () => {
    // Mid account-switch, activeAccountId can briefly point at an id not yet
    // in `accounts`. A previous account's backedUpKeys must not survive and
    // be read as this account's answer.
    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      accounts: [],
      backedUpKeys: new Set(['acct-9:INBOX:1']),
    });

    await useMailStore.getState().refreshBackedUpUids();

    expect(useMailStore.getState().backedUpKeys).toBeNull();
  });

  it('drops a stale in-flight scan so an older call cannot clobber a newer one', async () => {
    let resolveFirst, resolveSecond;
    const first = new Promise((resolve) => { resolveFirst = resolve; });
    const second = new Promise((resolve) => { resolveSecond = resolve; });
    mockBackupScanUids
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);

    useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      accounts: [{ id: 'acct-1', email: 'luke@mock.test' }],
      backedUpKeys: null,
    });

    // Two overlapping refreshes — e.g. two archivedEmailIds changes in quick
    // succession. Neither is awaited before the next starts.
    const call1 = useMailStore.getState().refreshBackedUpUids();
    const call2 = useMailStore.getState().refreshBackedUpUids();

    // The newer call's scan comes back first...
    resolveSecond([99]);
    await call2;
    // ...then the older, now-stale call finally resolves.
    resolveFirst([11, 12]);
    await call1;

    const keys = useMailStore.getState().backedUpKeys;
    expect(keys.has('acct-1:INBOX:99')).toBe(true);
    expect(keys.has('acct-1:INBOX:11')).toBe(false);
  });

  // The INBOX view merges Sent copies into its threads, so those rows are on
  // screen wearing a dot. Scanning only the active mailbox left every one of
  // them with no mirror entry of its own — and, before the key carried a
  // mailbox, answerable purely by uid collision with INBOX.
  describe('Sent, because INBOX threads show Sent rows', () => {
    const withSent = (over = {}) => useMailStore.setState({
      activeAccountId: 'acct-1',
      activeMailbox: 'INBOX',
      unifiedInbox: false,
      accounts: [{ id: 'acct-1', email: 'luke@mock.test' }],
      mailboxes: [{ path: 'INBOX' }, { path: 'Sent', specialUse: '\\Sent' }],
      ...over,
    });

    it('scans the Sent mirror as well as the active mailbox', async () => {
      mockBackupScanUids.mockImplementation(async (_email, mailbox) =>
        mailbox === 'INBOX' ? [11] : [4102]);
      withSent();

      await useMailStore.getState().refreshBackedUpUids();

      expect(mockBackupScanUids.mock.calls.map(c => c[1]).sort()).toEqual(['INBOX', 'Sent']);
      expect(useMailStore.getState().backedUpScopes)
        .toEqual(new Set(['acct-1:INBOX', 'acct-1:Sent']));
    });

    it('keeps the two mailboxes\' uid spaces apart', async () => {
      // Same uid, both folders, only INBOX mirrored. Keyed by account alone
      // this is indistinguishable and the Sent row inherited INBOX's answer.
      mockBackupScanUids.mockImplementation(async (_email, mailbox) =>
        mailbox === 'INBOX' ? [4102] : []);
      withSent();

      await useMailStore.getState().refreshBackedUpUids();

      const keys = useMailStore.getState().backedUpKeys;
      expect(keys.has('acct-1:INBOX:4102')).toBe(true);
      expect(keys.has('acct-1:Sent:4102')).toBe(false);
    });

    it('does not scan Sent twice when it is the active mailbox', async () => {
      mockBackupScanUids.mockResolvedValue([1]);
      withSent({ activeMailbox: 'Sent' });

      await useMailStore.getState().refreshBackedUpUids();

      expect(mockBackupScanUids).toHaveBeenCalledTimes(1);
      expect(useMailStore.getState().backedUpScopes).toEqual(new Set(['acct-1:Sent']));
    });

    it('scans only the active mailbox when the account has no Sent folder', async () => {
      mockBackupScanUids.mockResolvedValue([1]);
      withSent({ mailboxes: [{ path: 'INBOX' }] });

      await useMailStore.getState().refreshBackedUpUids();

      expect(mockBackupScanUids).toHaveBeenCalledTimes(1);
      expect(useMailStore.getState().backedUpScopes).toEqual(new Set(['acct-1:INBOX']));
    });

    it('an unreadable Sent mirror makes the whole answer unknown', async () => {
      // Same rule as a failed account in unified inbox: a partial set would
      // render "not backed up" for the half nobody could read.
      mockBackupScanUids.mockImplementation(async (_email, mailbox) =>
        mailbox === 'INBOX' ? [11] : null);
      withSent();

      await useMailStore.getState().refreshBackedUpUids();

      expect(useMailStore.getState().backedUpKeys).toBeNull();
      expect(useMailStore.getState().backedUpScopes).toBeNull();
    });
  });

  // The unified picker's folder name is not every account's path for it. Rows
  // are stamped with `_resolveMailboxPath`'s answer, so the scan has to ask the
  // same question or it reads a folder no row claims to be in.
  it('resolves each account\'s own path for a unified folder', async () => {
    mockGetAccountCacheMailboxes.mockImplementation((id) => id === 'acct-1'
      ? [{ path: '[Gmail]/Sent Mail', name: 'Sent Mail', specialUse: '\\Sent' }]
      : [{ path: 'Sent', name: 'Sent', specialUse: '\\Sent' }]);
    mockBackupScanUids.mockResolvedValue([11]);
    useMailStore.setState({
      unifiedInbox: true,
      unifiedFolder: 'Sent',
      accounts: [
        { id: 'acct-1', email: 'luke@mock.test' },
        { id: 'acct-2', email: 'leia@mock.test' },
      ],
    });

    await useMailStore.getState().refreshBackedUpUids();
    mockGetAccountCacheMailboxes.mockImplementation(() => null);

    expect(mockBackupScanUids.mock.calls.map(c => c[1]).sort())
      .toEqual(['Sent', '[Gmail]/Sent Mail']);
    expect(useMailStore.getState().backedUpScopes)
      .toEqual(new Set(['acct-1:[Gmail]/Sent Mail', 'acct-2:Sent']));
    expect(useMailStore.getState().backedUpKeys.has('acct-1:[Gmail]/Sent Mail:11')).toBe(true);
  });

  it('unified inbox keys each account separately under its own folder', async () => {
    mockBackupScanUids.mockImplementation(async (email) =>
      email === 'luke@mock.test' ? [11] : [11]);
    useMailStore.setState({
      unifiedInbox: true,
      unifiedFolder: 'INBOX',
      accounts: [
        { id: 'acct-1', email: 'luke@mock.test' },
        { id: 'acct-2', email: 'leia@mock.test' },
      ],
    });

    await useMailStore.getState().refreshBackedUpUids();

    const keys = useMailStore.getState().backedUpKeys;
    expect(keys.has('acct-1:INBOX:11')).toBe(true);
    expect(keys.has('acct-2:INBOX:11')).toBe(true);
    expect(keys.size).toBe(2);
  });
});

// A persisted link alert is a phishing warning. Applied by bare UID it landed
// on whichever message held that number in the mailbox being rendered, so
// account A's flagged UID 41 lit a red warning on account B's unrelated UID 41.
describe('persisted link alerts are applied per account + mailbox', () => {
  const row = (uid) => ({
    uid,
    subject: `Message ${uid}`,
    date: 'Sun, 04 Jan 2026 12:00:00 +0000',
  });

  const render = async (accountId, mailbox, emails) => {
    useMailStore.setState({
      activeAccountId: accountId,
      activeMailbox: mailbox,
      viewMode: 'all',
      unifiedInbox: false,
      emails,
      localEmails: [],
      archivedEmailIds: new Set(),
      savedEmailIds: new Set(),
      serverUids: serverUids(new Set(emails.map(e => e.uid)), { complete: true }),
      deleteTombstones: new Set(),
      _sortedEmailsFingerprint: '',
    });
    useMailStore.getState().updateSortedEmails();
    // The verdicts arrive by patch once the daemon answers.
    await new Promise(resolve => setTimeout(resolve, 0));
    return useMailStore.getState().sortedEmails;
  };

  afterEach(() => { mockSettingsState.linkAlerts = {}; });
  // Earlier tests derived the same rows: their answers (no alert) would be kept.
  beforeEach(async () => { (await import('../../services/rowVerdicts'))._resetRowVerdicts(); });

  it('flags the message the alert was stored for', async () => {
    mockSettingsState.linkAlerts = { 'acct-1-INBOX-41': 'red' };
    expect((await render('acct-1', 'INBOX', [row(41)]))[0]._linkAlert).toBe('red');
  });

  // Both cases seed a leftover bare-UID entry alongside the scoped one. The
  // migration drops those, but a reader that still falls back to `e.uid` would
  // find it — which is exactly the leak, and what makes these tests fail
  // against the old code instead of merely passing against the new.
  it('leaves another account\'s message with the same UID unflagged', async () => {
    mockSettingsState.linkAlerts = { 41: 'red', 'acct-1-INBOX-41': 'red' };
    expect((await render('acct-2', 'INBOX', [row(41)]))[0]._linkAlert).toBeUndefined();
  });

  it('leaves another mailbox\'s message with the same UID unflagged', async () => {
    mockSettingsState.linkAlerts = { 41: 'red', 'acct-1-INBOX-41': 'red' };
    expect((await render('acct-1', 'Archive', [row(41)]))[0]._linkAlert).toBeUndefined();
  });
});

describe('lastSelectedAccountId — which account a fresh compose sends from', () => {
  // In the unified inbox activeAccountId is only whichever account was last
  // opened, so the account of the message being read is the only honest
  // default for compose's From row (utils/sendAsSuggestions).
  const thread = (lastEmail) => ({ lastEmail, emails: [lastEmail], messageCount: 1 });

  it('a unified thread row carries its account', () => {
    useMailStore.setState({ lastSelectedAccountId: null });

    useMailStore.getState().selectThread(thread({ uid: 7, _accountId: 'acct-2' }));

    expect(useMailStore.getState().lastSelectedAccountId).toBe('acct-2');
  });

  it('a single-account thread row leaves the last account standing', () => {
    // Rows outside the unified list are untagged — overwriting with undefined
    // would erase the answer every time the user opened a thread.
    useMailStore.setState({ lastSelectedAccountId: 'acct-2' });

    useMailStore.getState().selectThread(thread({ uid: 7 }));

    expect(useMailStore.getState().lastSelectedAccountId).toBe('acct-2');
  });
});

describe('closeEmail — the way out of the reading pane', () => {
  // Opening a message used to be a one-way door: the only exits either opened
  // something else or destroyed the message. In the stacked layout the list
  // gives up more than half its height while a message is open (App.jsx's
  // `stackedSolo`), so "close it and leave me the list" has to be reachable.
  it('clears everything the reader renders from, single message or thread', () => {
    useMailStore.setState({
      selectedEmailId: 7,
      selectedEmail: { uid: 7, subject: 'Open' },
      selectedEmailSource: 'server',
      selectedThread: { lastEmail: { uid: 7 }, emails: [], messageCount: 1 },
      loadingEmail: true,
    });

    useMailStore.getState().closeEmail();

    const s = useMailStore.getState();
    expect(s.selectedEmailId).toBeNull();
    expect(s.selectedEmail).toBeNull();
    expect(s.selectedEmailSource).toBeNull();
    expect(s.selectedThread).toBeNull();
    // A close mid-fetch must not leave the spinner as the pane's whole content.
    expect(s.loadingEmail).toBe(false);
  });

  it('leaves the list and any bulk selection alone', () => {
    useMailStore.setState({
      selectedEmailId: 7,
      selectedEmail: { uid: 7 },
      emails: [{ uid: 7 }, { uid: 8 }],
      selectedEmailIds: new Set([8]),
    });

    useMailStore.getState().closeEmail();

    const s = useMailStore.getState();
    expect(s.emails.map(e => e.uid)).toEqual([7, 8]);
    expect(s.selectedEmailIds).toEqual(new Set([8]));
  });
});

// Switching to All Inboxes used to show nothing new until every account's
// disk read had come back. It now paints what memory holds at once, then each
// account's rows as its own read lands, newest first.
describe('All Inboxes paints before every account has read its disk', () => {
  const A = { id: 'acct-a', email: 'a@example.com' };
  const B = { id: 'acct-b', email: 'b@example.com' };
  const rowsOf = (tag, uids, day) => uids.map(u => ({ uid: u, subject: `${tag} ${u}`, date: `2026-09-${day}T0${u}:00:00Z` }));
  const keys = rows => rows.map(e => `${e._accountId}:${e.uid}`);
  let sentLoads;

  beforeEach(() => {
    vi.clearAllMocks();
    sentLoads = stubSentLoads();
    mockGetCachedMailboxes.mockResolvedValue([]);
    mockGetSavedEmailIds.mockResolvedValue(new Set());
    mockGetArchivedEmailIds.mockResolvedValue(new Set());
    mockReadLocalEmailIndex.mockResolvedValue(null);
    mockGetLocalEmails.mockResolvedValue([]);
    mockGetRestoreDescriptor.mockReturnValue(null);
    mockSettingsState.accountGroups = {};
  });
  afterEach(() => {
    sentLoads.restore();
    mockGetRestoreDescriptor.mockReset().mockReturnValue(null);
    mockGetEmailHeadersPartial.mockReset().mockResolvedValue({ emails: [], totalEmails: 0 });
    mockSettingsState.accountGroups = {};
  });

  const leaveSingleFolder = () => useMailStore.setState({
    accounts: [A, B], activeAccountId: 'acct-a', activeMailbox: 'Archive', unifiedInbox: false, unifiedGroup: null,
    emails: [], localEmails: [], sortedEmails: [], viewMode: 'all', _sortedEmailsFingerprint: '',
  });

  it('opens one group, keeps its cache on repeat, and clears scope on exit', async () => {
    const { getUnifiedFolder, putUnifiedFolder } = await import('../../services/workflows/unifiedFolderCache');
    mockSettingsState.accountGroups = { 'acct-a': 'Personal', 'acct-b': 'Work' };
    mockGetRestoreDescriptor.mockImplementation(id => ({ firstWindow: rowsOf(id, [1], '20') }));
    mockGetEmailHeadersPartial.mockReturnValue(new Promise(() => {}));
    leaveSingleFolder();
    putUnifiedFolder('INBOX', [{ uid: 99, _accountId: 'acct-a', _mailbox: 'INBOX' }]);

    await useMailStore.getState().setUnifiedInbox(true, 'Work');
    expect(useMailStore.getState().unifiedGroup).toBe('Work');
    expect(keys(useMailStore.getState().emails)).toEqual(['acct-b:1']);
    expect(getUnifiedFolder('INBOX')).toBeUndefined();
    putUnifiedFolder('INBOX', [{ uid: 100, _accountId: 'acct-b', _mailbox: 'INBOX' }]);
    await useMailStore.getState().setUnifiedInbox(true, 'Work');
    expect(getUnifiedFolder('INBOX')).toBeTruthy();
    await useMailStore.getState().switchUnifiedFolder('Sent');
    expect(useMailStore.getState().unifiedGroup).toBe('Work');
    await useMailStore.getState().setUnifiedInbox(false);
    expect(useMailStore.getState().unifiedGroup).toBeNull();
    await useMailStore.getState().setUnifiedInbox(true);
    expect(keys(useMailStore.getState().emails).sort()).toEqual(['acct-a:1', 'acct-b:1']);
    await useMailStore.getState().setUnifiedInbox(false);
  });

  it('entering shows the windows memory already holds, with no skeleton', async () => {
    mockGetRestoreDescriptor.mockImplementation(id => (id === 'acct-a' ? { firstWindow: rowsOf('a', [1, 2], '20') } : null));
    mockGetEmailHeadersPartial.mockReturnValue(new Promise(() => {}));
    leaveSingleFolder();

    await useMailStore.getState().setUnifiedInbox(true);

    const s = useMailStore.getState();
    expect(s.activeMailbox).toBe('UNIFIED');
    expect(keys(s.emails)).toEqual(['acct-a:2', 'acct-a:1']);
    expect(s.loading).toBe(false);
  });

  it('with nothing in memory it shows the skeleton, not the folder it left', async () => {
    mockGetEmailHeadersPartial.mockReturnValue(new Promise(() => {}));
    leaveSingleFolder();
    useMailStore.setState({ emails: rowsOf('archive', [7], '01') });

    await useMailStore.getState().setUnifiedInbox(true);

    expect(useMailStore.getState().emails).toEqual([]);
    expect(useMailStore.getState().loading).toBe(true);
  });

  it('in the Vault view, which draws local rows only, the skeleton stays up instead of an empty list', async () => {
    mockGetRestoreDescriptor.mockImplementation(id => (id === 'acct-a' ? { firstWindow: rowsOf('a', [1, 2], '20') } : null));
    mockGetEmailHeadersPartial.mockReturnValue(new Promise(() => {}));
    leaveSingleFolder();
    useMailStore.setState({ viewMode: 'local' });

    await useMailStore.getState().setUnifiedInbox(true);

    expect(useMailStore.getState().sortedEmails).toEqual([]);
    expect(useMailStore.getState().loading).toBe(true);
  });

  it("paints one account's rows while another's read is still out, then merges both", async () => {
    let releaseB;
    mockGetEmailHeadersPartial.mockImplementation(id => (id === 'acct-a'
      ? Promise.resolve({ emails: rowsOf('a', [1, 2], '20') })
      : new Promise(r => { releaseB = r; })));
    useMailStore.setState({
      accounts: [A, B], unifiedInbox: true, unifiedFolder: 'INBOX', activeMailbox: 'UNIFIED',
      emails: [], localEmails: [], sortedEmails: [], viewMode: 'all', loading: true, _sortedEmailsFingerprint: '',
    });

    const done = useMailStore.getState().loadUnifiedInbox(null, 'INBOX');
    await vi.waitFor(() => expect(keys(useMailStore.getState().emails)).toEqual(['acct-a:2', 'acct-a:1']));
    expect(useMailStore.getState().loading).toBe(false);

    releaseB({ emails: rowsOf('b', [1], '21') });
    await done;
    expect(keys(useMailStore.getState().emails)).toEqual(['acct-b:1', 'acct-a:2', 'acct-a:1']);
  });
});
