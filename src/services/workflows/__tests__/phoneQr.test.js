import { it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ status: 'granted', accounts: [] }));
const mockDaemonCall = vi.fn(async () => ({ frames: ['<svg/>'], count: 1, skipped: [] }));
vi.mock('../../daemonClient', () => ({ daemonCall: (...a) => mockDaemonCall(...a) }));
vi.mock('../../db', () => ({
  getAccounts: vi.fn(async () => h.accounts),
  saveAccounts: vi.fn(),
  accountLogicalKey: () => '',
}));
vi.mock('../../keychainSession', () => ({ getStatus: () => h.status, E_KEYCHAIN_UNAVAILABLE: 'E_KEYCHAIN_UNAVAILABLE' }));
vi.mock('../../transfer/settingsTransfer', () => ({ collectSettings: vi.fn(), applySettings: vi.fn() }));

const { phoneQr } = await import('../transferAccounts');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useThemeStore } = await import('../../../stores/themeStore');
const { useKeepStore } = await import('../../../stores/keepStore');
const { usePrivacyStore } = await import('../../../stores/privacyStore');
const { useFocusStore } = await import('../../../stores/focusStore');

const pristine = useSettingsStore.getState();
const pristineTheme = useThemeStore.getState();

beforeEach(() => {
  mockDaemonCall.mockClear();
  h.status = 'granted';
  h.accounts = [{ id: 'a', email: 'a@x.test', imapHost: 'imap.x.test', password: 'pw' }];
  useSettingsStore.setState(pristine, true);
  useThemeStore.setState(pristineTheme, true);
});

const sent = () => mockDaemonCall.mock.calls.find(([method]) => method === 'transfer.phone_qr')[1];

it('hands every account and the password to transfer.phone_qr and returns its reply', async () => {
  const out = await phoneQr({ password: 'correct horse battery' });
  expect(mockDaemonCall).toHaveBeenCalledTimes(1);
  expect(mockDaemonCall.mock.calls[0][0]).toBe('transfer.phone_qr');
  expect(sent().password).toBe('correct horse battery');
  expect(sent().accounts.map(a => [a.id, a.email, a.password])).toEqual([['a', 'a@x.test', 'pw']]);
  expect(out).toEqual({ frames: ['<svg/>'], count: 1, skipped: [] });
});

it('sends the display name the desktop sends mail with, not the account form name', async () => {
  h.accounts = [
    { id: 'a', email: 'a@x.test', name: 'Form Name', password: 'pw' },
    { id: 'b', email: 'b@x.test', name: 'Only Form', password: 'pw' },
  ];
  useSettingsStore.setState({ displayNames: { a: 'Ann Desk' } });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().accounts.map(a => a.name)).toEqual(['Ann Desk', 'Only Form']);
});

it('sends where the lessons stand and the phone\'s number of each, null for one the phone lacks', async () => {
  useSettingsStore.setState({ tipsStartedAt: 1700000000000, tipsDone: true });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().lessons).toEqual({ startedAt: 1700000000000, done: true,
    numbers: [1, 2, null, 3, 4, 5, 6, 7, 8, 9, 10, null, 11, null, 12, 13, null, 14, 15, 16, 17, 18, 19, 20, 21] });
});

it('sends hidden accounts marked hidden', async () => {
  h.accounts = [{ id: 'a', email: 'a@x.test', password: 'pw' }, { id: 'b', email: 'b@x.test', password: 'pw' }];
  useSettingsStore.setState({ hiddenAccounts: { b: true } });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().accounts.map(a => [a.id, a.hidden])).toEqual([['a', false], ['b', true]]);
});

it('sends the phone-relevant global settings and nothing machine-bound', async () => {
  useSettingsStore.setState({
    language: 'de', markAsReadMode: 'manual', markAsReadDelay: 4, confirmBeforeDelete: false, afterDeleteSelect: 'previous',
    swipeLeftAction: 'delete', swipeRightAction: 'star', sendDelay: 10, holdExternalContent: true, dateFormat: 'custom',
    customDateFormat: 'dd.MM.yy', timeFormat: '24h', threadMode: 'flat', viewStyle: 'chat', appIcon: 'teal', searchIndexBodies: false, searchIndexAttachments: true, emailTemplates: [{ id: 't', name: 'Hi', body: 'Hello', createdAt: 'x' }],
    notificationSettings: { ...pristine.notificationSettings, showPreview: false, importantSenders: [{ match: 'boss@x.test', throughQuietHours: true }] },
  });
  useThemeStore.setState({ theme: 'light', themeMode: 'light', palette: 'teal' });
  await phoneQr({ password: 'correct horse battery' });
  const s = sent().settings;
  expect(s).toMatchObject({
    language: 'de', theme: 'light', palette: 'teal', markAsReadMode: 'manual', markAsReadDelay: 4, confirmBeforeDelete: false,
    afterDeleteSelect: 'previous', swipeLeftAction: 'delete', swipeRightAction: 'star', sendDelay: 10, holdExternalContent: true,
    dateFormat: 'custom', customDateFormat: 'dd.MM.yy', timeFormat: '24h', threadMode: 'flat', viewStyle: 'chat', appIcon: 'teal', notificationPreview: false,
    importantSenders: [{ match: 'boss@x.test', throughQuietHours: true }], templates: [{ name: 'Hi', body: 'Hello' }],
    searchIndexBodies: false, searchIndexAttachments: true,
  });
  for (const never of ['backupEnabled', 'cleanupRules', 'transferLimits', 'aiSettings', 'refreshInterval', 'daemonMode', 'layoutMode', 'keyboardShortcuts', 'emailListStyle', 'searchHistoryLimit']) {
    expect(s, never).not.toHaveProperty(never);
  }
});

it('sends the display, mail and notification settings the phone applies', async () => {
  useSettingsStore.setState({
    textScale: 1.25, appFont: 'atkinson', listDensity: 'compact', listPreviewLines: 2, signatureDisplay: 'collapsed',
    actionButtonDisplay: 'text-only', trackpadSwipeEnabled: false, refreshOnLaunch: false, autoDownloadAttachments: true,
    afterDeleteSameAccount: true, badgeEnabled: true, badgeMode: 'total',
    notificationSettings: { ...pristine.notificationSettings, sound: 'none' },
  });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().settings).toMatchObject({
    textScale: 1.25, appFont: 'atkinson', listDensity: 'compact', listPreviewLines: 2, signatureDisplay: 'collapsed',
    actionButtonDisplay: 'text-only', trackpadSwipeEnabled: false, refreshOnLaunch: false, autoDownloadAttachments: true,
    afterDeleteSameAccount: true, badgeEnabled: true, badgeMode: 'total', notificationSound: 'none',
  });
});

it('sends the reader quick actions as their action ids only, not the whole quickActions object', async () => {
  const qa = useSettingsStore.getState().quickActions;
  useSettingsStore.setState({
    quickActions: { ...qa, defaults: { ...qa.defaults, reader: { ...qa.defaults.reader, entries: [{ id: 'spam', action: 'spam' }, { id: 'spacer:1', action: 'spacer' }, { id: 'reply', action: 'reply' }, { id: 'divider:1', action: 'divider' }, { id: 'star', action: 'star' }] } } },
  });
  await phoneQr({ password: 'correct horse battery' });
  const s = sent().settings;
  expect(s.quickActionsReader).toEqual(['spam', 'reply', 'star']);
  expect(s).not.toHaveProperty('quickActions');
});

it('leaves the reader quick actions out while they are the desktop default, so the phone keeps its own', async () => {
  useSettingsStore.setState({ quickActions: pristine.quickActions });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().settings).not.toHaveProperty('quickActionsReader');
});

it('sends the row and selection quick actions only once changed, each account scope under its address', async () => {
  const { normalizeQuickActions, setQuickActionSurface, DEFAULT_QUICK_ACTIONS } = await import('../../../utils/quickActions');
  const row = { ...DEFAULT_QUICK_ACTIONS.defaults.row, entries: [{ id: 'reply', action: 'reply' }, { id: 'delete', action: 'delete' }] };
  let qa = normalizeQuickActions({});
  qa = setQuickActionSurface(qa, 'row', null, row);
  const unified = { kind: 'unified', accountId: null, mailbox: 'INBOX', view: 'list', viewMode: 'all' };
  const oneAccount = { kind: 'mailbox', accountId: 'a', mailbox: 'INBOX', view: 'list', viewMode: 'all' };
  qa = setQuickActionSurface(qa, 'row', unified, { ...row, entries: [{ id: 'forward', action: 'forward' }] });
  qa = setQuickActionSurface(qa, 'row', oneAccount, { ...row, entries: [{ id: 'spam', action: 'spam' }] });
  useSettingsStore.setState({ quickActions: qa });
  await phoneQr({ password: 'correct horse battery' });
  const sentQa = sent().settings.quickActions;
  expect(Object.keys(sentQa.defaults)).toEqual(['row']);
  expect(sentQa.defaults.row.entries.map(e => e.action)).toEqual(['reply', 'delete']);
  const scopes = Object.keys(sentQa.overrides).map(key => JSON.parse(key)[1]);
  expect(scopes).toEqual([null, 'a@x.test']);
  expect(sent().settings).not.toHaveProperty('quickActionsReader');
  // Untouched: nothing goes, the phone keeps its own wheel.
  mockDaemonCall.mockClear();
  useSettingsStore.setState({ quickActions: pristine.quickActions });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().settings).not.toHaveProperty('quickActions');
});

it('sends the folder icon look, and each account\'s picked folder colours under its address, not its desktop id', async () => {
  h.accounts = [
    { id: 'a', email: 'A@x.test', imapHost: 'imap.x.test', password: 'pw' },
    { id: 'b', email: 'b@x.test', imapHost: 'imap.x.test', password: 'pw' },
  ];
  useSettingsStore.setState({
    folderIconStyle: 'theme',
    folderIconColors: { 'a|Work': '#ef4444', 'a|Sent|Odd': '#22c55e', 'b|INBOX': '#3b82f6', 'gone|X': '#a855f7' },
  });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().settings.folderIconStyle).toBe('theme');
  expect(sent().settings.folderIconColors).toEqual({
    'a@x.test|Work': '#ef4444', 'a@x.test|Sent|Odd': '#22c55e', 'b@x.test|INBOX': '#3b82f6',
  });
  // No picks: the style goes, no picks with it.
  mockDaemonCall.mockClear();
  useSettingsStore.setState({ folderIconColors: {} });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().settings.folderIconStyle).toBe('theme');
  expect(sent().settings).not.toHaveProperty('folderIconColors');
});

it('sends an endpoint AI setup without its key or consent, and nothing for an on-device provider', async () => {
  useSettingsStore.setState({ aiSettings: { enabled: true, provider: 'endpoint', endpointUrl: ' https://ai.example.test/v1 ', endpointModel: 'llama3', endpointConsented: true, skipPreview: true } });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().settings.aiEndpoint).toEqual({ enabled: true, endpointUrl: 'https://ai.example.test/v1', endpointModel: 'llama3', skipPreview: true });
  mockDaemonCall.mockClear();
  useSettingsStore.setState({ aiSettings: { enabled: true, provider: 'appleFm', endpointUrl: 'https://ai.example.test/v1', endpointModel: '' } });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().settings).not.toHaveProperty('aiEndpoint');
});

it('sends each account its own settings and its offline window inputs', async () => {
  h.accounts = [{ id: 'a', email: 'a@x.test', password: 'pw', sentFolderOverride: 'Sent Items' }, { id: 'b', email: 'b@x.test', password: 'pw' }];
  useSettingsStore.setState({
    signatures: { a: { html: '<p>Ann</p>', text: 'Ann', enabled: true } },
    sendAsAddresses: { a: 'ann@alias.test' },
    aliases: { a: [{ address: 'ann@alias.test', name: 'Ann A', source: 'manual' }] },
    fetchMode: 'keepRecent', fetchModes: { b: 'hoarder' }, localCacheDurationMonths: 6,
    notificationSettings: { ...pristine.notificationSettings, accounts: { a: { enabled: false, folders: ['INBOX'], quietHours: { enabled: true, start: '22:00', end: '07:00' } } } },
  });
  await phoneQr({ password: 'correct horse battery' });
  const [a, b] = sent().accounts;
  expect(a.phoneSettings).toEqual({
    signature: { html: '<p>Ann</p>', text: 'Ann', enabled: true },
    sendAs: 'ann@alias.test',
    aliases: [{ address: 'ann@alias.test', name: 'Ann A', source: 'manual' }],
    sentFolderOverride: 'Sent Items',
    notifications: { enabled: false, folders: ['INBOX'], quietHours: { enabled: true, start: '22:00', end: '07:00' } },
    fetchMode: 'keepRecent',
    cacheMonths: 6,
  });
  expect(b.phoneSettings).toEqual({ fetchMode: 'hoarder', cacheMonths: 6 });
});

it('sends the theme pick, which may be to follow the system', async () => {
  useThemeStore.setState({ theme: 'dark', themeMode: 'system' });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().settings.theme).toBe('system');
});

it('sends an alias\'s own signature, the removed aliases and the account picture', async () => {
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  const signature = { html: '<i>A</i>', text: 'A' };
  useSettingsStore.setState({
    aliases: { a: [{ address: 'ann@alias.test', name: 'Ann A', source: 'detected', signature }] },
    dismissedAliases: { a: ['old@alias.test'] }, accountImages: { a: image },
  });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().accounts[0].phoneSettings).toMatchObject({
    aliases: [{ address: 'ann@alias.test', name: 'Ann A', source: 'detected', signature }], dismissedAliases: ['old@alias.test'], image,
  });
});

it('sends the choices the phone keeps in its shared store: null at their default, maps by address', async () => {
  useSettingsStore.setState({
    defaultSignatureEnabled: false, customCategories: ['Bills'], keyboardShortcuts: { ...pristine.keyboardShortcuts, reply: 'x' },
    insightsPreferences: { ...pristine.insightsPreferences, accountIds: ['a'], range: '30d' },
    pinnedFolders: { a: ['Work'], gone: ['X'] }, foldedAccounts: { __unified: true, a: true }, hideViewMailByAccount: { a: ['v1'] },
  });
  await phoneQr({ password: 'correct horse battery' });
  const { shared } = sent().settings;
  expect(shared).toMatchObject({
    defaultSignatureEnabled: false, customCategories: ['Bills'], keyboardShortcuts: { reply: 'x' }, insightsPreferences: { accountIds: null, range: '30d' },
    pinnedFolders: { 'a@x.test': ['Work'] }, foldedAccounts: { __unified: true, 'a@x.test': true }, hideViewMailByAccount: { 'a@x.test': ['v1'] },
    autoSaveInterval: null, notesHiddenAccounts: null, socialExport: null,
  });
});

it('sends bookmarks, privacy mode, the last Focus choice and the histories, accounts by address', async () => {
  const kept = { accountId: 'a', mailbox: 'INBOX', uid: 7, keptAt: 5, messageId: '<m@x>', subject: 'Hi', sender: { name: 'Bo', address: 'bo@x.test' } };
  useKeepStore.setState({ items: [kept, { ...kept, accountId: 'gone' }, { ...kept, uid: 0xC0000001 }] });
  usePrivacyStore.setState({ enabled: true });
  useFocusStore.setState({ durationMin: 50, scene: 'sea', endsAt: 99 });
  useSettingsStore.setState({
    searchHistory: ['invoice'], filterUsageHistory: Array.from({ length: 300 }, (_, i) => ({ type: 'sender', value: 'bo', timestamp: i })),
    lastComposeIdentity: { accountId: 'a', address: 'me@alias.test' }, expandedFolders: { a: ['Work'] },
  });
  await phoneQr({ password: 'correct horse battery' });
  const { shared } = sent().settings;
  const { accountId: _id, ...mail } = kept;
  expect(shared.bookmarks).toEqual([{ ...mail, email: 'a@x.test' }]);
  expect(shared.privacyMode).toBe(true);
  expect(shared.focus).toEqual({ durationMin: 50, scene: 'sea' });
  expect(shared.searchHistory).toEqual(['invoice']);
  expect(shared.filterUsageHistory).toHaveLength(200);
  expect(shared.lastComposeIdentity).toEqual({ email: 'a@x.test', address: 'me@alias.test' });
  expect(shared.expandedFolders).toEqual({ 'a@x.test': ['Work'] });
});

it('never sends privacy mode as off: that would unmask the phone', async () => {
  usePrivacyStore.setState({ enabled: false });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().settings.shared).not.toHaveProperty('privacyMode');
});

it('sends an account its daily data limits', async () => {
  const limits = { capEnabled: true, warnEnabled: false, dailyDownLimitBytes: 1e9, dailyUpLimitBytes: null };
  useSettingsStore.setState({ transferLimits: { a: limits } });
  await phoneQr({ password: 'correct horse battery' });
  expect(sent().accounts[0].phoneSettings.dataLimits).toEqual(limits);
});

it('reads an empty keychain as fine', async () => {
  h.status = 'empty';
  await expect(phoneQr({ password: 'correct horse battery' })).resolves.toBeTruthy();
});

it('refuses before the daemon when the keychain could not be read', async () => {
  h.status = 'denied';
  await expect(phoneQr({ password: 'correct horse battery' })).rejects.toThrow('E_KEYCHAIN_UNAVAILABLE');
  expect(mockDaemonCall).not.toHaveBeenCalled();
});

it('never logs the password or an account', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await phoneQr({ password: 'correct horse battery' });
  const printed = JSON.stringify(log.mock.calls);
  expect(printed).not.toContain('correct horse');
  expect(printed).not.toContain('a@x.test');
  log.mockRestore();
});
