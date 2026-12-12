// Daily tips: a new install gets one in-app tip a day, counted from the first
// account it adds. An install from before the tips (settings saved at v20 or
// earlier) never gets them, even when it adds another account.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({ value: null }));
vi.mock('../safeStorage', () => ({
  safeStorage: {
    getItem: () => disk.value,
    setItem: () => {},
    removeItem: () => {},
  },
  flushSafeStorage: () => Promise.resolve(),
  safeStorageWritable: () => true,
}));

const { useSettingsStore, migrateSettings } = await import('../settingsStore');
const { lifecycleState } = await import('../lifecycleStore');

/** Load `state` saved at `version` the way the app does at launch. */
async function launchWith(state, version) {
  disk.value = JSON.stringify({ state, version });
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  await useSettingsStore.persist.rehydrate();
  return useSettingsStore.getState();
}

beforeEach(async () => {
  disk.value = null;
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  await useSettingsStore.persist.rehydrate();
});

describe('a new install', () => {
  it('has tips on, not started and not done', () => {
    const s = useSettingsStore.getState();
    expect(s.tipMessages).toBe(true);
    expect(s.tipsStartedAt).toBeNull();
    expect(s.tipsDone).toBe(false);
  });

  it('starts the tips when its first account is added, once', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    useSettingsStore.getState().noteAccountAdded();
    expect(useSettingsStore.getState().tipsStartedAt).toBe(1000);
    now.mockReturnValue(9000);
    useSettingsStore.getState().noteAccountAdded();
    expect(useSettingsStore.getState().tipsStartedAt).toBe(1000);
    now.mockRestore();
  });

  it('does not start them when the tips were switched off first', () => {
    useSettingsStore.getState().setTipMessages(false);
    useSettingsStore.getState().noteAccountAdded();
    expect(useSettingsStore.getState().tipsStartedAt).toBeNull();
  });

  it('keeps a start saved at the new version', async () => {
    const s = await launchWith({ tipMessages: true, tipsStartedAt: 42, tipsDone: false }, 21);
    expect(s.tipMessages).toBe(true);
    expect(s.tipsStartedAt).toBe(42);
  });
});

describe('an install from before the tips', () => {
  it('is migrated by a new settings version', () => {
    expect(useSettingsStore.persist.getOptions().version).toBeGreaterThanOrEqual(21);
  });

  it('has the tips off after the update', async () => {
    expect((await launchWith({ onboardingComplete: true }, 20)).tipMessages).toBe(false);
    expect(migrateSettings({ language: 'de' }, 20)).toMatchObject({ tipMessages: false });
  });

  // The e2e harness seeds version 4.
  it('has the tips off from a very old seed too', async () => {
    expect((await launchWith({ onboardingComplete: true }, 4)).tipMessages).toBe(false);
  });

  it('never gets a tip, even after adding another account', async () => {
    await launchWith({ onboardingComplete: true }, 20);
    useSettingsStore.getState().noteAccountAdded();
    const s = useSettingsStore.getState();
    expect(s.tipsStartedAt).toBeNull();
    expect(lifecycleState(s).tips).toBe(false);
  });

  it('keeps the tips off through Reset settings', async () => {
    await launchWith({ onboardingComplete: true }, 20);
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().tipMessages).toBe(false);
  });
});

describe('stopping the tips', () => {
  it('the switch and finishing the quiz each turn them off for the daemon', () => {
    useSettingsStore.setState({ tipsStartedAt: 5 });
    expect(lifecycleState(useSettingsStore.getState()).tips).toBe(true);
    useSettingsStore.getState().setTipMessages(false);
    expect(lifecycleState(useSettingsStore.getState()).tips).toBe(false);

    useSettingsStore.getState().setTipMessages(true);
    useSettingsStore.getState().setTipsDone(true);
    expect(lifecycleState(useSettingsStore.getState()).tips).toBe(false);
  });
});
