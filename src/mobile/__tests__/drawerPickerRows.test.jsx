// @vitest-environment jsdom
// The drawer draws its account list in the account switcher's layout (one row component for both):
// avatar, name over address, the unread count as a badge at the row's end, the selection a tinted
// row with no check mark. The drawer has no switcher button of its own; Add account sits under
// the accounts, and the front account's folders fold from the Folders heading.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { t } from '../i18n.js';
import { ALL_INBOXES } from '../folders.js';

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async () => ({})),
  listen: vi.fn(() => () => {}),
}));

const { default: FolderDrawer } = await import('../FolderDrawer.jsx');
const { default: AccountSwitcher } = await import('../AccountSwitcher.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');

const accounts = [
  { id: 'a1', email: 'ada@example.test', displayName: 'Ada Lovelace' },
  { id: 'a2', email: 'grace@example.test', displayName: 'Grace Hopper' },
];
const unread = { a1: 7, a2: 3 };
const folder = (path, specialUse = null) => ({ path, name: path, specialUse, unseen: 0, total: 0, depth: 0, noselect: false });

beforeEach(() => {
  useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, gravatarEnabled: false }, accounts, unread });
});
afterEach(cleanup);

const drawer = (props = {}) => render(
  <FolderDrawer account={accounts[0]} accounts={accounts} unread={unread} folders={[folder('INBOX', '\\Inbox'), folder('Sent', '\\Sent')]}
    activeFolder="INBOX" onSelect={() => {}} onSelectIn={() => {}} onSelectAccount={() => {}} onAllInboxes={() => {}}
    onClose={() => {}} onSwitchAccount={() => {}} onAddAccount={() => {}} {...props} />,
);

describe('the drawer account list in the switcher layout', () => {
  it('has no switcher button of its own', () => {
    drawer();
    const panel = screen.getByRole('dialog', { name: t('mobile.drawer.title') });
    expect(within(panel).queryByRole('button', { name: t('mobile.switcher.open', { email: 'ada@example.test' }) })).toBeNull();
  });

  it('draws each account as a switcher row: avatar, name over address, badge', () => {
    drawer();
    const row = document.querySelector('[data-mv-drawer-account="a2"]');
    expect(row.classList.contains('mv-acct__main')).toBe(true);
    expect(row.querySelector('.mv-avatar')).toBeTruthy();
    expect(row.querySelector('.mv-acct__name').textContent).toBe('Grace Hopper');
    expect(row.querySelector('.mv-acct__email--sub').textContent).toBe('grace@example.test');
    expect(row.querySelector('.mv-badge').textContent).toBe('3');
  });

  it('draws All Inboxes as the switcher does, its count a badge', () => {
    drawer({ activeFolder: ALL_INBOXES, account: null });
    const row = document.querySelector('[data-mv-drawer-all-inboxes]');
    expect(row.classList.contains('mv-acct__main')).toBe(true);
    expect(row.querySelector('.mv-avatar--all')).toBeTruthy();
    expect(row.querySelector('.mv-badge').textContent).toBe('10');
    expect(row.getAttribute('aria-current')).toBe('true');
  });

  it('marks the selection without a check mark, in the drawer and the switcher', () => {
    drawer();
    expect(document.querySelector('[data-mv-drawer-account="a1"]').getAttribute('aria-current')).toBe('true');
    expect(document.querySelector('.mv-acct__check')).toBeNull();
    cleanup();
    render(<AccountSwitcher accounts={accounts} activeAccountId="a1" unread={unread} onSelect={() => {}} onAdd={() => {}} onClose={() => {}}
      allInboxes={{ unread: 10 }} onAllInboxes={() => {}} />);
    expect(document.querySelector('.mv-acct__check')).toBeNull();
    expect(document.querySelector('.mv-acct__main[aria-current="true"]').textContent).toContain('Ada Lovelace');
  });

  it('offers Add account under the accounts', () => {
    const onAddAccount = vi.fn();
    drawer({ onAddAccount });
    const add = document.querySelector('[data-mv-drawer-accounts] [data-mv-drawer-add-account]');
    expect(add.textContent).toContain(t('sidebar.addAccount'));
    fireEvent.click(add);
    expect(onAddAccount).toHaveBeenCalledTimes(1);
  });

  it('folds the front account\'s folders from the Folders heading', () => {
    drawer();
    const fold = document.querySelector('[data-mv-drawer-fold]');
    expect(fold.closest('[data-mv-drawer-folders]')).toBeTruthy();
    expect(fold.textContent).toContain(t('sidebar.folders'));
  });
});
