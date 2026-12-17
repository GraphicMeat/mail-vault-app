// @vitest-environment jsdom
// The drawer acts as desktop's sidebar (utils/sidebarSelection.js is the one rule): All Inboxes,
// every group and every account stay drawn whatever is open, and only the mark moves. A group's
// mark is a rounded row as desktop's; the account list sits clear of the shortcuts' rule; Views
// folds as on desktop.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, cleanup, fireEvent, act, screen } from '@testing-library/react';

const engine = vi.hoisted(() => ({ calls: [], prefs: {} }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.prefs.set') { engine.prefs = { ...engine.prefs, ...params }; return { ...engine.prefs }; }
    if (method === 'mobile.prefs.get') return { ...engine.prefs };
    if (method === 'mobile.folders.list') return { folders: [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', unseen: 0, depth: 0 }, { path: 'Sent', name: 'Sent', specialUse: '\\sent', unseen: 0, depth: 0 }] };
    return {};
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');
const { ALL_INBOXES } = await import('../folders.js');
const { t } = await import('../i18n.js');

const css = readFileSync(resolve(__dirname, '../mobile.css'), 'utf8');
const accounts = [{ id: 'a1', email: 'me@x.test' }, { id: 'a2', email: 'home@x.test' }, { id: 'a3', email: 'kid@x.test' }];
const groups = { list: [{ name: 'Personal', color: '#22aa55', icon: '🏠' }], members: { a2: 'Personal', a3: 'Personal' } };
const folders = [
  { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', unseen: 2, depth: 0 },
  { path: 'Sent', name: 'Sent', specialUse: '\\sent', unseen: 0, depth: 0 },
];

beforeEach(() => {
  engine.calls = [];
  engine.prefs = { ...PREF_DEFAULTS, accountGroups: groups };
  try { window.localStorage.clear(); } catch { /* none */ }
  useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountGroups: groups }, accounts, unread: {} });
});
afterEach(cleanup);

const drawer = (props = {}) => (
  <FolderDrawer account={accounts[1]} accounts={accounts} folders={folders} activeFolder="INBOX"
    onSelect={() => {}} onSelectIn={() => {}} onSelectAccount={() => {}} onClose={() => {}} onSwitchAccount={() => {}}
    onAllInboxes={() => {}} onOpenGroup={() => {}} {...props} />
);
const accountRows = () => [...document.querySelectorAll('[data-mv-drawer-account]')].map((e) => e.dataset.mvDrawerAccount);
const current = (el) => el?.getAttribute('aria-current') === 'true';

describe('one selection, no hopping', () => {
  it('an account\'s Inbox keeps All Inboxes, every group and every account drawn', () => {
    render(drawer());
    expect(document.querySelector('[data-mv-drawer-all-inboxes]')).toBeTruthy();
    expect(document.querySelector('[data-mv-group="Personal"]')).toBeTruthy();
    expect(accountRows()).toEqual(['a1', 'a2', 'a3']);
  });

  it('marks only the account in front and its Inbox, as desktop does', () => {
    render(drawer());
    expect(current(document.querySelector('[data-mv-drawer-all-inboxes]'))).toBe(false);
    expect(current(document.querySelector('[data-mv-group="Personal"]'))).toBe(false);
    expect(current(document.querySelector('[data-mv-drawer-account="a2"]'))).toBe(true);
    expect(current(document.querySelector('[data-mv-drawer-account="a1"]'))).toBe(false);
    const inbox = screen.getByRole('button', { name: new RegExp(`^${t('sidebar.inbox')}`) });
    expect(current(inbox)).toBe(true);
  });

  it('All Inboxes draws the same rows, and marks only its own', () => {
    const { rerender } = render(drawer());
    const before = accountRows();
    rerender(drawer({ activeFolder: ALL_INBOXES }));
    expect(accountRows()).toEqual(before);
    expect(document.querySelector('[data-mv-group="Personal"]')).toBeTruthy();
    expect(current(document.querySelector('[data-mv-drawer-all-inboxes]'))).toBe(true);
    expect(document.querySelector('[data-mv-drawer-account][aria-current="true"]')).toBeNull();
  });

  it('a group inbox marks the group row only', () => {
    render(drawer({ activeFolder: ALL_INBOXES, inboxGroup: 'Personal' }));
    expect(current(document.querySelector('[data-mv-group="Personal"]'))).toBe(true);
    expect(current(document.querySelector('[data-mv-drawer-all-inboxes]'))).toBe(false);
    expect(accountRows()).toEqual(['a1', 'a2', 'a3']);
  });

  it('an open view marks the view only', () => {
    render(drawer({ views: [{ id: 'v1', name: 'Bills' }], onView: () => {}, activeView: 'v1' }));
    expect(document.querySelector('[data-mv-drawer-account][aria-current="true"]')).toBeNull();
    expect(document.querySelector('.mv-folders [aria-current="true"]:not([data-mv-view-open])')).toBeNull();
    expect(current(document.querySelector('[data-mv-view-open="v1"]'))).toBe(true);
  });

  it('a tap on an account opens it as desktop does (the folder last read), not a fixed Inbox', () => {
    const onSelectAccount = vi.fn();
    const onSelectIn = vi.fn();
    render(drawer({ onSelectAccount, onSelectIn }));
    fireEvent.click(document.querySelector('[data-mv-drawer-account="a1"]'));
    expect(onSelectAccount).toHaveBeenCalledWith('a1');
    expect(onSelectIn).not.toHaveBeenCalled();
  });

  it('a picked account\'s folders start folded, as desktop\'s foldOnSelect; not in the account tree', () => {
    const { unmount } = render(drawer());
    fireEvent.click(document.querySelector('[data-mv-drawer-account="a2"]'));
    expect(document.querySelector('[data-mv-drawer-fold]').getAttribute('aria-expanded')).toBe('false');
    unmount();
    window.localStorage.clear();
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountGroups: groups, sidebarFolders: 'tree' } });
    render(drawer());
    fireEvent.click(document.querySelector('[data-mv-drawer-account="a2"]'));
    expect(JSON.parse(window.localStorage.getItem('mv.mobile.drawerFolded') || '{}').a2).toBeUndefined();
  });

  it('a folded group hides all its accounts, the one in front too, as desktop does', async () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountGroups: { ...groups, list: [{ ...groups.list[0], collapsed: true }] } } });
    render(drawer());
    expect(accountRows()).toEqual(['a1']);
  });

  it('All Inboxes hidden in Customize Sidebar leaves the drawer too', () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountGroups: groups, sidebarHidden: { allInboxes: true } } });
    render(drawer());
    expect(document.querySelector('[data-mv-drawer-all-inboxes]')).toBeNull();
  });

  it('account tree mode: each account\'s folders under its row, the open one marked under its own account', async () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountGroups: groups, sidebarFolders: 'tree' } });
    render(drawer());
    expect(accountRows()).toEqual(['a1', 'a2', 'a3']);
    expect(document.querySelector('[data-mv-drawer-account-fold="a2"]')).toBeTruthy();
    const section = document.querySelector('[data-mv-drawer-account="a2"]').closest('.mv-drawer__section');
    expect(current(section.querySelector('.mv-folders [aria-current="true"]'))).toBe(true);
  });
});

describe('the look, as desktop\'s', () => {
  it('a selected group is one rounded row, fold arrow included, in the switcher too', () => {
    render(drawer({ activeFolder: ALL_INBOXES, inboxGroup: 'Personal' }));
    const item = document.querySelector('[data-mv-group="Personal"]').closest('.mv-group-item');
    expect(item.classList.contains('mv-group-item--active')).toBe(true);
    // The tint is the whole row's, rounded and inset as a folder's, not a square on the name alone.
    const rule = css.match(/\.mv-group-item--active\s*\{([^}]*)\}/);
    expect(rule?.[1]).toMatch(/border-radius:\s*8px/);
    expect(rule?.[1]).toMatch(/background:/);
    expect(css).not.toMatch(/\.mv-group-item--active \.mv-group\s*\{[^}]*background:\s*color-mix/);
  });

  it('a selected account row is rounded too', () => {
    render(drawer());
    expect(document.querySelector('[data-mv-drawer-account="a2"]').getAttribute('aria-current')).toBe('true');
    // The tint is the whole row's (.mv-acct, a trailing fold arrow too), and .mv-acct is rounded.
    expect(css).toMatch(/\.mv-acct:has\(> \.mv-acct__main\[aria-current="true"\]\)\s*\{[^}]*background:/);
    expect(css.match(/\.mv-acct\s*\{([^}]*)\}/)?.[1]).toMatch(/border-radius:\s*8px/);
  });

  it('the account list sits clear of the shortcuts\' rule, as desktop\'s gap', () => {
    render(drawer({ views: [{ id: 'v1', name: 'Bills' }], onView: () => {} }));
    const list = document.querySelector('[data-mv-drawer-accounts]');
    expect(list).toBeTruthy();
    expect(list.previousElementSibling?.hasAttribute('data-mv-shortcuts')).toBe(true);
    expect(css).toMatch(/\.mv-drawer__shortcuts--top \+ \.mv-drawer__accounts\s*\{[^}]*padding-top:\s*8px/);
  });
});

describe('Views folds as on desktop', () => {
  const views = [{ id: 'v1', name: 'Bills' }, { id: 'v2', name: 'Travel' }];
  it('the heading folds the section, and the fold is kept', async () => {
    const first = render(drawer({ views, onView: () => {} }));
    const fold = document.querySelector('[data-mv-views-fold]');
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelectorAll('[data-mv-view-open]').length).toBe(2);
    await act(async () => { fireEvent.click(fold); });
    expect(document.querySelector('[data-mv-views-fold]').getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelectorAll('[data-mv-view-open]').length).toBe(0);
    first.unmount();
    render(drawer({ views, onView: () => {} }));
    expect(document.querySelector('[data-mv-views-fold]').getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelectorAll('[data-mv-view-open]').length).toBe(0);
  });
});
