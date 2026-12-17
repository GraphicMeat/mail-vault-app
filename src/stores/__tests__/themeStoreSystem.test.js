// @vitest-environment jsdom
// A new install follows the system's light or dark, live, until the person picks one.
import { describe, it, expect, beforeEach, vi } from 'vitest';

let dark = true;
const listeners = new Set();
function installMatchMedia() {
  window.matchMedia = (query) => ({
    get matches() { return query.includes('dark') ? dark : !dark; },
    media: query,
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
    addListener: (fn) => listeners.add(fn),
    removeListener: (fn) => listeners.delete(fn),
  });
}
function systemSwitch(toDark) {
  dark = toDark;
  for (const fn of [...listeners]) fn({ matches: toDark });
}
async function freshStore() {
  vi.resetModules();
  delete document.documentElement.dataset.theme;
  return (await import('../themeStore')).useThemeStore;
}

beforeEach(() => {
  dark = true;
  listeners.clear();
  installMatchMedia();
});

describe('themeStore system appearance', () => {
  it('starts in system mode, drawn in the system theme', async () => {
    const store = await freshStore();
    expect(store.getState().themeMode).toBe('system');
    expect(store.getState().theme).toBe('dark');
  });

  it('follows the system live while in system mode', async () => {
    const store = await freshStore();
    store.getState().initTheme();
    systemSwitch(false);
    expect(store.getState().theme).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('an explicit pick stops following the system; system picks it up again', async () => {
    const store = await freshStore();
    store.getState().initTheme();
    store.getState().setTheme('light');
    expect(store.getState().themeMode).toBe('light');
    systemSwitch(true);
    expect(store.getState().theme).toBe('light');
    store.getState().setTheme('system');
    expect(store.getState().themeMode).toBe('system');
    expect(store.getState().theme).toBe('dark');
  });

  it('does not persist a fixed theme while following the system', async () => {
    const store = await freshStore();
    const { partialize } = store.persist.getOptions();
    const saved = JSON.parse(JSON.stringify(partialize(store.getState())));
    expect(saved.themeMode).toBe('system');
    expect('theme' in saved).toBe(false);
    store.getState().setTheme('dark');
    expect(partialize(store.getState())).toMatchObject({ theme: 'dark', themeMode: 'dark' });
  });

  it('keeps an existing install on the theme it saved before system mode existed', async () => {
    const store = await freshStore();
    const { merge } = store.persist.getOptions();
    const merged = merge({ theme: 'light', palette: 'blue' }, store.getState());
    expect(merged.themeMode).toBe('light');
    expect(merged.theme).toBe('light');
  });
});
