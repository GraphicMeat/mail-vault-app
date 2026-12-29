// Settings has two tiers: Regular (the everyday pages and controls, the default for a new install)
// and Advanced (today's full settings). The tier lives in the manifest; the choice is one
// persisted flag, `settingsAdvanced`, that an install from before the switch keeps on.
import { describe, expect, it, vi } from 'vitest';
import * as manifest from '../settingsManifest';

vi.mock('../../../stores/safeStorage', () => ({
  safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

const { useSettingsStore, _mergePersistedSettings, migrateSettings } = await import('../../../stores/settingsStore');

const entry = labelKey => manifest.searchPages.find(page => page.keywords && page.labelKey === labelKey);
const pageEntry = id => manifest.searchPages.find(page => !page.keywords && page.id === id);
const settingsOf = (id, sections) => manifest.settingSearchGroups
  .filter(group => group.id === id && (!sections || sections.includes(group.section)))
  .flatMap(group => group.settings.map(([key]) => key));

describe('the tier map', () => {
  it('names only settings the search index has', () => {
    expect(manifest.REGULAR_SETTINGS instanceof Set).toBe(true);
    const indexed = new Set(manifest.settingSearchGroups.flatMap(group => group.settings.map(([key]) => key)));
    expect([...manifest.REGULAR_SETTINGS].filter(key => !indexed.has(key))).toEqual([]);
  });

  it('keeps the everyday pages in Regular', () => {
    expect(manifest.REGULAR_PAGES).toEqual(['appearance', 'mail-preferences', 'accounts', 'devices', 'backup', 'billing', 'help']);
    expect(manifest.regularSections.flatMap(section => section.ids)).toEqual(['appearance', 'mail-preferences', 'accounts', 'devices', 'backup']);
    expect(manifest.regularFooterTabs.map(tab => tab.id)).toEqual(['billing', 'help']);
  });

  it('heads the Regular nav General, Accounts and Vault, and calls Mail preferences Mail', () => {
    expect(manifest.regularSections.map(section => section.labelKey))
      .toEqual(['settings.navigation.general', 'settings.mode.navAccounts', 'settings.mode.navVault']);
    expect(manifest.regularSections[0].tabs.map(tab => tab.labelKey)).toEqual(['settings.appearance.appearance', 'settings.mode.mail']);
  });

  it('tells an Advanced page from a Regular one', () => {
    expect(manifest.isAdvancedPage('appearance')).toBe(false);
    expect(manifest.isAdvancedPage('backup')).toBe(false);
    // The phone's set-up tells a new user to go there.
    expect(manifest.isAdvancedPage('devices')).toBe(false);
    expect(manifest.isAdvancedResult(entry('settings.copySettings.title'))).toBe(false);
    expect(manifest.isAdvancedPage('views')).toBe(true);
    expect(manifest.isAdvancedPage('privacy')).toBe(true);
    expect(manifest.isAdvancedPage('tracking')).toBe(true);
    // Language sits on Regular Appearance (the approved mock).
    expect(manifest.isAdvancedPage('language')).toBe(false);
  });

  it('tags an Advanced search result, not a Regular one', () => {
    expect(manifest.isAdvancedResult(entry('settings.behavior.swipe.title'))).toBe(true);
    expect(manifest.isAdvancedResult(entry('settings.appearance.theme'))).toBe(false);
    expect(manifest.isAdvancedResult(entry('settings.behavior.sendDelay'))).toBe(false);
    expect(manifest.isAdvancedResult(entry('settings.backup.schedule.automaticBackup'))).toBe(false);
    expect(manifest.isAdvancedResult(pageEntry('views'))).toBe(true);
    expect(manifest.isAdvancedResult(pageEntry('appearance'))).toBe(false);
    // The phone's search shows the notification switch under its own label; the desktop key decides.
    const phoneToggle = manifest.mobileSearchPages.find(page => page.settingKey === 'settings.notifications.enableDesktopNotifications');
    expect(manifest.isAdvancedResult(phoneToggle)).toBe(false);
  });

  it('counts what Advanced adds to a Regular page', () => {
    expect(manifest.advancedCount('appearance')).toBe(settingsOf('appearance').length - 3);
    expect(manifest.advancedCount('backup')).toBe(settingsOf('backup').length - 2);
    expect(manifest.advancedCount('accounts')).toBe(settingsOf('accounts', ['aliases', 'groups']).length);
    expect(manifest.advancedCount('billing')).toBe(0);
  });

  it('names every section of a Regular page that holds what Advanced adds', () => {
    // "N more in Advanced settings: ..." counts the shortcuts, so it names their section too.
    expect(manifest.advancedSections('mail-preferences')).toEqual([
      { section: 'behavior', sectionKey: 'generalSettings.behavior' },
      { section: 'fields', sectionKey: 'fields.section' },
      { section: 'notifications', sectionKey: 'settings.notifications.notifications' },
      { section: 'shortcuts', sectionKey: 'shortcuts.keyboardShortcuts' },
    ]);
  });

  it('lists the sections a Regular page shows whole', () => {
    expect(manifest.REGULAR_SECTIONS).toEqual({ appearance: ['colors', 'text'], 'mail-preferences': [], accounts: ['profile', 'connection', 'advanced'], backup: [] });
  });
});

describe('the settingsAdvanced preference', () => {
  it('is off for a new install and has a setter', () => {
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
    useSettingsStore.getState().setSettingsAdvanced(true);
    expect(useSettingsStore.getState().settingsAdvanced).toBe(true);
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().settingsAdvanced).toBe(false);
  });

  it('keeps a saved choice', () => {
    expect(_mergePersistedSettings({ settingsAdvanced: true }, useSettingsStore.getState()).settingsAdvanced).toBe(true);
  });

  it('turns on for settings saved before it existed, and only for those', () => {
    expect(useSettingsStore.persist.getOptions().version).toBeGreaterThanOrEqual(19);
    expect(migrateSettings({ theme: 'dark' }, 18).settingsAdvanced).toBe(true);
    expect(migrateSettings({}, 4).settingsAdvanced).toBe(true);
    expect(migrateSettings({ settingsAdvanced: false }, 19).settingsAdvanced).toBe(false);
    // A seed that asks for Regular (e2e, the demo) keeps it.
    expect(migrateSettings({ settingsAdvanced: false }, 18).settingsAdvanced).toBe(false);
  });
});
