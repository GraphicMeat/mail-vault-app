import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { PREMIUM_FEATURES } from '../../src/data/premiumFeatures.js';

// The tab ids live in the settings manifest (SettingsPage.jsx re-exports them); read them out of
// its source, as this spec always has, rather than import the settings tree.
const settingsSource = readFileSync('src/components/settings/settingsManifest.js', 'utf8');
const TAB_IDS = [...settingsSource.matchAll(/\{\s*id:\s*'([a-z-]+)'/g)].map(m => m[1]);

describe('premium feature catalog', () => {
  it('covers every premium feature the product sells', () => {
    expect(PREMIUM_FEATURES.map(f => f.id)).toEqual([
      'backup-schedule', 'backup-health', 'external-backup', 'records-archive', 'cleanup', 'time-capsule',
      'tracker-blocking', 'privacy-mode', 'auto-cleanup', 'archive-delete', 'migration', 'mail-import', 'server-change',
      'export-image', 'focus-session', 'scheduled-send', 'follow-up-reminder', 'attachment-reminder',
      'devices', 'attachment-search',
      'fast-multi-folder-search', 'hoarder', 'portable',
    ]);
  });

  // Outlook and Thunderbird import is in the app before it is in a release; the
  // website catalog leaves it out until the version that ships it.
  it('marks features that are not released yet with the version they follow', () => {
    const pending = PREMIUM_FEATURES.filter(f => f.releasedAfter).map(f => [f.id, f.releasedAfter]);
    expect(pending).toEqual([['records-archive', '2.28.2'], ['mail-import', '2.27.0']]);
  });

  // A renamed settings tab otherwise leaves an Open button that navigates nowhere.
  it('only deep-links to tabs that exist', () => {
    expect(TAB_IDS.length).toBeGreaterThan(5);
    for (const f of PREMIUM_FEATURES) {
      if (f.tab === null) continue;
      expect(TAB_IDS, `${f.id} points at a missing tab`).toContain(f.tab);
    }
  });

  it('gives every entry the copy keys and an icon', () => {
    for (const f of PREMIUM_FEATURES) {
      expect(f.titleKey).toMatch(/^premium\.[a-zA-Z]+\.title$/);
      expect(f.blurbKey).toMatch(/^premium\.[a-zA-Z]+\.blurb$/);
      expect(typeof f.icon).not.toBe('undefined');
    }
  });

  // The gallery resolves an asset per shot; a duplicate would silently show
  // one feature's screenshot under another feature's title.
  it('has unique, unique-per-feature shot names', () => {
    const shots = PREMIUM_FEATURES.map(f => f.shot).filter(Boolean);
    expect(new Set(shots).size).toBe(shots.length);
    expect(shots).toHaveLength(11);
  });
});
