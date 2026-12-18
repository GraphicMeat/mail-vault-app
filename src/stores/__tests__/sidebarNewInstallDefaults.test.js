// A new install starts with a quieter sidebar: folders as tabs, compact rows, no bottom bar, and
// the extra shortcuts (Scheduled, Insights, Views, Notes, Contacts) and the download progress
// hidden; the links shown. An install from before keeps the sidebar it had: only the keys its saved
// settings lack are filled, and with the old defaults.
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

const NEW_HIDDEN = {
  scheduled: true, insights: true, views: true, notes: true, contacts: true,
  allInboxes: false, links: false, version: true, progress: true,
};
const OLD_HIDDEN = {
  scheduled: false, insights: false, views: false, notes: false, contacts: false,
  allInboxes: false, links: false, version: true, progress: false,
};
const sidebarOf = s => ({
  sidebarFolders: s.sidebarFolders,
  sidebarDensity: s.sidebarDensity,
  sidebarFooter: s.sidebarFooter,
  sidebarHidden: s.sidebarHidden,
});
const NEW = { sidebarFolders: 'tabs', sidebarDensity: 'compact', sidebarFooter: false, sidebarHidden: NEW_HIDDEN };
const OLD = { sidebarFolders: 'shared', sidebarDensity: 'comfortable', sidebarFooter: true, sidebarHidden: OLD_HIDDEN };

/** Load `state` saved at `version` the way the app does at launch. */
async function launchWith(state, version) {
  disk.value = JSON.stringify({ state, version });
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  await useSettingsStore.persist.rehydrate();
  return useSettingsStore.getState();
}

beforeEach(() => { disk.value = null; });

describe('a new install', () => {
  it('starts with the quieter sidebar', () => {
    expect(sidebarOf(useSettingsStore.getInitialState())).toEqual(NEW);
  });

  it('gets the same sidebar back from Reset settings', () => {
    useSettingsStore.setState({ sidebarFolders: 'nested', sidebarDensity: 'comfortable', sidebarFooter: true, sidebarHidden: OLD_HIDDEN });
    useSettingsStore.getState().resetSettings();
    expect(sidebarOf(useSettingsStore.getState())).toEqual(NEW);
  });
});

describe('an install from before the new defaults', () => {
  it('is migrated by a new settings version', () => {
    expect(useSettingsStore.persist.getOptions().version).toBeGreaterThanOrEqual(20);
  });

  it('keeps today\'s sidebar when its settings never saved one', async () => {
    expect(sidebarOf(await launchWith({ language: 'en' }, 19))).toEqual(OLD);
  });

  // The e2e harness seeds version 4 with none of these keys.
  it('keeps today\'s sidebar from a very old seed', async () => {
    expect(sidebarOf(await launchWith({ onboardingComplete: true }, 4))).toEqual(OLD);
  });

  it('gets the bottom bar it had when only that key is missing', async () => {
    const saved = { sidebarFolders: 'nested', sidebarDensity: 'compact', sidebarHidden: { ...OLD_HIDDEN, notes: true } };
    expect(sidebarOf(await launchWith(saved, 19))).toEqual({ ...saved, sidebarFooter: true });
  });

  it('never touches a key it saved', async () => {
    const saved = { sidebarFolders: 'separate', sidebarDensity: 'comfortable', sidebarFooter: false, sidebarHidden: { ...OLD_HIDDEN, views: true } };
    expect(sidebarOf(await launchWith(saved, 19))).toEqual(saved);
    expect(migrateSettings(saved, 19)).toMatchObject(saved);
  });

  // The single layout setting from before the two-part one still decides the folders.
  it('keeps a legacy sidebar layout\'s folders', async () => {
    expect((await launchWith({ sidebarLayout: 'split' }, 19)).sidebarFolders).toBe('separate');
  });

  it('fills only what is missing, with the old defaults', () => {
    expect(migrateSettings({ sidebarDensity: 'compact' }, 19)).toMatchObject({
      sidebarFolders: 'shared', sidebarDensity: 'compact', sidebarFooter: true, sidebarHidden: OLD_HIDDEN,
    });
  });
});

describe('settings already on the new version', () => {
  it('load as saved', async () => {
    const saved = { sidebarFolders: 'tree', sidebarDensity: 'comfortable', sidebarFooter: true, sidebarHidden: NEW_HIDDEN };
    expect(sidebarOf(await launchWith(saved, 20))).toEqual(saved);
  });
});
