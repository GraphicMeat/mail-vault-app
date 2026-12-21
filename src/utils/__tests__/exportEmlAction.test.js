// Export .eml, the quick action of an archived message, on every surface.
import { describe, expect, it } from 'vitest';
import { DEFAULT_QUICK_ACTIONS, QUICK_ACTION_SURFACE_ACTIONS } from '../quickActions';
import { quickActionAvailability } from '../quickActionAvailability';
import { describeQuickAction } from '../quickActionCatalog';
import { migrateSettings } from '../../stores/settingsStore';
import { t } from '../../i18n/index.js';

const SURFACES = ['row', 'selection', 'reader'];
const entry = { id: 'exportEml', action: 'exportEml' };
const facts = unarchive => ({ present: true, has: { unarchive }, explicit: {}, can: {}, busy: {} });
const ctx = { tags: [], templates: [], folders: () => [] };
const actions = (settings, surface) => settings.quickActions.defaults[surface].entries.map(e => e.action);

describe('Export .eml', () => {
  it.each(SURFACES)('is on the %s, last in its defaults, and only for an archived message', surface => {
    expect(QUICK_ACTION_SURFACE_ACTIONS[surface]).toContain('exportEml');
    expect(DEFAULT_QUICK_ACTIONS.defaults[surface].entries.at(-1).action).toBe('exportEml');
    const on = quickActionAvailability(surface, entry, facts(true), ctx);
    expect([!!on.hidden, on.disabled]).toEqual([false, false]);
    const off = quickActionAvailability(surface, entry, facts(false), ctx);
    expect(surface === 'selection' ? off.disabled : off.hidden).toBe(true);
    expect(describeQuickAction(surface, entry, facts(true), ctx).label).toBe(t('rowMenu.exportEml'));
  });

  it('joins every saved list once', () => {
    const saved = { quickActions: { defaults: Object.fromEntries(SURFACES.map(s => [s, { entries: [{ id: 'star', action: 'star' }] }])) } };
    const next = migrateSettings(saved, 23);
    for (const s of SURFACES) {
      expect(actions(next, s)).toEqual(['star', 'exportEml']);
      expect(actions(migrateSettings(next, 23), s)).toEqual(['star', 'exportEml']);
      expect(actions(migrateSettings(saved, 24), s)).toEqual(['star']);
    }
  });
});
