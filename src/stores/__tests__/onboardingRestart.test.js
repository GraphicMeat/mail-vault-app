import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../safeStorage', () => {
  const saved = new Map();
  return {
    safeStorage: {
      getItem: async key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: key => saved.delete(key),
    },
  };
});

const { useSettingsStore } = await import('../settingsStore');

beforeEach(async () => {
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
});

describe('restarting onboarding', () => {
  it('preserves preferences', () => {
    useSettingsStore.setState({
      onboardingComplete: true,
      sidebarAccounts: 'switcher', sidebarFolders: 'separate',
      layoutMode: 'two-column',
      viewStyle: 'chat',
      language: 'de',
    });
    useSettingsStore.getState().setOnboardingComplete(false);
    expect(useSettingsStore.getState()).toMatchObject({
      onboardingComplete: false,
      sidebarAccounts: 'switcher', sidebarFolders: 'separate',
      layoutMode: 'two-column',
      viewStyle: 'chat',
      language: 'de',
    });
  });
});
