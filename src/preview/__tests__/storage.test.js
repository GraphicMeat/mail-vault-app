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
    expect(daemonCall).toHaveBeenCalledTimes(3);
    expect(daemonCall).toHaveBeenLastCalledWith('mobile.prefs.set', { palette: 'custom' });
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
    expect(daemonCall).toHaveBeenCalledTimes(2);
    // Picking Dark stores the pick.
    const next = JSON.parse(safeStorage.getItem(key));
    safeStorage.setItem(key, JSON.stringify({ ...next, state: { ...next.state, themeMode: 'dark', theme: 'dark' } }));
    await flushSafeStorage();
    expect(daemonCall).toHaveBeenLastCalledWith('mobile.prefs.set', { theme: 'dark' });
  } finally {
    vi.unstubAllGlobals();
  }
});
