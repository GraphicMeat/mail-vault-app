// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { daemonCall } from '../../mobile/transport';
import { readPrefs } from '../../mobile/prefs';
import { flushSafeStorage, hydratePhone, safeStorage } from '../storage';

vi.mock('../../mobile/transport', () => ({ daemonCall: vi.fn() }));

it('round trips the first sidebar change on an older phone profile, then restores every choice', async () => {
  const prefs = { theme: 'dark', sidebarFolders: 'nested' };
  daemonCall.mockImplementation(async (method, params) => {
    if (method === 'mobile.prefs.get') return { ...prefs };
    if (method === 'mobile.prefs.set') return Object.assign(prefs, params);
    if (method === 'mobile.accounts.list') return { accounts: [] };
    return {};
  });
  const key = 'mailvault-settings';
  const initial = await hydratePhone();
  expect(initial).toMatchObject({
    sidebarAccounts: 'list',
    sidebarStyle: 'list',
    sidebarProgressAt: 'bottom',
    sidebarShortcutsAt: 'top',
    viewFolderMode: 'fold',
  });
  const choices = [
    { sidebarAccounts: 'switcher', sidebarFolders: 'separate' },
    { sidebarStyle: 'tagcloud' },
    { sidebarShortcutsAt: 'bottom' },
    { sidebarProgressAt: 'top' },
    { viewFolderMode: 'inbox' },
    { viewFolderMode: 'all' },
  ];
  for (const change of choices) {
    const store = JSON.parse(safeStorage.getItem(key));
    Object.assign(store.state, change);
    safeStorage.setItem(key, JSON.stringify(store));
    await flushSafeStorage();
    expect(daemonCall).toHaveBeenLastCalledWith('mobile.prefs.set', change);
    safeStorage.removeItem(key);
    expect(await hydratePhone()).toMatchObject(change);
  }
  expect(JSON.parse(safeStorage.getItem(key)).state).toMatchObject(Object.assign({}, ...choices));
});

it('rejects unknown sidebar values and keeps account pickers compatible with the folder layout', () => {
  expect(
    readPrefs({
      sidebarAccounts: 'menu',
      sidebarStyle: 'tiles',
      sidebarProgressAt: 'middle',
      viewFolderMode: 'none',
    }),
  ).toMatchObject({
    sidebarAccounts: 'list',
    sidebarStyle: 'list',
    sidebarProgressAt: 'bottom',
    viewFolderMode: 'fold',
  });
  expect(readPrefs({ sidebarAccounts: 'switcher', sidebarFolders: 'tree' })).toMatchObject({
    sidebarAccounts: 'switcher',
    sidebarFolders: 'separate',
  });
});
