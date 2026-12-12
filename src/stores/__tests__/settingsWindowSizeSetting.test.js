import { describe, expect, it, vi } from 'vitest';

vi.mock('../safeStorage', () => ({
  safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

const { useSettingsStore } = await import('../settingsStore');

describe('the remembered Settings window size', () => {
  it('is unset by default, so a fresh install opens at the window\'s own default', () => {
    expect(useSettingsStore.getState().settingsWindowSize).toBeNull();
  });

  it('stores the last size the Settings window was resized to, in whole pixels', () => {
    useSettingsStore.getState().setSettingsWindowSize({ width: 900.4, height: 540.6 });
    expect(useSettingsStore.getState().settingsWindowSize).toEqual({ width: 900, height: 541 });
  });

  it('floors a size below 720x420, the smallest the window gets', () => {
    useSettingsStore.getState().setSettingsWindowSize({ width: 300, height: 200 });
    expect(useSettingsStore.getState().settingsWindowSize).toEqual({ width: 720, height: 420 });
  });

  it('clears back to null for a missing or malformed size', () => {
    useSettingsStore.getState().setSettingsWindowSize({ width: 900, height: 600 });
    useSettingsStore.getState().setSettingsWindowSize({ width: Number.NaN, height: 600 });
    expect(useSettingsStore.getState().settingsWindowSize).toBeNull();
  });
});
