// @vitest-environment jsdom
// Desktop's layout choices on the phone (Settings > Appearance > Sidebar and Message list): message
// rows on two lines or one, the drawer's density, a view's drawer badge (unread, total or both).
// Each row writes its preference, and the list and drawer follow it.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], prefs: {} }));

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    switch (method) {
      case 'mobile.prefs.get':
        return { ...engine.prefs };
      case 'mobile.prefs.set':
        engine.prefs = { ...engine.prefs, ...params };
        return { ...engine.prefs };
      default:
        throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
    }
  }),
  listen: vi.fn(() => () => {}),
  setAppIcon: vi.fn(async () => {}),
}));

const { default: Appearance } = await import('../settings/Appearance.jsx');
const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { RowFace } = await import('../MessageRow.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS, rowHeight, viewBadge } = await import('../prefs.js');

const sets = () => engine.calls.filter(([m]) => m === 'mobile.prefs.set').map(([, p]) => p);
const tab = (key) => fireEvent.click(screen.getByRole('tab', { name: t(key) }));
const press = (name) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });

beforeEach(() => {
  engine.calls = [];
  engine.prefs = { ...PREF_DEFAULTS };
  useMobileStore.setState({ prefs: { ...PREF_DEFAULTS }, accounts: [] });
});
afterEach(cleanup);

describe('layout preferences', () => {
  it('defaults to desktop\'s values', () => {
    expect(PREF_DEFAULTS).toMatchObject({ emailListStyle: 'compact', sidebarDensity: 'comfortable', viewCountMode: 'unread' });
  });

  it('the message list tab sets rows to one line', async () => {
    render(<Appearance section="message-list" />);
    await press(t('workspace.singleLineRows'));
    expect(sets()).toEqual([{ emailListStyle: 'default' }]);
  });

  it('the sidebar tab sets density and view badges', async () => {
    render(<Appearance section="sidebar" />);
    const row = (titleKey) => screen.getByRole('group', { name: t(titleKey) });
    await act(async () => { fireEvent.click(row('workspace.sidebarDensity').querySelector('button:last-child')); });
    await press(t('workspace.viewCountsBoth'));
    expect(sets()).toEqual([{ sidebarDensity: 'compact' }, { viewCountMode: 'both' }]);
    // The folder icons stay on the tab.
    expect(row('workspace.folderIcons')).toBeTruthy();
    tab('settings.appearance.section.colors');
  });

  it('a one-line row is shorter and says so', () => {
    const one = { ...PREF_DEFAULTS, emailListStyle: 'default' };
    expect(rowHeight(one)).toBeLessThan(rowHeight(PREF_DEFAULTS));
    const row = { uid: 1, fromName: 'Ada', subject: 'Hello', dateMs: Date.UTC(2026, 10, 3), snippet: 'Body', seen: true };
    const { container } = render(<RowFace row={row} prefs={one} as="div" />);
    expect(container.querySelector('.mv-row').classList.contains('mv-row--single')).toBe(true);
    expect(container.querySelector('.mv-row__snippet')).toBe(null);
  });

  it('a view badge follows the count mode, as desktop\'s sidebar', () => {
    expect(viewBadge('unread', 9, 2)).toEqual({ text: '2', unread: true });
    expect(viewBadge('unread', 9, 0)).toBe(null);
    expect(viewBadge('total', 9, 2)).toEqual({ text: '9', unread: false });
    expect(viewBadge('total', 0, 0)).toBe(null);
    expect(viewBadge('both', 9, 2)).toEqual({ text: '2/9', unread: true });
    expect(viewBadge('both', 9, 0)).toEqual({ text: '9', unread: false });
    expect(viewBadge('both', 150, 120)).toEqual({ text: '99+/99+', unread: true });
  });

  it('the drawer draws view badges and its density from the preferences', () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, viewCountMode: 'both', sidebarDensity: 'compact' } });
    const view = { id: 'v1', name: 'Bills', icon: 'star', builtin: null, position: 0, def: {} };
    render(<FolderDrawer account={{ email: 'u@example.test' }} folders={[]} onSelect={() => {}} onClose={() => {}}
      views={[view]} viewCounts={{ v1: 9 }} viewUnread={{ v1: 2 }} onView={() => {}} />);
    expect(document.querySelector('[data-mv-view-open="v1"] .mv-folder__count').textContent).toBe('2/9');
    expect(document.querySelector('.mv-drawer-density-compact')).toBeTruthy();
  });
});

describe('the reading pane on a split screen', () => {
  it('beside the list by default, below it as desktop\'s two-column; none on one column', async () => {
    const { splitMode } = await import('../layout.js');
    expect(PREF_DEFAULTS.layoutMode).toBe('three-column');
    expect(splitMode(true, PREF_DEFAULTS)).toBe('beside');
    expect(splitMode(true, { ...PREF_DEFAULTS, layoutMode: 'two-column' })).toBe('below');
    expect(splitMode(false, { ...PREF_DEFAULTS, layoutMode: 'two-column' })).toBe(null);
  });

  it('the window tab sets it', async () => {
    render(<Appearance section="window" />);
    await press(new RegExp(t('workspace.belowList')));
    expect(sets()).toEqual([{ layoutMode: 'two-column' }]);
  });
});
