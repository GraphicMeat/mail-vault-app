import { describe, it, expect, vi } from 'vitest';

vi.mock('../safeStorage', () => {
  const store = {};
  return {
    safeStorage: {
      getItem: (key) => store[key] || null,
      setItem: (key, val) => { store[key] = val; },
      removeItem: (key) => { delete store[key]; },
    },
  };
});

const { useSettingsStore, _mergePersistedSettings } = await import('../settingsStore');
const { GLOBAL_SETTINGS_ALLOWLIST } = await import('../../services/transfer/settingsTransfer');

const NONE_HIDDEN = { scheduled: false, insights: false, views: false, notes: false, contacts: false, allInboxes: false, links: false, progress: false };
const state = () => useSettingsStore.getState();

describe('sidebar customization settings', () => {
  it('defaults to the sidebar as it was: nothing hidden, shortcuts on top, footer shown', () => {
    expect(state().sidebarHidden).toEqual(NONE_HIDDEN);
    expect(state().sidebarShortcutsAt).toBe('top');
    expect(state().sidebarFooter).toBe(true);
    expect(state().sidebarProgressAt).toBe('bottom');
  });

  it('hides All Inboxes, the links and the download progress, and moves the progress to the top', () => {
    for (const key of ['allInboxes', 'links', 'progress']) {
      state().setSidebarHidden(key, true);
      expect(state().sidebarHidden[key], key).toBe(true);
      state().setSidebarHidden(key, false);
    }
    state().setSidebarProgressAt('top');
    expect(state().sidebarProgressAt).toBe('top');
    state().setSidebarProgressAt('left');
    expect(state().sidebarProgressAt).toBe('bottom');
    expect(_mergePersistedSettings({ sidebarProgressAt: 'top', sidebarHidden: { links: true } }, state()))
      .toMatchObject({ sidebarProgressAt: 'top', sidebarHidden: { ...NONE_HIDDEN, links: true } });
    expect(_mergePersistedSettings({ sidebarProgressAt: 'x' }, state()).sidebarProgressAt).toBe('bottom');
  });

  it('hides and shows one shortcut at a time and ignores unknown ones', () => {
    state().setSidebarHidden('notes', true);
    state().setSidebarHidden('bogus', true);
    expect(state().sidebarHidden).toEqual({ ...NONE_HIDDEN, notes: true });
    state().setSidebarHidden('notes', false);
    expect(state().sidebarHidden).toEqual(NONE_HIDDEN);
  });

  it('normalizes the position and footer setters', () => {
    state().setSidebarShortcutsAt('bottom');
    expect(state().sidebarShortcutsAt).toBe('bottom');
    state().setSidebarShortcutsAt('sideways');
    expect(state().sidebarShortcutsAt).toBe('top');
    state().setSidebarFooter(false);
    expect(state().sidebarFooter).toBe(false);
    state().setSidebarFooter('nope');
    expect(state().sidebarFooter).toBe(true);
  });

  it('normalizes what was saved on rehydrate', () => {
    const merged = _mergePersistedSettings({
      sidebarHidden: { contacts: true, extra: true, notes: 'x' }, sidebarShortcutsAt: 'left', sidebarFooter: 0,
    }, state());
    expect(merged.sidebarHidden).toEqual({ ...NONE_HIDDEN, contacts: true });
    expect(merged.sidebarShortcutsAt).toBe('top');
    expect(merged.sidebarFooter).toBe(true);
    const old = _mergePersistedSettings({}, state());
    expect(old.sidebarHidden).toEqual(NONE_HIDDEN);
    expect(old.sidebarFooter).toBe(true);
    expect(_mergePersistedSettings({ sidebarFooter: false }, state()).sidebarFooter).toBe(false);
  });

  it('goes back to the defaults on reset, and travels with the other appearance settings', () => {
    state().setSidebarHidden('views', true);
    state().setSidebarShortcutsAt('bottom');
    state().setSidebarFooter(false);
    state().setSidebarProgressAt('top');
    state().resetSettings();
    expect(state().sidebarProgressAt).toBe('bottom');
    expect(state().sidebarHidden).toEqual(NONE_HIDDEN);
    expect(state().sidebarShortcutsAt).toBe('top');
    expect(state().sidebarFooter).toBe(true);
    for (const key of ['sidebarHidden', 'sidebarShortcutsAt', 'sidebarFooter', 'sidebarProgressAt']) expect(GLOBAL_SETTINGS_ALLOWLIST).toContain(key);
  });
});
