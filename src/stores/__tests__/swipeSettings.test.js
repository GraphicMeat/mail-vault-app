import { describe, expect, it, vi } from 'vitest';

vi.mock('../safeStorage', () => ({
  safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
}));

const { useSettingsStore, _mergePersistedSettings, migrateSettings } = await import('../settingsStore');
const { DEFAULT_QUICK_ACTIONS } = await import('../../utils/quickActions');
const { resolveQuickActions, setQuickActionStyle } = await import('../../utils/quickActions');

describe('trackpad swipe settings', () => {
  it('are on by default: left archives, right toggles read', () => {
    const s = useSettingsStore.getState();
    expect(s.trackpadSwipeEnabled).toBe(true);
    expect(s.swipeLeftAction).toBe('archive');
    expect(s.swipeRightAction).toBe('toggleRead');
  });

  it('a stored action this build does not know falls back to the default; none is a choice', () => {
    const current = useSettingsStore.getState();
    const merged = _mergePersistedSettings({ swipeLeftAction: 'launchRockets', swipeRightAction: 'none' }, current);
    expect(merged.swipeLeftAction).toBe('archive');
    expect(merged.swipeRightAction).toBe('none');
    expect(_mergePersistedSettings({ swipeLeftAction: 'snooze' }, current).swipeLeftAction).toBe('snooze');
  });

  it('the setters store a known action and ignore anything else', () => {
    useSettingsStore.getState().setSwipeAction('left', 'snooze');
    useSettingsStore.getState().setSwipeAction('right', 'bogus');
    useSettingsStore.getState().setTrackpadSwipeEnabled(false);
    const s = useSettingsStore.getState();
    expect(s.swipeLeftAction).toBe('snooze');
    expect(s.swipeRightAction).toBe('toggleRead');
    expect(s.trackpadSwipeEnabled).toBe(false);
  });
});

describe('v8 -> v9: Snooze joins saved quick action lists once', () => {
  const saved = () => ({
    quickActions: {
      defaults: {
        row: { entries: [{ id: 'archive', action: 'archive' }] },
        selection: { entries: [{ id: 'markRead', action: 'markRead' }] },
        reader: { entries: [{ id: 'reply', action: 'reply' }] },
      },
    },
  });

  it('appends snooze to the row and selection lists, not the reader', () => {
    const { defaults } = migrateSettings(saved(), 8).quickActions;
    // v10 then appends Unsubscribe, and v17 Go to mailbox, to the row list (see below).
    expect(defaults.row.entries.map(e => e.action)).toEqual(['archive', 'snooze', 'unsubscribe', 'goToMailbox', 'putBack', 'exportEml']);
    expect(defaults.selection.entries.map(e => e.action)).toEqual(['markRead', 'snooze', 'exportEml']);
    expect(defaults.reader.entries.map(e => e.action)).toEqual(['reply', 'keep', 'exportEml']); // v18 appends Keep in bubble
  });

  it('never adds it twice, and leaves a v9 list alone', () => {
    const once = migrateSettings(saved(), 8);
    const twice = migrateSettings(once, 8);
    expect(twice.quickActions.defaults.row.entries.filter(e => e.action === 'snooze')).toHaveLength(1);
    expect(migrateSettings(saved(), 9).quickActions.defaults.row.entries.map(e => e.action)).toEqual(['archive', 'unsubscribe', 'goToMailbox', 'putBack', 'exportEml']);
    expect(migrateSettings(saved(), 10).quickActions.defaults.row.entries.map(e => e.action)).toEqual(['archive', 'goToMailbox', 'putBack', 'exportEml']);
    expect(migrateSettings(saved(), 17).quickActions.defaults.row.entries.map(e => e.action)).toEqual(['archive', 'putBack', 'exportEml']);
  });
});

describe('v9 -> v10: Unsubscribe joins the saved row list once', () => {
  const saved = (row = [{ id: 'archive', action: 'archive' }, { id: 'snooze', action: 'snooze' }]) => ({
    quickActions: {
      defaults: {
        row: { mode: 'radial', entries: row },
        selection: { entries: [{ id: 'markRead', action: 'markRead' }] },
        reader: { entries: [{ id: 'reply', action: 'reply' }] },
      },
    },
  });
  const actions = (state, surface) => state.quickActions.defaults[surface].entries.map(e => e.action);

  it('appends it to a v9 row list, last, and nowhere else', () => {
    const next = migrateSettings(saved(), 9);
    expect(actions(next, 'row')).toEqual(['archive', 'snooze', 'unsubscribe', 'goToMailbox', 'putBack', 'exportEml']);
    expect(next.quickActions.defaults.row.mode).toBe('radial');
    expect(actions(next, 'selection')).toEqual(['markRead', 'exportEml']);
    expect(actions(next, 'reader')).toEqual(['reply', 'keep', 'exportEml']); // v18 appends Keep in bubble
  });

  it('adds it once, even when a list already has it', () => {
    const twice = migrateSettings(migrateSettings(saved(), 9), 9);
    expect(actions(twice, 'row').filter(a => a === 'unsubscribe')).toHaveLength(1);
    const had = saved([{ id: 'unsubscribe', action: 'unsubscribe' }, { id: 'archive', action: 'archive' }]);
    expect(actions(migrateSettings(had, 9), 'row')).toEqual(['unsubscribe', 'archive', 'goToMailbox', 'putBack', 'exportEml']);
  });

  it('leaves a v10 list alone, so removing it after the upgrade sticks', () => {
    expect(actions(migrateSettings(saved(), 10), 'row')).toEqual(['archive', 'snooze', 'goToMailbox', 'putBack', 'exportEml']);
    expect(actions(migrateSettings(saved(), 17), 'row')).toEqual(['archive', 'snooze', 'putBack', 'exportEml']);
  });

  it('is in the row defaults of a new install', () => {
    expect(useSettingsStore.getState().quickActions.defaults.row.entries.some(e => e.action === 'unsubscribe')).toBe(true);
  });
});

describe('v16 -> v17: Go to mailbox joins the saved row list once', () => {
  const saved = (row = [{ id: 'archive', action: 'archive' }]) => ({
    quickActions: {
      defaults: {
        row: { mode: 'radial', entries: row },
        selection: { entries: [{ id: 'markRead', action: 'markRead' }] },
        reader: { entries: [{ id: 'reply', action: 'reply' }] },
      },
    },
  });
  const actions = (state, surface) => state.quickActions.defaults[surface].entries.map(e => e.action);

  it('appends it to a v16 row list, last, and nowhere else', () => {
    const next = migrateSettings(saved(), 16);
    expect(actions(next, 'row')).toEqual(['archive', 'goToMailbox', 'putBack', 'exportEml']);
    expect(actions(next, 'selection')).toEqual(['markRead', 'exportEml']);
    expect(actions(next, 'reader')).toEqual(['reply', 'keep', 'exportEml']); // v18 appends Keep in bubble
  });

  it('adds it once, and leaves a v17 list alone so removing it sticks', () => {
    expect(actions(migrateSettings(migrateSettings(saved(), 16), 16), 'row')).toEqual(['archive', 'goToMailbox', 'putBack', 'exportEml']);
    const had = saved([{ id: 'goToMailbox', action: 'goToMailbox' }, { id: 'archive', action: 'archive' }]);
    expect(actions(migrateSettings(had, 16), 'row')).toEqual(['goToMailbox', 'archive', 'putBack', 'exportEml']);
    expect(actions(migrateSettings(saved(), 17), 'row')).toEqual(['archive', 'putBack', 'exportEml']);
  });

  it('reaches a view\'s own row list and is in the defaults of a new install', () => {
    const key = 'view-key';
    const state = saved();
    state.quickActions.overrides = { [key]: { row: { mode: 'menu', entries: [{ id: 'archive', action: 'archive' }, { id: 'move', action: 'move' }] } } };
    const next = migrateSettings(state, 16).quickActions;
    expect(next.overrides[key].row.entries.map(e => e.action)).toEqual(['archive', 'move', 'goToMailbox', 'putBack', 'exportEml']);
    expect(useSettingsStore.getState().quickActions.defaults.row.entries.map(e => e.action)).toContain('goToMailbox');
  });
});

// Per-view overrides used to be full snapshots of a surface, copied from All
// views when a view was first customized. New defaults and these migrations
// only ever reached All views, and so did every later All-views edit.
describe('quick action migrations reach per-view overrides', () => {
  const key = JSON.stringify(['mailbox', 'acct-1', 'INBOX', 'list', 'all', null]);
  const e = (...actions) => actions.map(action => ({ id: action, action }));
  const style = { palette: 'semantic', radialPagination: false, radialLayout: 'flat' };

  it('v8 -> v9 -> v10 append Snooze and Unsubscribe to a view\'s own lists too', () => {
    const v8 = {
      quickActions: {
        defaults: { row: { entries: e('archive') }, selection: { entries: e('markRead') }, reader: { entries: e('reply') } },
        overrides: { [key]: {
          row: { mode: 'menu', entries: e('archive') },
          selection: { mode: 'menu' },
          reader: { mode: 'radial', entries: e('reply', 'forward') },
        } },
      },
    };
    const { quickActions } = migrateSettings(v8, 8);
    expect(quickActions.defaults.row.entries.map(item => item.action)).toEqual(['archive', 'snooze', 'unsubscribe', 'goToMailbox', 'putBack', 'exportEml']);
    // The view's row list gained both, so it matches All views and is no
    // longer its own; a surface without a list of its own inherits the new one.
    // v18 appended Keep in bubble to the view's own reader list.
    expect(quickActions.overrides[key]).toEqual({
      row: { mode: 'menu' },
      selection: { mode: 'menu' },
      reader: { mode: 'radial', entries: e('reply', 'forward', 'keep', 'exportEml') },
    });
  });

  // Shaped like the report: one INBOX override holding every surface in full,
  // the reader radial, the rows saved before Snooze and Unsubscribe existed,
  // and the selection limit left at 3 while All views says 6.
  const savedDefaults = {
    row: { mode: 'inline', entries: e('archive', 'toggleRead', 'reply', 'deleteServer', 'snooze', 'unsubscribe', 'goToMailbox'), favoriteId: 'archive', ...style },
    selection: { mode: 'inline', entries: e('markRead', 'markUnread', 'archive', 'snooze'), favoriteId: 'archive', ...style, selectionDisplay: 'icon-label', selectionActionLimit: 6 },
    reader: { mode: 'inline', entries: e('reply', 'replyAll', 'forward', 'archive', 'delete'), favoriteId: 'reply', ...style },
  };
  const v14 = () => ({
    quickActions: {
      defaults: savedDefaults,
      overrides: { [key]: {
        row: { ...savedDefaults.row, entries: e('archive', 'toggleRead', 'reply', 'deleteServer') },
        selection: { ...savedDefaults.selection, selectionActionLimit: 3 },
        reader: { ...savedDefaults.reader, mode: 'radial' },
      } },
      styleLinks: { global: false, overrides: { [key]: false } },
    },
  });

  it('v14 -> v15 keeps only what a view sets differently from All views', () => {
    const { quickActions } = migrateSettings(v14(), 14);
    // v18 appended Keep in bubble to the All-views reader list, v22 Put back
    // on server to its row list, v24 Export .eml to every list.
    expect(quickActions.defaults).toEqual({
      ...savedDefaults,
      row: { ...savedDefaults.row, entries: e('archive', 'toggleRead', 'reply', 'deleteServer', 'snooze', 'unsubscribe', 'goToMailbox', 'putBack', 'exportEml') },
      selection: { ...savedDefaults.selection, entries: e('markRead', 'markUnread', 'archive', 'snooze', 'exportEml') },
      reader: { ...savedDefaults.reader, entries: e('reply', 'replyAll', 'forward', 'archive', 'delete', 'keep', 'exportEml') },
    });
    expect(quickActions.overrides).toEqual({ [key]: {
      // v17 appended Go to mailbox to the view's own row list too, and v22 Put back on server.
      row: { entries: e('archive', 'toggleRead', 'reply', 'deleteServer', 'goToMailbox', 'putBack', 'exportEml') },
      selection: { selectionActionLimit: 3 },
      reader: { mode: 'radial' },
    } });
    // Run again, nothing more changes.
    expect(migrateSettings({ quickActions }, 14).quickActions.overrides).toEqual(quickActions.overrides);
  });

  it('v15 lets an All-views edit reach the migrated view, except what it sets itself', () => {
    const scope = { kind: 'mailbox', accountId: 'acct-1', mailbox: 'INBOX' };
    let { quickActions } = migrateSettings(v14(), 14);
    quickActions = setQuickActionStyle(quickActions, 'row', null, { mode: 'menu' });
    quickActions = setQuickActionStyle(quickActions, 'reader', null, { palette: 'neutral' });
    expect(resolveQuickActions(quickActions, 'row', scope).config.mode).toBe('menu');
    expect(resolveQuickActions(quickActions, 'reader', scope).config).toMatchObject({ mode: 'radial', palette: 'neutral' });
    expect(resolveQuickActions(quickActions, 'selection', scope).config.selectionActionLimit).toBe(3);
  });

  it('v15 removes a view that only ever copied All views', () => {
    const copy = { quickActions: { defaults: savedDefaults, overrides: { [key]: { ...savedDefaults } } } };
    expect(migrateSettings(copy, 14).quickActions.overrides).toEqual({});
  });

  it('v15 leaves settings with no quick actions alone', () => {
    // Later steps add their own keys (v19 Advanced, v20 the old sidebar); the quick actions stay absent.
    const migrated = migrateSettings({ theme: 'dark' }, 14);
    expect(migrated).toMatchObject({ theme: 'dark', settingsAdvanced: true });
    expect('quickActions' in migrated).toBe(false);
  });
});

describe('v17 -> v18: Keep in bubble joins the saved reader list once', () => {
  const saved = () => ({
    quickActions: {
      defaults: {
        row: { entries: [{ id: 'archive', action: 'archive' }] },
        selection: { entries: [{ id: 'markRead', action: 'markRead' }] },
        reader: { mode: 'inline', entries: DEFAULT_QUICK_ACTIONS.defaults.reader.entries.filter(e => !['keep', 'exportEml'].includes(e.action)) },
      },
    },
  });
  const actions = (state, surface) => state.quickActions.defaults[surface].entries.map(e => e.action);

  it('appends it to the reader list, so a saved default list is still the default', () => {
    const next = migrateSettings(saved(), 17);
    expect(actions(next, 'reader')).toEqual(DEFAULT_QUICK_ACTIONS.defaults.reader.entries.map(e => e.action));
    expect(actions(next, 'reader').slice(-2)).toEqual(['keep', 'exportEml']);
    expect(actions(next, 'row')).toEqual(['archive', 'putBack', 'exportEml']);
    expect(actions(next, 'selection')).toEqual(['markRead', 'exportEml']);
  });

  it('adds it once, and leaves a v18 list alone', () => {
    const twice = migrateSettings(migrateSettings(saved(), 17), 17);
    expect(actions(twice, 'reader').filter(a => a === 'keep')).toHaveLength(1);
    expect(actions(migrateSettings(saved(), 18), 'reader')).not.toContain('keep');
  });
});


describe('v21 -> v22: Put back on server joins the saved row list once', () => {
  const saved = (row = [{ id: 'archive', action: 'archive' }]) => ({
    quickActions: {
      defaults: {
        row: { mode: 'radial', entries: row },
        selection: { entries: [{ id: 'markRead', action: 'markRead' }] },
        reader: { entries: [{ id: 'reply', action: 'reply' }] },
      },
    },
  });
  const actions = (state, surface) => state.quickActions.defaults[surface].entries.map(e => e.action);

  it('appends it to a v21 row list, and nowhere else', () => {
    const next = migrateSettings(saved(), 21);
    expect(actions(next, 'row')).toEqual(['archive', 'putBack', 'exportEml']);
    expect(actions(next, 'selection')).toEqual(['markRead', 'exportEml']);
    expect(actions(next, 'reader')).toEqual(['reply', 'exportEml']);
  });

  it('adds it once, and leaves a v22 list alone so removing it sticks', () => {
    expect(actions(migrateSettings(migrateSettings(saved(), 21), 21), 'row')).toEqual(['archive', 'putBack', 'exportEml']);
    expect(actions(migrateSettings(saved(), 22), 'row')).toEqual(['archive', 'exportEml']);
  });

  it('ends the row defaults of a new install with Export .eml (v24), so a migrated default list is still the default', () => {
    expect(DEFAULT_QUICK_ACTIONS.defaults.row.entries.at(-1).action).toBe('exportEml');
  });
});
