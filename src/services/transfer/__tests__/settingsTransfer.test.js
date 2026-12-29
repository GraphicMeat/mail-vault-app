import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  settings: {},
  theme: { theme: 'light', setTheme: null, setPalette: vi.fn(), replaceCustomPalette: vi.fn() },
  flush: null,
}));
h.theme.setTheme = vi.fn((t) => { h.theme.theme = t; });
h.flush = vi.fn(async () => {});

vi.mock('../../../stores/settingsStore', () => ({
  useSettingsStore: {
    getState: () => h.settings,
    setState: (patch) => { Object.assign(h.settings, patch); },
  },
  hasPremiumAccess: (profile) => profile?.premiumAccess === true,
  FETCH_MODES: ['onDemand', 'keepRecent', 'indexOnly', 'hoarder'],
}));
vi.mock('../../../stores/themeStore', () => ({ useThemeStore: { getState: () => h.theme } }));
vi.mock('../../../stores/safeStorage', () => ({ flushSafeStorage: (...a) => h.flush(...a) }));

const { collectSettings, applySettings, GLOBAL_SETTINGS_ALLOWLIST } = await import('../settingsTransfer');

beforeEach(() => {
  h.flush.mockClear();
  h.theme.setTheme.mockClear();
  h.theme.theme = 'light';
  for (const k of Object.keys(h.settings)) delete h.settings[k];
  Object.assign(h.settings, {
    billingProfile: { customerId: 'cus_1' },
    backupSchedules: { A: { every: 'day' } },
    cleanupRules: [{ id: 'r1' }],
    undoSendDelay: 10,
    layoutMode: 'three-pane',
    signatures: { A: { html: 'sig A' }, B: { html: 'sig B' } },
    displayNames: { A: 'Alice', B: 'Bob' },
    sendAsAddresses: {},
    accountColors: { B: '#fff' },
    accountGroups: { A: 'Personal', B: 'Work' },
    hiddenAccounts: {},
    accountOrder: ['B', 'A'],
    notificationSettings: { enabled: true, sound: 'chime', accounts: { A: { enabled: false }, B: { enabled: true } }, mutedViewIds: [] },
  });
});

describe('collectSettings', () => {
  it('keeps fold state on this device', async () => {
    h.settings.collapsedAccountGroups = { Work: true };
    expect(JSON.stringify(collectSettings(['A']))).not.toContain('collapsedAccountGroups');
    await applySettings({ appSettings: { collapsedAccountGroups: 42 } }, {}, { applyGlobal: true });
    expect(h.settings.collapsedAccountGroups).toEqual({ Work: true });
  });
  it('carries the theme pick, the palette, and the per-account folder choices, re-keyed', async () => {
    const scope = id => JSON.stringify(['mailbox', id, 'INBOX', 'list', 'all', null]);
    const row = { row: { entries: [] } };
    Object.assign(h.theme, { themeMode: 'system', palette: 'custom', customPalette: { dark: { seed: { bg: '#111111' } } } });
    Object.assign(h.settings, {
      folderIconColors: { 'A|Work': '#ef4444', 'B|Work': '#22c55e' }, pinnedFolders: { A: ['Work'], B: ['X'] },
      swipeLeftAction: 'delete', holdExternalContent: true,
      quickActions: { defaults: {}, overrides: { [scope('A')]: row, [scope('B')]: row, [scope(null)]: row }, styleLinks: { global: false, overrides: { [scope('A')]: true } } },
    });
    const snap = JSON.parse(JSON.stringify(collectSettings(['A'])));
    expect(snap).toMatchObject({ theme: 'system', appSettings: { palette: 'custom', swipeLeftAction: 'delete', holdExternalContent: true } });
    expect(snap.accountSettings).toMatchObject({ folderIconColors: { 'A|Work': '#ef4444' }, pinnedFolders: { A: ['Work'] } });
    expect(JSON.stringify(snap)).not.toContain('B|Work');
    Object.assign(h.settings, { folderIconColors: { 'mine|X': '#3b82f6' }, pinnedFolders: {}, swipeLeftAction: 'archive', quickActions: undefined });
    await applySettings(snap, { A: 'new' }, { applyGlobal: true });
    expect(h.settings.folderIconColors).toEqual({ 'mine|X': '#3b82f6', 'new|Work': '#ef4444' });
    expect(h.settings.pinnedFolders).toEqual({ new: ['Work'] });
    expect(h.settings.swipeLeftAction).toBe('delete');
    expect(Object.keys(h.settings.quickActions.overrides).map(k => JSON.parse(k)[1]).sort()).toEqual(['new', null].sort());
    expect(h.settings.quickActions.styleLinks.overrides).toEqual({ [scope('new')]: true });
    expect(h.theme.setTheme).toHaveBeenCalledWith('system');
    expect(h.theme.setPalette).toHaveBeenCalledWith('custom');
    expect(h.theme.replaceCustomPalette).toHaveBeenCalledWith({ dark: { seed: { bg: '#111111' } } });
    for (const k of ['themeMode', 'palette', 'customPalette']) delete h.theme[k];
  });
  it('leaves the lessons switch out where the lessons never started: it is off there for its age', async () => {
    const { useSettingsStore } = await import('../../../stores/settingsStore');
    useSettingsStore.setState({ tipMessages: false, tipsStartedAt: null });
    expect(collectSettings(['A']).appSettings).not.toHaveProperty('tipMessages');
    useSettingsStore.setState({ tipsStartedAt: 5 });
    expect(collectSettings(['A']).appSettings.tipMessages).toBe(false);
  });

  it('only carries allowlisted globals and the selected accounts', () => {
    const snap = collectSettings(['A']);
    const json = JSON.stringify(snap);
    expect(json).not.toContain('billingProfile');
    expect(json).not.toContain('backupSchedules');
    expect(json).not.toContain('cleanupRules');
    expect(json).not.toContain('sig B');
    expect(snap.accountSettings.signatures).toEqual({ A: { html: 'sig A' } });
    expect(snap.accountSettings.accountColors).toEqual({});
    expect(snap.accountSettings.notificationSettings.accounts).toEqual({ A: { enabled: false } });
    expect(snap.appSettings.notificationSettings).toEqual({ enabled: true, sound: 'chime', mutedViewIds: [] });
    expect(snap.appSettings.undoSendDelay).toBe(10);
    expect(Object.keys(snap.appSettings).every(k => ['notificationSettings', 'palette', 'customPalette'].includes(k) || GLOBAL_SETTINGS_ALLOWLIST.includes(k))).toBe(true);
    expect(snap.accountOrder).toEqual(['A']);
    expect(snap.theme).toBe('light');
  });
});

it('carries the colours of the exported accounts\' groups only', async () => {
  h.settings.accountGroupColors = { personal: '#14b8a6', work: '#8b5cf6', gone: '#84cc16' };
  expect(collectSettings(['A']).accountSettings.accountGroupColors).toEqual({ personal: '#14b8a6' });
  h.settings.accountGroupColors = { work: '#8b5cf6' };
  await applySettings({ accountSettings: { accountGroupColors: { personal: '#14b8a6', work: '#ec4899', bad: 'url(x)' } } }, {});
  expect(h.settings.accountGroupColors).toEqual({ personal: '#14b8a6', work: '#ec4899' });
});
it('exports groups only for selected accounts', () => {
  expect(collectSettings(['A']).accountSettings.accountGroups).toEqual({ A: 'Personal' });
});

describe('applySettings', () => {
  it('remaps group account ids', async () => {
    await applySettings({ accountSettings: { accountGroups: { X: 'Study', D: 'Work' } } }, { X: 'X2' });
    expect(h.settings.accountGroups).toEqual({ A: 'Personal', B: 'Work', X2: 'Study' });
  });
  it('reuses existing group casing on import', async () => {
    await applySettings({ accountSettings: { accountGroups: { X: 'work' } } }, { X: 'X2' });
    expect(h.settings.accountGroups.X2).toBe('Work');
  });
  it('never takes group casing from a removed account on import', async () => {
    h.settings.accountGroups = { removed: 'work', A: 'Work' };
    await applySettings({ accountSettings: { accountGroups: { X: 'Work' } } }, { X: 'X2' }, { existingIds: ['A'] });
    expect(h.settings.accountGroups).toEqual({ A: 'Work', X2: 'Work' });
  });
  it('ignores malformed imported group names', async () => {
    await applySettings({ accountSettings: { accountGroups: { X: { label: 'Bad' }, Y: 42, Z: 'Study' } } }, { X: 'X2', Y: 'Y2', Z: 'Z2' });
    expect(h.settings.accountGroups).toEqual({ A: 'Personal', B: 'Work', Z2: 'Study' });
  });
  // A file from a build before settings v15 holds a view's quick actions as
  // whole copies of All views; they arrive as what the view changes.
  it('imports per-view quick actions as what each view sets differently', async () => {
    const reader = { mode: 'inline', entries: [{ id: 'reply', action: 'reply' }], favoriteId: 'reply', palette: 'semantic', radialPagination: false, radialLayout: 'flat' };
    const quickActions = { defaults: { reader }, overrides: { view: { reader: { ...reader, mode: 'radial' } } } };
    await applySettings({ appSettings: { quickActions } }, {}, { applyGlobal: true });
    expect(h.settings.quickActions.overrides).toEqual({ view: { reader: { mode: 'radial' } } });
    expect(h.settings.quickActions.defaults).toEqual({ reader });
  });

  const snapshot = {
    accountSettings: {
      signatures: { X: { html: 'sig X' }, D: { html: 'dup sig' } },
      displayNames: { X: 'Xavier' },
      notificationSettings: { accounts: { X: { enabled: false } } },
    },
    accountOrder: ['X'],
    appSettings: { undoSendDelay: 30, billingProfile: { customerId: 'evil' }, notificationSettings: { sound: 'bell', accounts: { A: 'clobber' } } },
    theme: 'dark',
  };

  it('re-keys per-account settings through idMap, drops unmapped ids, and flushes to disk', async () => {
    await applySettings(snapshot, { X: 'X2' }, { applyGlobal: false });
    expect(h.settings.signatures).toEqual({ A: { html: 'sig A' }, B: { html: 'sig B' }, X2: { html: 'sig X' } });
    expect(h.settings.displayNames.X2).toBe('Xavier');
    expect(h.settings.notificationSettings.accounts.X2).toEqual({ enabled: false });
    expect(h.settings.notificationSettings.sound).toBe('chime');
    expect(h.settings.undoSendDelay).toBe(10);
    expect(h.settings.accountOrder).toEqual(['B', 'A', 'X2']);
    expect(h.theme.setTheme).not.toHaveBeenCalled();
    expect(h.flush).toHaveBeenCalledTimes(1);
  });

  it('carries the sidebar accounts and folders, and reads a file from before the split as the same sidebar', async () => {
    h.settings.sidebarAccounts = 'switcher';
    h.settings.sidebarFolders = 'shared';
    expect(collectSettings(['A']).appSettings).toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'shared' });
    await applySettings({ appSettings: { sidebarLayout: 'nested' } }, {}, { applyGlobal: true });
    expect(h.settings).toMatchObject({ sidebarAccounts: 'list', sidebarFolders: 'nested' });
    expect(h.settings.sidebarLayout).toBeUndefined();
    await applySettings({ appSettings: { sidebarAccounts: 'switcher', sidebarFolders: 'nested' } }, {}, { applyGlobal: true });
    expect(h.settings).toMatchObject({ sidebarAccounts: 'switcher', sidebarFolders: 'separate' });
  });

  it('applies allowlisted globals, notification globals and theme only when asked', async () => {
    await applySettings(snapshot, {}, { applyGlobal: true });
    expect(h.settings.undoSendDelay).toBe(30);
    expect(h.settings.billingProfile).toEqual({ customerId: 'cus_1' });
    expect(h.settings.notificationSettings.sound).toBe('bell');
    expect(h.settings.notificationSettings.accounts.A).toEqual({ enabled: false });
    expect(h.theme.setTheme).toHaveBeenCalledWith('dark');
    expect(h.flush).toHaveBeenCalledTimes(1);
  });

  it('carries each account\'s aliases and removed aliases along, re-keyed', async () => {
    h.settings.aliases = { A: [{ address: 'a-desk@example.test', name: 'Desk', source: 'manual' }] };
    h.settings.dismissedAliases = { A: ['a-old@example.test'], B: ['b-old@example.test'] };
    const snap = collectSettings(['A']);
    expect(snap.accountSettings.aliases).toEqual({ A: [{ address: 'a-desk@example.test', name: 'Desk', source: 'manual' }] });
    expect(snap.accountSettings.dismissedAliases).toEqual({ A: ['a-old@example.test'] });

    await applySettings(snap, { A: 'A2' }, { applyGlobal: false });
    expect(h.settings.aliases.A2).toEqual([{ address: 'a-desk@example.test', name: 'Desk', source: 'manual' }]);
    expect(h.settings.dismissedAliases.A2).toEqual(['a-old@example.test']);
  });

  // Each folder's own pick of views to hide is keyed by account: it goes
  // with the account it belongs to, re-keyed, and never as a global.
  it('carries each account\'s per-folder hide picks along, re-keyed', async () => {
    h.settings.hideViewMailByMailbox = { A: { INBOX: ['v1'] }, B: { Work: [] } };
    h.settings.hideViewMailByAccount = { A: ['v2'], B: [] };
    const snap = collectSettings(['A']);
    expect(snap.accountSettings.hideViewMailByMailbox).toEqual({ A: { INBOX: ['v1'] } });
    expect(snap.appSettings.hideViewMailByMailbox).toBeUndefined();

    await applySettings(snap, { A: 'A2' }, { applyGlobal: true });
    expect(h.settings.hideViewMailByMailbox).toEqual({ A: { INBOX: ['v1'] }, B: { Work: [] }, A2: { INBOX: ['v1'] } });
    expect(h.settings.hideViewMailByAccount).toEqual({ A: ['v2'], B: [], A2: ['v2'] });
  });

  it('never maps an id through an inherited property of idMap', async () => {
    const snap = { accountSettings: { signatures: { constructor: { html: 'proto sig' }, toString: { html: 'x' } } } };
    await applySettings(snap, {}, { applyGlobal: false });
    expect(h.settings.signatures).toEqual({ A: { html: 'sig A' }, B: { html: 'sig B' } });
    expect(Object.keys(h.settings.signatures)).not.toContain('function Object() { [native code] }');
  });

  it('reports a failed settings file write as settingsError instead of throwing', async () => {
    h.flush.mockRejectedValueOnce('Failed to write settings: disk full');
    await expect(applySettings(snapshot, { X: 'X2' }, { applyGlobal: true })).resolves.toEqual({ settingsError: true });
    await expect(applySettings(snapshot, { X: 'X2' }, { applyGlobal: true })).resolves.toEqual({ settingsError: false });
  });

  it('seeds an empty order from the existing accounts so imports do not jump to the top', async () => {
    h.settings.accountOrder = [];
    await applySettings(snapshot, { X: 'X2' }, { applyGlobal: false, existingIds: ['A', 'B'] });
    expect(h.settings.accountOrder).toEqual(['A', 'B', 'X2']);
  });
});

describe('applySettings — imported aiSettings never bypasses the consent reset', () => {
  beforeEach(() => {
    h.settings.aiSettings = { enabled: true, provider: 'custom', endpointUrl: 'https://old.example', endpointModel: '', endpointConsented: true };
  });

  it('resets endpointConsented to false when the imported endpoint URL differs, even if the file says true', async () => {
    const snap = {
      appSettings: { aiSettings: { enabled: true, provider: 'custom', endpointUrl: 'https://new.example', endpointModel: '', endpointConsented: true } },
    };
    await applySettings(snap, {}, { applyGlobal: true });
    expect(h.settings.aiSettings.endpointUrl).toBe('https://new.example');
    expect(h.settings.aiSettings.endpointConsented).toBe(false);
  });

  it('keeps the target\'s current consent when the imported endpoint URL matches, ignoring the file value', async () => {
    h.settings.aiSettings.endpointConsented = false;
    const snap = {
      appSettings: { aiSettings: { enabled: true, provider: 'custom', endpointUrl: 'https://old.example', endpointModel: '', endpointConsented: true } },
    };
    await applySettings(snap, {}, { applyGlobal: true });
    expect(h.settings.aiSettings.endpointUrl).toBe('https://old.example');
    expect(h.settings.aiSettings.endpointConsented).toBe(false);
  });
});

describe('applySettings: an imported download mode obeys the Premium gate', () => {
  const snap = (fetchMode, fetchModes) => ({
    accountSettings: { fetchModes },
    appSettings: { fetchMode },
  });

  it('drops an unknown mode and Hoarder without Premium, keeps the rest', async () => {
    h.settings.fetchMode = 'keepRecent';
    h.settings.fetchModes = {};
    await applySettings(snap('everything', { X: 'hoarder', Y: 'onDemand', Z: 'bogus' }), { X: 'X2', Y: 'Y2', Z: 'Z2' }, { applyGlobal: true });
    expect(h.settings.fetchMode).toBe('keepRecent');
    expect(h.settings.fetchModes).toEqual({ Y2: 'onDemand' });

    await applySettings(snap('hoarder', {}), {}, { applyGlobal: true });
    expect(h.settings.fetchMode).toBe('keepRecent');
  });

  it('takes Hoarder with Premium, or where it is already chosen', async () => {
    h.settings.fetchMode = 'hoarder';
    h.settings.fetchModes = { X2: 'hoarder' };
    await applySettings(snap('hoarder', { X: 'hoarder' }), { X: 'X2' }, { applyGlobal: true });
    expect(h.settings.fetchMode).toBe('hoarder');
    expect(h.settings.fetchModes).toEqual({ X2: 'hoarder' });

    h.settings.fetchMode = 'keepRecent';
    h.settings.fetchModes = {};
    h.settings.billingProfile = { premiumAccess: true };
    await applySettings(snap('hoarder', { X: 'hoarder' }), { X: 'X2' }, { applyGlobal: true });
    expect(h.settings.fetchMode).toBe('hoarder');
    expect(h.settings.fetchModes).toEqual({ X2: 'hoarder' });
  });
});

describe('group icons and the group list', () => {
  it('carries the icons of the exported accounts\' groups only', async () => {
    h.settings.accountGroupIcons = { personal: '🏡', work: '💼', gone: '🎓' };
    expect(collectSettings(['A']).accountSettings.accountGroupIcons).toEqual({ personal: '🏡' });
    h.settings.accountGroupIcons = { work: '💼' };
    await applySettings({ accountSettings: { accountGroupIcons: { personal: '🏡', work: '🏢', bad: 'not an emoji', odd: 5 } } }, {});
    expect(h.settings.accountGroupIcons).toEqual({ personal: '🏡', work: '🏢' });
  });
  it('exports empty groups and the exported accounts\' groups, not another account\'s group name', () => {
    h.settings.accountGroupList = ['Personal', 'Work', 'Empty'];
    expect(collectSettings(['A']).appSettings.accountGroupList).toEqual(['Personal', 'Empty']);
    expect(collectSettings(['A', 'B']).appSettings.accountGroupList).toEqual(['Personal', 'Work', 'Empty']);
  });
  it('imports the list into this one, names matched whatever their case', async () => {
    h.settings.accountGroupList = ['Study'];
    await applySettings({ appSettings: { accountGroupList: ['study', 'Home', 7, ''] } }, {}, { applyGlobal: true });
    expect(h.settings.accountGroupList).toEqual(['Study', 'Home']);
  });
  it('leaves the list alone without app settings, but registers the imported accounts\' groups', async () => {
    h.settings.accountGroupList = ['Study'];
    await applySettings({ accountSettings: { accountGroups: { A: 'Family' } }, appSettings: { accountGroupList: ['Home'] } }, { A: 'A2' });
    expect(h.settings.accountGroups.A2).toBe('Family');
    expect(h.settings.accountGroupList).toEqual(['Study', 'Family']);
  });
  it('an imported account takes the casing of a registered empty group', async () => {
    h.settings.accountGroupList = ['Study'];
    await applySettings({ accountSettings: { accountGroups: { A: 'study' } } }, { A: 'A2' });
    expect(h.settings.accountGroups.A2).toBe('Study');
  });
  it('carries the colours and icons of exported empty groups', () => {
    h.settings.accountGroupList = ['Personal', 'Work', 'Empty'];
    h.settings.accountGroupIcons = { personal: '🏡', work: '💼', empty: '📦' };
    h.settings.accountGroupColors = { personal: '#112233', work: '#445566', empty: '#778899' };
    const { accountSettings } = collectSettings(['A']);
    expect(accountSettings.accountGroupIcons).toEqual({ personal: '🏡', empty: '📦' });
    expect(accountSettings.accountGroupColors).toEqual({ personal: '#112233', empty: '#778899' });
  });
});
