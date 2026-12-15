// @vitest-environment jsdom
// The drawer as desktop's sidebar lays it out: the shortcuts (Insights, Views, Notes to Self,
// Contacts) above the folders, or below them (desktop's `sidebarShortcutsAt`), each one hidden by
// desktop's `sidebarHidden` map; the bottom bar (Focus and the privacy switch, desktop's
// `sidebarFooter`); Settings always. Customize Sidebar holds the same choices as desktop's, and
// the drawer covers the whole screen, with its own close button on the right.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, cleanup, fireEvent, within, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';
import { ALL_INBOXES } from '../folders.js';

// The engine answers a prefs write with every pref as now stored.
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params) => {
    if (method !== 'mobile.prefs.set') return {};
    const { useMobileStore: store } = await import('../store.js');
    return { ...store.getState().prefs, ...params };
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS, visibleAccounts } = await import('../prefs.js');

const a1 = { id: 'a1', email: 'ada@example.test', displayName: 'Ada' };
const a2 = { id: 'a2', email: 'bo@example.test', displayName: 'Bo' };
const folder = (path, specialUse = null) => ({ path, name: path, specialUse, unseen: 0, total: 0, depth: 0, noselect: false });
const views = [{ id: 'v1', name: 'Receipts', icon: 'receipt' }];

beforeEach(() => {
  try { window.localStorage.clear(); } catch { /* none */ }
  useMobileStore.setState({ prefs: { ...PREF_DEFAULTS } });
});
afterEach(cleanup);

function draw(props = {}) {
  return render(
    <FolderDrawer
      account={a1}
      accounts={[a1, a2]}
      folders={[folder('INBOX', '\\Inbox'), folder('Sent', '\\Sent')]}
      activeFolder="INBOX"
      onSelect={() => {}}
      onClose={() => {}}
      onSettings={() => {}}
      onSwitchAccount={() => {}}
      views={views}
      onView={() => {}}
      onFocus={() => {}}
      onNotes={() => {}}
      onContacts={() => {}}
      onInsights={() => {}}
      {...props}
    />,
  );
}

const drawer = () => document.querySelector('.mv-drawer');
const pos = (el) => [...drawer().querySelectorAll('button, [data-mv-views]')].indexOf(el);
const inbox = () => drawer().querySelector('.mv-folders button');
const shortcut = (attr) => drawer().querySelector(`[${attr}]`);

describe('the shortcuts', () => {
  it('sit above the folders by default: Views above the inboxes', () => {
    draw();
    for (const attr of ['data-mv-views', 'data-mv-notes-open', 'data-mv-contacts-open', 'data-mv-insights-open']) {
      expect(shortcut(attr), attr).toBeTruthy();
      expect(pos(shortcut(attr)), attr).toBeLessThan(pos(inbox()));
    }
  });

  it('sit above All Inboxes and its accounts too', () => {
    draw({ activeFolder: ALL_INBOXES });
    const all = drawer().querySelector('[data-mv-drawer-all-inboxes]');
    expect(pos(shortcut('data-mv-views'))).toBeLessThan(pos(all));
  });

  it('sit below the folders when desktop\'s position says below', () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, sidebarShortcutsAt: 'bottom' } });
    draw();
    for (const attr of ['data-mv-views', 'data-mv-notes-open', 'data-mv-contacts-open', 'data-mv-insights-open']) {
      expect(pos(shortcut(attr)), attr).toBeGreaterThan(pos(inbox()));
    }
  });

  it('each hides by desktop\'s hidden map', () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, sidebarHidden: { notes: true, contacts: true, insights: true, views: true } } });
    draw();
    for (const attr of ['data-mv-views', 'data-mv-notes-open', 'data-mv-contacts-open', 'data-mv-insights-open']) {
      expect(shortcut(attr), attr).toBeNull();
    }
  });
});

describe('the bottom bar', () => {
  it('holds Settings, Focus and the privacy switch', () => {
    draw();
    const footer = drawer().querySelector('.mv-drawer__footer');
    for (const attr of ['data-mv-settings', 'data-mv-focus-open', 'data-mv-privacy']) expect(footer.querySelector(`[${attr}]`), attr).toBeTruthy();
  });

  it('turned off, leaves Settings only', () => {
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, sidebarFooter: false } });
    draw();
    expect(shortcut('data-mv-settings')).toBeTruthy();
    expect(shortcut('data-mv-focus-open')).toBeNull();
    expect(shortcut('data-mv-privacy')).toBeNull();
  });
});

describe('Customize Sidebar', () => {
  const open = () => {
    fireEvent.click(shortcut('data-mv-drawer-customize-open'));
    return document.querySelector('[data-mv-drawer-customize]');
  };

  it('offers desktop\'s choices the phone draws: each shortcut, the position, All Inboxes, the bottom bar', () => {
    draw();
    const sheet = open();
    for (const key of ['insights.title', 'views.section', 'notes.title', 'contacts.title', 'sidebar.allInboxes', 'sidebar.customize.bottomBar']) {
      expect(within(sheet).getByRole('switch', { name: t(key) }), key).toBeTruthy();
    }
    expect(within(sheet).getByRole('button', { name: t('sidebar.customize.above') })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: t('sidebar.customize.below') })).toBeTruthy();
    // The position choice says what it moves, as desktop's heading does.
    const group = within(sheet).getByRole('group', { name: t('sidebar.customize.position') });
    expect(group.previousElementSibling.textContent).toBe(t('sidebar.customize.position'));
    // Desktop's rows the phone has no place for say where they are.
    expect(sheet.textContent).toContain(t('mobile.quickActions.onDesktop', { name: t('sidebar.customize.links') }));
    expect(sheet.textContent).toContain(t('mobile.quickActions.onDesktop', { name: t('sidebar.customize.progress') }));
  });

  it('saves each choice under desktop\'s names', async () => {
    draw();
    const sheet = open();
    const prefs = () => useMobileStore.getState().prefs;
    fireEvent.click(within(sheet).getByRole('switch', { name: t('notes.title') }));
    await waitFor(() => expect(prefs().sidebarHidden.notes).toBe(true));
    fireEvent.click(within(sheet).getByRole('switch', { name: t('sidebar.allInboxes') }));
    await waitFor(() => expect(prefs().sidebarHidden.allInboxes).toBe(true));
    expect(prefs().sidebarHidden.notes).toBe(true);
    fireEvent.click(within(sheet).getByRole('switch', { name: t('sidebar.customize.bottomBar') }));
    await waitFor(() => expect(prefs().sidebarFooter).toBe(false));
    fireEvent.click(within(sheet).getByRole('button', { name: t('sidebar.customize.below') }));
    await waitFor(() => expect(prefs().sidebarShortcutsAt).toBe('bottom'));
  });

  it('orders the accounts, as desktop\'s does', async () => {
    draw();
    const sheet = open();
    fireEvent.click(within(sheet).getByRole('button', { name: t('sidebar.customize.moveDown', { name: 'Ada' }) }));
    await waitFor(() => expect(useMobileStore.getState().prefs.accountOrder).toEqual(['a2', 'a1']));
  });

  it('a hidden account keeps its place in the order', async () => {
    useMobileStore.setState({ accounts: [a1, { id: 'h', email: 'h@example.test', hidden: true }, a2] });
    draw();
    const sheet = open();
    fireEvent.click(within(sheet).getByRole('button', { name: t('sidebar.customize.moveDown', { name: 'Ada' }) }));
    await waitFor(() => expect(useMobileStore.getState().prefs.accountOrder).toEqual(['a2', 'h', 'a1']));
    useMobileStore.setState({ accounts: [] });
  });

  it('lists the accounts inside their groups, as desktop, each moving within its own group', async () => {
    const a3 = { id: 'a3', email: 'cy@example.test', displayName: 'Cy' };
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountGroups: { list: [{ name: 'Work' }], members: { a2: 'Work', a3: 'Work' } } } });
    draw({ accounts: [a1, a2, a3] });
    const sheet = open();
    const work = within(sheet).getByRole('group', { name: 'Work' });
    expect(work.textContent).toContain('Work');
    expect(within(work).getByText('Bo')).toBeTruthy();
    expect(within(work).getByText('Cy')).toBeTruthy();
    expect(within(work).queryByText('Ada')).toBeNull();
    // Bo leads its group: it cannot go up past it, though Ada is above in the list.
    expect(within(work).getByRole('button', { name: t('sidebar.customize.moveUp', { name: 'Bo' }) }).disabled).toBe(true);
    expect(within(sheet).getByRole('button', { name: t('sidebar.customize.moveDown', { name: 'Ada' }) }).disabled).toBe(true);
    fireEvent.click(within(work).getByRole('button', { name: t('sidebar.customize.moveDown', { name: 'Bo' }) }));
    await waitFor(() => expect(useMobileStore.getState().prefs.accountOrder).toEqual(['a1', 'a3', 'a2']));
  });

  it('is there even with no shortcut to hide', () => {
    draw({ onView: undefined, onNotes: null, onContacts: null, onInsights: null });
    expect(shortcut('data-mv-drawer-customize-open')).toBeTruthy();
  });
});

describe('the account order', () => {
  it('puts the accounts in the saved order, any not in it after, hidden ones left out', () => {
    const list = [a1, a2, { id: 'a3', email: 'c@example.test' }, { id: 'a4', email: 'd@example.test', hidden: true }];
    expect(visibleAccounts(list, ['a3', 'a1']).map((a) => a.id)).toEqual(['a3', 'a1', 'a2']);
    expect(visibleAccounts(list).map((a) => a.id)).toEqual(['a1', 'a2', 'a3']);
  });
});

describe('the full-screen drawer', () => {
  it('covers the whole width', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/mobile/mobile.css'), 'utf8');
    expect(css).toMatch(/\n\.mv-drawer \{[^}]*width: 100%;/);
    // Its rows end before the right safe area (the Duo's rail, a notch on the right).
    expect(css).toMatch(/\n\.mv-drawer \{[^}]*padding: calc\(var\(--mv-safe-top\) \+ 8px\) var\(--mv-safe-right\)/);
  });

  it('closes from its own button at the head\'s end', () => {
    const onClose = vi.fn();
    draw({ onClose });
    const close = screen.getByRole('button', { name: t('common.close') });
    expect(close.closest('.mv-drawer__head')).toBeTruthy();
    expect(close.closest('.mv-drawer__head').lastElementChild).toBe(close);
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
