// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { daemonCall } from '../../mobile/transport';
import { hydratePhone, safeStorage, flushSafeStorage } from '../storage';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn() }));

it('resolves system appearance without overwriting the engine preference on startup', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  try {
    daemonCall.mockResolvedValueOnce({ notifications: 'off' })
      .mockResolvedValueOnce({ theme: 'system', palette: 'blue' });
    await hydratePhone();
    const key = 'mailvault-theme';
    const store = JSON.parse(safeStorage.getItem(key));
    expect(store.state.theme).toBe('dark');
    store.state.palette = 'custom';
    store.state.customPalette = {};
    safeStorage.setItem(key, JSON.stringify(store));
    await flushSafeStorage();
    expect(daemonCall.mock.calls.filter(([method]) => method === 'mobile.prefs.set')).toEqual([['mobile.prefs.set', { palette: 'custom', customPalette: {} }]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('hands the engine theme mode to the theme store and writes a mode change back', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  try {
    daemonCall.mockReset();
    daemonCall.mockResolvedValueOnce({ notifications: 'off' })
      .mockResolvedValueOnce({ theme: 'system', palette: 'blue' });
    await hydratePhone();
    const key = 'mailvault-theme';
    const store = JSON.parse(safeStorage.getItem(key));
    expect(store.state.themeMode).toBe('system');
    expect(store.state.theme).toBe('light');
    // The system turning dark redraws, and stores nothing.
    safeStorage.setItem(key, JSON.stringify({ ...store, state: { ...store.state, theme: 'dark' } }));
    await flushSafeStorage();
    expect(daemonCall).not.toHaveBeenCalledWith('mobile.prefs.set', expect.anything());
    // Picking Dark stores the pick.
    const next = JSON.parse(safeStorage.getItem(key));
    safeStorage.setItem(key, JSON.stringify({ ...next, state: { ...next.state, themeMode: 'dark', theme: 'dark' } }));
    await flushSafeStorage();
    expect(daemonCall).toHaveBeenLastCalledWith('mobile.prefs.set', { theme: 'dark' });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('round trips imported groups and preserves their appearance when moving accounts', async () => {
  const list = [{ name: 'Work', color: '#112233', icon: '💼', collapsed: true }];
  daemonCall.mockReset().mockResolvedValueOnce({}).mockResolvedValueOnce({
    theme: 'dark', accountGroups: { list, members: { a: 'Work' } },
  });
  const state = await hydratePhone();
  expect(state.accountGroups).toEqual({ a: 'Work' });
  expect(state.accountGroupList).toEqual(['Work']);
  expect(state.collapsedAccountGroups).toEqual({ Work: true });
  state.accountGroups.b = 'Work';
  safeStorage.setItem('mailvault-settings', JSON.stringify({ state }));
  await flushSafeStorage();
  expect(daemonCall).toHaveBeenLastCalledWith('mobile.prefs.set', {
    accountGroups: { list, members: { a: 'Work', b: 'Work' } },
  });
});

// Calls by method, so the order hydrate asks in does not matter.
function engine(answers) {
  daemonCall.mockReset().mockImplementation(async (method, params) => {
    const answer = answers[method];
    return typeof answer === 'function' ? answer(params) : answer;
  });
}
const alias = { address: 'b@x.org', name: 'B', source: 'detected', signature: { html: '<b>B</b>', text: 'B' } };

it('loads each account\'s aliases, turned-down addresses and default From from the engine', async () => {
  engine({
    'mobile.settings.get': {}, 'mobile.prefs.get': { theme: 'dark' }, 'mobile.ai.status': { hasKey: false, reviewed: false },
    'mobile.accounts.list': { accounts: [{ id: 'a', email: 'me@x.org' }] },
    'mobile.accountSettings.get': { accountId: 'a', aliases: [alias], dismissedAliases: ['z@x.org'], sendAs: 'b@x.org' },
  });
  const state = await hydratePhone();
  expect(state.aliases).toEqual({ a: [alias] });
  expect(state.dismissedAliases).toEqual({ a: ['z@x.org'] });
  expect(state.sendAsAddresses).toEqual({ a: 'b@x.org' });
  // A rename or a signature edit (settingsStore.updateAlias) and a new default From reach the engine.
  const renamed = { ...alias, name: 'Bea' };
  safeStorage.setItem('mailvault-settings', JSON.stringify({ state: { ...state, aliases: { a: [renamed] }, sendAsAddresses: { a: '' } } }));
  await flushSafeStorage();
  expect(daemonCall).toHaveBeenCalledWith('mobile.accountSettings.set', { accountId: 'a', values: { aliases: [renamed], sendAs: '' } });
});

it('hands the AI settings to the engine preferences, and the review it recorded to the page', async () => {
  engine({
    'mobile.settings.get': {}, 'mobile.accounts.list': { accounts: [] }, 'mobile.ai.status': { hasKey: true, reviewed: true },
    'mobile.prefs.get': { theme: 'dark', aiEnabled: true, aiEndpointUrl: 'https://ai.x/v1', aiEndpointModel: 'm', aiSkipPreview: false },
  });
  const state = await hydratePhone();
  expect(state.aiSettings).toEqual({ enabled: true, provider: 'endpoint', endpointUrl: 'https://ai.x/v1', endpointModel: 'm', skipPreview: false, endpointConsented: true });
  safeStorage.setItem('mailvault-settings', JSON.stringify({ state: { ...state, aiSettings: { ...state.aiSettings, enabled: false, endpointUrl: 'https://other.x/v1' } } }));
  await flushSafeStorage();
  expect(daemonCall).toHaveBeenCalledWith('mobile.prefs.set', { aiEnabled: false, aiEndpointUrl: 'https://other.x/v1' });
});

it('writes the first change of a preference the engine never stored, and no untouched default', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  daemonCall.mockReset().mockImplementation(async method => (method === 'mobile.accounts.list' ? { accounts: [] } : {}));
  await hydratePhone();
  const key = 'mailvault-settings';
  const saved = JSON.parse(safeStorage.getItem(key));
  // zustand writes the whole state: the changed field and every default beside it.
  safeStorage.setItem(key, JSON.stringify({ ...saved, state: { ...saved.state, attachmentReminder: false, markAsReadMode: 'delay' } }));
  await flushSafeStorage();
  const written = daemonCall.mock.calls.filter(([method]) => method === 'mobile.prefs.set').map(([, params]) => params);
  expect(written).toHaveLength(1);
  expect(written[0]).toMatchObject({ attachmentReminder: false });
  expect(written[0]).not.toHaveProperty('markAsReadMode');
  vi.unstubAllGlobals();
});

it('reads and saves what Delete does and whether deleting everywhere asks', async () => {
  engine({ 'mobile.settings.get': {}, 'mobile.prefs.get': { theme: 'dark', deleteAction: 'trash', confirmDeleteEverywhere: true }, 'mobile.accounts.list': { accounts: [] } });
  const state = await hydratePhone();
  expect(state).toMatchObject({ deleteAction: 'trash', confirmDeleteEverywhere: true });
  safeStorage.setItem('mailvault-settings', JSON.stringify({ state: { ...state, deleteAction: 'everywhere', confirmDeleteEverywhere: false } }));
  await flushSafeStorage();
  expect(daemonCall).toHaveBeenCalledWith('mobile.prefs.set', { deleteAction: 'everywhere', confirmDeleteEverywhere: false });
});
