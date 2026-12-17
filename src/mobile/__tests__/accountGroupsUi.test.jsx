// @vitest-environment jsdom
// Desktop's account groups on the phone: the switcher and All Inboxes' drawer list ungrouped
// accounts first, then each group under its row (emoji, colour, fold) drawn as desktop's
// `sidebarGroupStyle`; tapping the row folds the group, written to `accountGroups`.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, cleanup, fireEvent, act } from '@testing-library/react';

const engine = vi.hoisted(() => ({ calls: [], prefs: {} }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.prefs.set') { engine.prefs = { ...engine.prefs, ...params }; return { ...engine.prefs }; }
    if (method === 'mobile.prefs.get') return { ...engine.prefs };
    return {};
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: AccountSwitcher } = await import('../AccountSwitcher.jsx');
const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');
const { ALL_INBOXES } = await import('../folders.js');

const accounts = [{ id: 'a1', email: 'me@x.test' }, { id: 'a2', email: 'work@x.test' }, { id: 'a3', email: 'job@x.test' }];
const groups = { list: [{ name: 'Work', color: '#ff0000', icon: '💼' }], members: { a2: 'work', a3: 'Work' } };
const emails = () => [...document.querySelectorAll('.mv-acct__email, [data-mv-account-section] .mv-drawer__account-email')].map((e) => e.textContent);

beforeEach(() => {
  engine.calls = [];
  // No Gravatar lookups: the engine calls under test are the groups' own.
  engine.prefs = { ...PREF_DEFAULTS, accountGroups: groups, gravatarEnabled: false };
  useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountGroups: groups, gravatarEnabled: false }, accounts });
});
afterEach(cleanup);

describe('account groups', () => {
  it('the switcher lists ungrouped accounts, then the group under its row; a tap folds it', async () => {
    render(<AccountSwitcher accounts={accounts} activeAccountId="a1" unread={{}} onSelect={() => {}} onAdd={() => {}} onClose={() => {}} />);
    const head = document.querySelector('[data-mv-group="Work"]');
    expect(head.textContent).toContain('Work');
    expect(head.textContent).toContain('💼');
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect([...document.querySelectorAll('.mv-acct__email')].map((e) => e.textContent)).toEqual(['me@x.test', 'work@x.test', 'job@x.test']);
    await act(async () => { fireEvent.click(head); });
    expect(engine.calls.at(-1)).toEqual(['mobile.prefs.set', { accountGroups: { ...groups, list: [{ ...groups.list[0], collapsed: true }] } }]);
    expect([...document.querySelectorAll('.mv-acct__email')].map((e) => e.textContent)).toEqual(['me@x.test']);
  });

  it('as on desktop, a tap on the group opens its inbox; its arrow folds it', async () => {
    const onOpenGroup = vi.fn();
    render(<AccountSwitcher accounts={accounts} activeAccountId="a1" unread={{}} onSelect={() => {}} onAdd={() => {}} onClose={() => {}} onOpenGroup={onOpenGroup} />);
    await act(async () => { fireEvent.click(document.querySelector('[data-mv-group="Work"]')); });
    expect(onOpenGroup).toHaveBeenCalledWith('Work');
    expect(engine.calls.some(([m]) => m === 'mobile.prefs.set')).toBe(false);
    const fold = document.querySelector('[data-mv-group-fold="Work"]');
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    await act(async () => { fireEvent.click(fold); });
    expect(engine.calls.at(-1)).toEqual(['mobile.prefs.set', { accountGroups: { ...groups, list: [{ ...groups.list[0], collapsed: true }] } }]);
  });

  it('All Inboxes\' drawer opens a group\'s inbox the same way, and marks the one open', async () => {
    const onOpenGroup = vi.fn();
    render(<FolderDrawer account={null} accounts={accounts} folders={[]} activeFolder={ALL_INBOXES} inboxGroup="Work" onSelect={() => {}} onSelectIn={() => {}} onClose={() => {}} onOpenGroup={onOpenGroup} />);
    const row = document.querySelector('[data-mv-group="Work"]');
    expect(row.getAttribute('aria-current')).toBe('true');
    await act(async () => { fireEvent.click(row); });
    expect(onOpenGroup).toHaveBeenCalledWith('Work');
  });

  it('as on desktop, the drawer marks the group whose inbox is open, not All Inboxes', () => {
    render(<FolderDrawer account={null} accounts={accounts} folders={[]} activeFolder={ALL_INBOXES} inboxGroup="Work" onSelect={() => {}} onSelectIn={() => {}} onClose={() => {}} onOpenGroup={() => {}} />);
    expect(document.querySelector('[data-mv-group="Work"]').getAttribute('aria-current')).toBe('true');
    expect(document.querySelector('[data-mv-drawer-all-inboxes]')?.getAttribute('aria-current')).not.toBe('true');
  });

  it('as on desktop, a group row carries its accounts\' unread count', () => {
    render(<AccountSwitcher accounts={accounts} activeAccountId="a1" unread={{ a1: 5, a2: 3, a3: 4 }} onSelect={() => {}} onAdd={() => {}} onClose={() => {}} onOpenGroup={() => {}} />);
    expect(document.querySelector('[data-mv-group-unread="Work"]')?.textContent).toBe('7');
    cleanup();
    render(<FolderDrawer account={null} accounts={accounts} unread={{ a2: 1 }} folders={[]} activeFolder={ALL_INBOXES} onSelect={() => {}} onSelectIn={() => {}} onClose={() => {}} onOpenGroup={() => {}} />);
    expect(document.querySelector('[data-mv-group-unread="Work"]')?.textContent).toBe('1');
  });

  it('the group row follows the group style', () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountGroups: groups, sidebarGroupStyle: 'trailing' } });
    render(<AccountSwitcher accounts={accounts} activeAccountId="a1" unread={{}} onSelect={() => {}} onAdd={() => {}} onClose={() => {}} />);
    expect(document.querySelector('[data-mv-group="Work"]').classList.contains('mv-group--trailing')).toBe(true);
  });

  it('no groups: no rows', () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS } });
    render(<AccountSwitcher accounts={accounts} activeAccountId="a1" unread={{}} onSelect={() => {}} onAdd={() => {}} onClose={() => {}} />);
    expect(document.querySelector('[data-mv-group]')).toBeNull();
  });

  it('All Inboxes\' drawer groups its account sections the same way', () => {
    render(<FolderDrawer account={null} accounts={accounts} folders={[]} activeFolder={ALL_INBOXES} onSelect={() => {}} onSelectIn={() => {}} onClose={() => {}} />);
    expect(document.querySelector('[data-mv-group="Work"]')).toBeTruthy();
  });

  it('the sidebar tab sets the group row style', async () => {
    const { default: Appearance } = await import('../settings/Appearance.jsx');
    const { t } = await import('../i18n.js');
    const { screen } = await import('@testing-library/react');
    render(<Appearance section="sidebar" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('workspace.groupRowsBubble') })); });
    expect(engine.calls.at(-1)).toEqual(['mobile.prefs.set', { sidebarGroupStyle: 'bubble' }]);
  });
});
