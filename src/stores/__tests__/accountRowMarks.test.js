// @vitest-environment jsdom

// How a row of a view that spans accounts shows its account, three switches:
// the row tinted in the account's colour (`tint`), a thin bar in that colour
// down its left edge (`bar`), its sidebar account lit while pointed at
// (`sidebar`). A new install starts tinted; settings saved before the choice
// keep what they had, the sidebar light alone.
import { describe, it, expect } from 'vitest';

const { useSettingsStore, migrateSettings, _mergePersistedSettings } = await import('../settingsStore');

const TINT = { tint: true, bar: false, sidebar: false };
const OLD = { tint: false, bar: false, sidebar: true };

describe('accountRowMarks', () => {
  it('starts tinted for a new install', () => {
    expect(useSettingsStore.getState().accountRowMarks).toEqual(TINT);
    // A new install has nothing saved: the merge keeps the store's default.
    expect(_mergePersistedSettings(undefined, { accountRowMarks: TINT }).accountRowMarks).toEqual(TINT);
  });

  it('keeps the sidebar light alone for settings saved before the choice existed', () => {
    expect(migrateSettings({ language: 'de' }, 22).accountRowMarks).toEqual(OLD);
  });

  it('never rewrites a saved choice', () => {
    const saved = { tint: false, bar: true, sidebar: false };
    expect(migrateSettings({ accountRowMarks: saved }, 22).accountRowMarks).toEqual(saved);
  });

  it('reads an unknown saved value as the default, and fills a partial one with off', () => {
    expect(_mergePersistedSettings({ accountRowMarks: 'rainbow' }, { accountRowMarks: TINT }).accountRowMarks).toEqual(TINT);
    expect(_mergePersistedSettings({ accountRowMarks: { bar: true, tint: 'yes' } }, { accountRowMarks: TINT }).accountRowMarks)
      .toEqual({ tint: false, bar: true, sidebar: false });
  });

  it('setAccountRowMarks writes the value, and a reset goes back to the tint', () => {
    useSettingsStore.getState().setAccountRowMarks({ tint: true, bar: true, sidebar: false });
    expect(useSettingsStore.getState().accountRowMarks).toEqual({ tint: true, bar: true, sidebar: false });
    useSettingsStore.getState().resetSettings();
    expect(useSettingsStore.getState().accountRowMarks).toEqual(TINT);
  });
});
