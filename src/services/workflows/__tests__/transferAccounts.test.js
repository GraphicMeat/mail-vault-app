import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ status: 'empty', existing: [], settings: {}, theme: { theme: 'dark' } }));

const daemonReplies = async (method) => {
  if (method === 'transfer.export') return { data: 'QkFTRTY0' };
  if (method === 'transfer.apply_config') return { tagsAdded: 0, fieldsAdded: 0, viewsAdded: 0, rulesAdded: 0, aiKeyStored: false, aiKeyError: false };
  return {};
};
const mockDaemonCall = vi.fn(daemonReplies);
vi.mock('../../daemonClient', () => ({ daemonCall: (...a) => mockDaemonCall(...a) }));

const mockSaveAccounts = vi.fn(async entries => {
  if (h.status !== 'granted' && h.status !== 'empty') throw new Error('E_KEYCHAIN_UNAVAILABLE');
  return { accepted: entries.map(a => a.id), skipped: {} };
});
vi.mock('../../db', () => ({
  getAccounts: vi.fn(async () => h.existing),
  saveAccounts: (...a) => mockSaveAccounts(...a),
  accountLogicalKey: (a) => `${(a.email || '').toLowerCase()}@${(a.imapHost || a.oauth2Provider || '').toLowerCase()}`,
}));
vi.mock('../../keychainSession', () => ({ getStatus: () => h.status, E_KEYCHAIN_UNAVAILABLE: 'E_KEYCHAIN_UNAVAILABLE' }));

const mockSetSettings = vi.fn((patch) => Object.assign(h.settings, patch));
vi.mock('../../../stores/settingsStore', () => ({
  useSettingsStore: { getState: () => h.settings, getInitialState: () => ({}), setState: (...a) => mockSetSettings(...a) },
  hasPremiumAccess: () => false,
  // The override, else a stand-in for the hashed default.
  getAccountColor: (colors, a) => colors[a.id] || `#hash-${a.email}`,
}));
vi.mock('../../../stores/themeStore', () => ({ useThemeStore: { getState: () => ({ ...h.theme, setTheme: vi.fn() }) } }));
const mockFlush = vi.fn(async () => {});
vi.mock('../../../stores/safeStorage', () => ({ flushSafeStorage: (...a) => mockFlush(...a) }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: async () => '9.9.9' }));

const { exportTransfer, applyImport, planImport, phoneQr } = await import('../transferAccounts');

const acct = (id, email, extra = {}) => ({ id, email, imapHost: 'imap.x.test', password: 'pw', ...extra });

function bundleOf(accounts, signatures = {}) {
  return {
    formatVersion: 1,
    accounts,
    accountSettings: { signatures },
    accountOrder: accounts.map(a => a.id),
    appSettings: { undoSendDelay: 5 },
    theme: 'light',
    appConfig: { tags: [] },
    aiEndpointKey: null,
  };
}

beforeEach(() => {
  // Reset, not clear: a mockImplementationOnce a failed test never consumed
  // must not answer the next test's first call.
  mockDaemonCall.mockReset().mockImplementation(daemonReplies);
  mockSaveAccounts.mockClear();
  mockSetSettings.mockClear();
  h.status = 'empty';
  h.existing = [];
  for (const k of Object.keys(h.settings)) delete h.settings[k];
  Object.assign(h.settings, { signatures: {}, accountOrder: [], notificationSettings: { accounts: {} }, noteAccountAdded: vi.fn() });
});

describe('applyImport', () => {
  it('saves every new selected account in ONE batch, keeping their ids', async () => {
    const accounts = [acct('a', 'a@x.test'), acct('b', 'b@x.test'), acct('c', 'c@x.test')];
    const res = await applyImport(bundleOf(accounts), { selectedIds: ['a', 'b', 'c'], applyAppSettings: false });

    expect(mockSaveAccounts).toHaveBeenCalledTimes(1);
    expect(mockSaveAccounts.mock.calls[0][0].map(a => a.id)).toEqual(['a', 'b', 'c']);
    expect(res).toEqual({ imported: 3, aiKeyError: false, contactsError: false, settingsError: false });
    expect(mockDaemonCall).not.toHaveBeenCalled();
  });

  it('rejects with E_KEYCHAIN_UNAVAILABLE on a denied keychain and applies nothing', async () => {
    h.status = 'denied';
    const b = bundleOf([acct('a', 'a@x.test')], { a: { html: 'sig' } });
    await expect(applyImport(b, { selectedIds: ['a'], applyAppSettings: true })).rejects.toThrow(/^E_KEYCHAIN_UNAVAILABLE/);
    expect(mockSetSettings).not.toHaveBeenCalled();
    expect(mockDaemonCall).not.toHaveBeenCalled();
  });

  it('maps a duplicate (same logical key) to the existing id, never saves it, and drops its settings', async () => {
    h.existing = [acct('local-1', 'DUP@x.test')];
    const b = bundleOf([acct('file-1', 'dup@x.test'), acct('n', 'new@x.test')], {
      'file-1': { html: 'dup sig' }, n: { html: 'new sig' },
    });
    await applyImport(b, { selectedIds: ['file-1', 'n'], applyAppSettings: true });

    expect(mockSaveAccounts.mock.calls[0][0].map(a => a.id)).toEqual(['n']);
    expect(h.settings.signatures).toEqual({ n: { html: 'new sig' } });
    const call = mockDaemonCall.mock.calls.find(([m]) => m === 'transfer.apply_config');
    expect(call[1].accountMap).toEqual({ 'file-1': 'local-1', n: 'n' });
    expect(call[1].appConfig).toEqual({ tags: [] });
    expect('aiEndpointKey' in call[1] && call[1].aiEndpointKey !== undefined).toBe(false);
  });

  it('gives an id collision with a different account a fresh id and re-keys its signature', async () => {
    h.existing = [acct('same', 'someone-else@x.test')];
    const b = bundleOf([acct('same', 'me@x.test')], { same: { html: 'my sig' } });
    await applyImport(b, { selectedIds: ['same'], applyAppSettings: false });

    const saved = mockSaveAccounts.mock.calls[0][0][0];
    expect(saved.id).not.toBe('same');
    expect(saved.email).toBe('me@x.test');
    expect(h.settings.signatures).toEqual({ [saved.id]: { html: 'my sig' } });
    expect(h.settings.accountOrder).toEqual(['same', saved.id]);
  });

  it('skips unselected accounts and surfaces aiKeyError as a soft warning', async () => {
    mockDaemonCall.mockImplementationOnce(async () => ({ aiKeyStored: false, aiKeyError: true }));
    const b = bundleOf([acct('a', 'a@x.test'), acct('b', 'b@x.test')]);
    b.aiEndpointKey = 'sk-test';
    const res = await applyImport(b, { selectedIds: ['b'], applyAppSettings: true });

    expect(mockSaveAccounts.mock.calls[0][0].map(a => a.id)).toEqual(['b']);
    expect(res).toEqual({ imported: 1, aiKeyError: true, contactsError: false, settingsError: false });
    expect(mockDaemonCall.mock.calls[0][1].accountMap).toEqual({ b: 'b' });
    expect(mockDaemonCall.mock.calls[0][1].aiEndpointKey).toBe('sk-test');
  });
});

describe('applyImport starts the daily tips', () => {
  it('as an added account does, before the settings reach disk', async () => {
    await applyImport(bundleOf([acct('a', 'a@x.test')]), { selectedIds: ['a'], applyAppSettings: false });
    expect(h.settings.noteAccountAdded).toHaveBeenCalledTimes(1);
    expect(h.settings.noteAccountAdded.mock.invocationCallOrder.at(-1)).toBeLessThan(mockFlush.mock.invocationCallOrder.at(-1));
  });

  it('not when every account in the file was already here', async () => {
    h.existing = [acct('a', 'a@x.test')];
    await applyImport(bundleOf([acct('a', 'a@x.test')]), { selectedIds: ['a'], applyAppSettings: false });
    expect(h.settings.noteAccountAdded).not.toHaveBeenCalled();
  });
});

describe('applyImport soft failures', () => {
  it('surfaces contactsError as a soft warning, the accounts still saved', async () => {
    mockDaemonCall.mockImplementationOnce(async () => ({ aiKeyError: false, contactsError: true }));
    const res = await applyImport(bundleOf([acct('a', 'a@x.test')]), { selectedIds: ['a'], applyAppSettings: true });
    expect(res).toEqual({ imported: 1, aiKeyError: false, contactsError: true, settingsError: false });
  });

  it('resolves with settingsError when the settings file write fails, still running apply_config', async () => {
    mockFlush.mockRejectedValueOnce('Failed to write settings: disk full');
    const res = await applyImport(bundleOf([acct('a', 'a@x.test')]), { selectedIds: ['a'], applyAppSettings: true });
    expect(res).toEqual({ imported: 1, aiKeyError: false, contactsError: false, settingsError: true });
    expect(mockDaemonCall.mock.calls.map(([m]) => m)).toEqual(['transfer.apply_config']);
  });

  it('passes an E_KEYCHAIN_WRITE rejection from saveAccounts straight through, applying nothing', async () => {
    mockSaveAccounts.mockRejectedValueOnce(new Error('E_KEYCHAIN_WRITE: Failed to store credentials'));
    await expect(applyImport(bundleOf([acct('a', 'a@x.test')]), { selectedIds: ['a'], applyAppSettings: true }))
      .rejects.toThrow(/^E_KEYCHAIN_WRITE: /);
    expect(mockSetSettings).not.toHaveBeenCalled();
    expect(mockDaemonCall).not.toHaveBeenCalled();
  });
});

describe('planImport', () => {
  it('flags accounts already on this machine', () => {
    const { rows } = planImport(bundleOf([acct('f1', 'a@x.test'), acct('f2', 'b@x.test')]), [acct('local', 'A@x.test')]);
    expect(rows).toEqual([
      { fileId: 'f1', email: 'a@x.test', provider: 'imap.x.test', alreadyAdded: true, targetId: 'local' },
      { fileId: 'f2', email: 'b@x.test', provider: 'imap.x.test', alreadyAdded: false, targetId: null },
    ]);
  });
});

describe('exportTransfer', () => {
  it('rejects with E_KEYCHAIN_UNAVAILABLE unless the keychain read was granted, without calling the daemon', async () => {
    h.status = 'denied';
    await expect(exportTransfer({ accountIds: ['a'], includeAppSettings: true, password: 'x'.repeat(12) }))
      .rejects.toThrow(/^E_KEYCHAIN_UNAVAILABLE/);
    expect(mockDaemonCall).not.toHaveBeenCalled();
  });

  it('exports on an "empty" keychain read too (no stored credentials yet is not a failed read)', async () => {
    h.status = 'empty';
    h.existing = [acct('a', 'a@x.test')];
    const data = await exportTransfer({ accountIds: ['a'], includeAppSettings: false, password: 'x'.repeat(12) });
    expect(data).toBe('QkFTRTY0');
    expect(mockDaemonCall).toHaveBeenCalled();
  });

  it('sends only the chosen accounts and nulls app settings when excluded', async () => {
    h.status = 'granted';
    h.existing = [acct('a', 'a@x.test'), acct('b', 'b@x.test')];
    h.settings.signatures = { a: { html: 'A' }, b: { html: 'B' } };
    h.settings.undoSendDelay = 7;
    const data = await exportTransfer({ accountIds: ['a'], includeAppSettings: false, password: 'x'.repeat(12) });

    expect(data).toBe('QkFTRTY0');
    const [method, params] = mockDaemonCall.mock.calls[0];
    expect(method).toBe('transfer.export');
    expect(params.includeAppConfig).toBe(false);
    expect(params.bundle.accounts.map(a => a.id)).toEqual(['a']);
    expect(params.bundle.accountSettings.signatures).toEqual({ a: { html: 'A' } });
    expect(params.bundle.appSettings).toBeNull();
    expect(params.bundle.theme).toBeNull();
    expect(params.bundle.appVersion).toBe('9.9.9');
  });
});

describe('phoneQr', () => {
  it('sends the accounts in the desktop order, each with the color it shows', async () => {
    h.existing = [acct('a', 'a@x.test'), acct('b', 'b@x.test'), acct('c', 'c@x.test')];
    // The store's own sort: listed ids first, the rest after in their order.
    const getOrderedAccounts = (list) => {
      const at = new Map(h.settings.accountOrder.map((id, i) => [id, i]));
      return [...list].sort((x, y) => (at.get(x.id) ?? Infinity) - (at.get(y.id) ?? Infinity));
    };
    Object.assign(h.settings, { accountOrder: ['c', 'a'], accountColors: { a: '#ec4899' }, getOrderedAccounts });
    await phoneQr({ password: 'correct horse battery' });
    const [method, params] = mockDaemonCall.mock.calls[0];
    expect(method).toBe('transfer.phone_qr');
    expect(params.accounts.map(a => [a.id, a.color])).toEqual([['c', '#hash-c@x.test'], ['a', '#ec4899'], ['b', '#hash-b@x.test']]);
    expect(h.existing.every(a => !('color' in a))).toBe(true);
  });

  it('sends the account groups 1:1: sidebar order, empty groups, look, fold and members by address', async () => {
    h.existing = [acct('a', 'a@x.test'), acct('b', 'b@x.test'), acct('c', 'c@x.test'), acct('d', 'd@x.test')];
    Object.assign(h.settings, {
      getOrderedAccounts: list => list,
      // Sidebar order follows the accounts: Home (b) comes before Work (c, d).
      accountGroups: { b: 'Home', c: 'Work', d: 'Work', gone: 'Ghost' },
      accountGroupList: ['Work', 'Home', 'Later'],
      accountGroupColors: { work: '#aa3300' },
      accountGroupIcons: { home: '🏠' },
      collapsedAccountGroups: { Work: true },
    });
    await phoneQr({ password: 'correct horse battery' });
    const [, params] = mockDaemonCall.mock.calls[0];
    expect(params.groups).toEqual({
      list: [
        { name: 'Home', color: null, icon: '🏠', collapsed: false },
        { name: 'Work', color: '#aa3300', icon: null, collapsed: true },
        { name: 'Later', color: null, icon: null, collapsed: false },
      ],
      members: [{ email: 'b@x.test', group: 'Home' }, { email: 'c@x.test', group: 'Work' }, { email: 'd@x.test', group: 'Work' }],
    });
  });

  it('sends no groups block when there is no group', async () => {
    h.existing = [acct('a', 'a@x.test')];
    Object.assign(h.settings, { getOrderedAccounts: list => list, accountGroups: {}, accountGroupList: [] });
    await phoneQr({ password: 'correct horse battery' });
    expect(mockDaemonCall.mock.calls[0][1].groups).toBeUndefined();
  });

  it('sends the Custom palette with its colours and the look settings the phone shares by name', async () => {
    h.existing = [acct('a', 'a@x.test')];
    h.theme = { theme: 'dark', palette: 'custom', customPalette: { dark: { seed: { bg: '#101010' } } } };
    Object.assign(h.settings, { getOrderedAccounts: list => list, refreshInterval: 15, emailListStyle: 'default', layoutMode: 'two-column', sidebarGroupStyle: 'bubble' });
    try {
      await phoneQr({ password: 'correct horse battery' });
    } finally {
      h.theme = { theme: 'dark' };
    }
    const { settings } = mockDaemonCall.mock.calls[0][1];
    expect(settings.palette).toBe('custom');
    expect(settings.customPalette).toEqual({ dark: { seed: { bg: '#101010' } } });
    expect(settings.prefs).toMatchObject({ refreshInterval: 15, emailListStyle: 'default', layoutMode: 'two-column', sidebarGroupStyle: 'bubble' });
  });
  it('sends desktop\'s sidebar layout, and a hide pick of every view as null', async () => {
    h.existing = [acct('a', 'a@x.test')];
    Object.assign(h.settings, { getOrderedAccounts: list => list, sidebarShortcutsAt: 'bottom', sidebarFooter: false, hideViewMail: true, hideViewMailViews: null });
    try {
      await phoneQr({ password: 'correct horse battery' });
    } finally {
      for (const k of ['sidebarShortcutsAt', 'sidebarFooter', 'hideViewMail', 'hideViewMailViews']) delete h.settings[k];
    }
    const { settings } = mockDaemonCall.mock.calls[0][1];
    expect(settings.prefs).toMatchObject({ sidebarShortcutsAt: 'bottom', sidebarFooter: false, hideViewMail: true });
    // Null is desktop's "every view": it goes as null, not left out.
    expect(Object.hasOwn(settings.prefs, 'hideViewMailViews')).toBe(true);
    expect(settings.prefs.hideViewMailViews).toBeNull();
  });

  // The phone sets Premium up from the code: the website customer when this computer's Premium is a
  // website subscription, only the address when it is signed in by address, nothing otherwise (a
  // share reward or the dev override is not the phone's to take).
  describe('billing block', () => {
    const run = async (patch) => {
      h.existing = [acct('a', 'a@x.test')];
      Object.assign(h.settings, { getOrderedAccounts: list => list, ...patch });
      try {
        await phoneQr({ password: 'correct horse battery' });
      } finally {
        for (const k of Object.keys(patch)) delete h.settings[k];
      }
      return mockDaemonCall.mock.calls[0][1].billing;
    };
    const profile = (extra) => ({ customerId: 'cus_9', hasSubscription: true, status: 'active', premiumAccess: true, clientAccessGranted: true, ...extra });

    it('carries the customer and address of a website subscription', async () => {
      expect(await run({ billingEmail: 'payer@x.test', billingProfile: profile() })).toEqual({ customerId: 'cus_9', email: 'payer@x.test' });
    });
    it('carries the customer even when this computer lost its own device place', async () => {
      expect(await run({ billingEmail: 'payer@x.test', billingProfile: profile({ clientAccessGranted: false }) })).toEqual({ customerId: 'cus_9', email: 'payer@x.test' });
    });
    it('carries only the address when signed in without a customer id, or with no Premium', async () => {
      expect(await run({ billingEmail: 'payer@x.test', billingProfile: profile({ customerId: null }) })).toEqual({ email: 'payer@x.test' });
      expect(await run({ billingEmail: 'payer@x.test', billingProfile: profile({ status: 'canceled', premiumAccess: false }) })).toEqual({ email: 'payer@x.test' });
    });
    it('carries nothing without a billing address or profile', async () => {
      expect(await run({ billingEmail: '', billingProfile: null, shareGrant: { expiresAt: Date.now() + 1e9 } })).toBeUndefined();
    });
  });
});
