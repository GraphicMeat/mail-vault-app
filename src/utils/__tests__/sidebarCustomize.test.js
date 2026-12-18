import { describe, expect, it } from 'vitest';
import {
  SIDEBAR_SHORTCUTS, normalizeSidebarHidden, normalizeShortcutsAt, moveVisibleAccount, reorderVisibleAccounts,
} from '../sidebarCustomize';

describe('sidebar customization helpers', () => {
  it('names every shortcut the sidebar can hide', () => {
    expect(SIDEBAR_SHORTCUTS).toEqual(['scheduled', 'insights', 'views', 'notes', 'contacts']);
  });

  it('normalizes the hidden map to the known booleans', () => {
    const all = { scheduled: false, insights: false, views: false, notes: false, contacts: false, allInboxes: false, links: false, version: true, progress: false };
    expect(normalizeSidebarHidden(undefined)).toEqual(all);
    expect(normalizeSidebarHidden(null)).toEqual(all);
    expect(normalizeSidebarHidden(['notes'])).toEqual(all);
    expect(normalizeSidebarHidden({ notes: true, contacts: 1, bogus: true, views: 'yes' }))
      .toEqual({ ...all, notes: true });
  });

  it('keeps shortcuts above accounts unless told below', () => {
    expect(normalizeShortcutsAt('bottom')).toBe('bottom');
    expect(normalizeShortcutsAt('top')).toBe('top');
    expect(normalizeShortcutsAt('middle')).toBe('top');
    expect(normalizeShortcutsAt(undefined)).toBe('top');
  });

  it('moves an account one step among the shown ones and keeps hidden ones in place', () => {
    const full = ['a', 'hidden', 'b', 'c'];
    const shown = ['a', 'b', 'c'];
    expect(moveVisibleAccount(full, shown, 'b', -1)).toEqual(['b', 'hidden', 'a', 'c']);
    expect(moveVisibleAccount(full, shown, 'b', 1)).toEqual(['a', 'hidden', 'c', 'b']);
    expect(moveVisibleAccount(full, shown, 'a', -1)).toEqual(full);
    expect(moveVisibleAccount(full, shown, 'c', 1)).toEqual(full);
    expect(moveVisibleAccount(full, shown, 'nope', 1)).toEqual(full);
  });

  it('fills the shown accounts back into their own slots in the new order', () => {
    expect(reorderVisibleAccounts(['a', 'hidden', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['c', 'hidden', 'a', 'b']);
  });
});
