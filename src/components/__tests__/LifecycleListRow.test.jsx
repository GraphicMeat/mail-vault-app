// @vitest-environment jsdom
//
// A daily tip in the inbox list acts like a mail of its own: bold while unread,
// plain once read, opened with a click or Enter. Its actions are the row actions the
// user set up for mail (inline, menu, wheel), offering only what a lesson has:
// Mark as read and Delete; there is no Delete button of its own. It is
// not a list row: no `.virtual-row` (the swipe and the list's actions find rows
// by it), nothing draggable, and a Delete key on it deletes the tip, never the
// email the list has selected.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setLocale, t } from '../../i18n/index.js';
import '../../services/workflows/bindStoreActions';

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal()),
  lifecycleSync: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleMarkSeen: vi.fn().mockResolvedValue({ rows: [] }),
  lifecycleDismiss: vi.fn().mockResolvedValue({ rows: [] }),
}));

const api = await import('../../services/api');
const { useMailStore } = await import('../../stores/mailStore');
const { useSettingsStore } = await import('../../stores/settingsStore');
const { useLifecycleStore } = await import('../../stores/lifecycleStore');
const { LifecycleListRow } = await import('../LifecycleListRows');
const { LifecyclePinnedRows } = await import('../LifecyclePinnedRows');
const { useKeyboardShortcuts } = await import('../../hooks/useKeyboardShortcuts');
const { DEFAULT_QUICK_ACTIONS } = await import('../../utils/quickActions');

/** The row actions as the user set them up: `mode` and the actions listed, in order. */
const rowActions = (mode, actions, favoriteId = actions[0]) => useSettingsStore.setState({ quickActions: {
  ...DEFAULT_QUICK_ACTIONS,
  defaults: { ...DEFAULT_QUICK_ACTIONS.defaults, row: { ...DEFAULT_QUICK_ACTIONS.defaults.row, mode, favoriteId, entries: actions.map((action) => ({ id: action, action })) } },
} });
const MAIL_ACTIONS = ['archive', 'toggleRead', 'star', 'reply', 'deleteServer', 'deleteEverywhere', 'spam'];
const inRow = () => screen.getByTestId('lifecycle-row-actions');

// The app's own shortcut layer, with a delete that would delete the selected email.
function WithShortcuts({ onDelete, children }) {
  useKeyboardShortcuts({ delete: onDelete });
  return children;
}

const TIP = { id: 'tip:1', kind: 'tip', atMs: Date.UTC(2026, 11, 9, 9), seen: false, dismissed: false };
const NOTE = { id: 'free-nudge', kind: 'free-nudge', atMs: Date.UTC(2026, 11, 1), seen: false, dismissed: false };

beforeEach(async () => {
  await setLocale('en');
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  useMailStore.setState({ accounts: [{ id: 'acct' }], activeAccountId: 'acct', activeMailbox: 'INBOX', unifiedFolder: null, mailboxScope: null, selectedEmailId: 'acct|INBOX|7' });
  useLifecycleStore.setState({ rows: [TIP, NOTE], openId: null });
  api.lifecycleMarkSeen.mockClear();
  api.lifecycleDismiss.mockClear();
});
afterEach(cleanup);

const draw = (row = TIP, props = {}) => render(<LifecycleListRow row={row} height={52} compact {...props} />);
const rowEl = () => screen.getByTestId('lifecycle-list-row');

describe('a tip in the list', () => {
  it('reads as a mail from MailVault with the tip\'s title and its delivery date', () => {
    draw();
    expect(rowEl().textContent).toContain(t('lifecycle.from'));
    expect(rowEl().textContent).toContain(t('tips.t1.title'));
    expect(rowEl().style.height).toBe('52px');
  });

  it('is bold while unread and plain once read', () => {
    draw();
    expect(rowEl().dataset.unread).toBe('true');
    expect(screen.getByTestId('lifecycle-list-subject').className).toContain('font-semibold');
    cleanup();
    draw({ ...TIP, seen: true });
    expect(rowEl().dataset.unread).toBe('false');
    expect(screen.getByTestId('lifecycle-list-subject').className).not.toContain('font-semibold');
  });

  it('opens in the reader on a click, leaving the email that was open, and is read from then on', () => {
    draw();
    fireEvent.click(rowEl());
    expect(useLifecycleStore.getState().openId).toBe('tip:1');
    expect(useMailStore.getState().selectedEmailId).toBeNull();
    expect(api.lifecycleMarkSeen).toHaveBeenCalledWith('tip:1');
  });

  it('Enter opens it too', () => {
    draw();
    fireEvent.keyDown(rowEl(), { key: 'Enter' });
    expect(useLifecycleStore.getState().openId).toBe('tip:1');
  });

  it('has no Delete button of its own: it offers the user\'s row actions, only Mark as read and Delete', () => {
    rowActions('inline', MAIL_ACTIONS);
    draw();
    expect(screen.queryByTestId('lifecycle-list-delete')).toBeNull();
    const labels = [...inRow().querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual([t('rowMenu.markRead'), t('common.delete')]);
  });

  it('in the menu layout, the menu lists only Mark as read and Delete', () => {
    rowActions('menu', MAIL_ACTIONS);
    draw();
    fireEvent.click(within(inRow()).getByRole('button', { name: t('quickActions.title') }));
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent.trim())).toEqual([t('rowMenu.markRead'), t('common.delete')]);
  });

  it('a favourite the lesson does not have (Archive) leaves the favourite-and-menu layout working', () => {
    rowActions('favorite-menu', MAIL_ACTIONS, 'archive');
    draw();
    expect(inRow().querySelectorAll('button').length).toBeGreaterThan(0);
    expect(inRow().textContent).not.toContain(t('common.archive'));
  });

  it('a layout with neither still offers both, and a read lesson has no Mark as read', () => {
    rowActions('inline', ['archive', 'star']);
    draw({ ...TIP, seen: true });
    const labels = [...inRow().querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));
    expect(labels).toEqual([t('common.delete')]);
  });

  it('Mark as read reads it without opening it', () => {
    rowActions('inline', MAIL_ACTIONS);
    draw();
    fireEvent.click(within(inRow()).getByRole('button', { name: t('rowMenu.markRead') }));
    expect(api.lifecycleMarkSeen).toHaveBeenCalledWith('tip:1');
    expect(useLifecycleStore.getState().rows.find((r) => r.id === 'tip:1').seen).toBe(true);
    expect(useLifecycleStore.getState().openId).toBeNull();
    expect(useMailStore.getState().selectedEmailId).toBe('acct|INBOX|7');
  });

  it('its Delete removes the tip, and only the tip', () => {
    rowActions('inline', MAIL_ACTIONS);
    draw();
    fireEvent.click(within(inRow()).getByRole('button', { name: t('common.delete') }));
    expect(api.lifecycleDismiss).toHaveBeenCalledWith('tip:1');
    expect(useLifecycleStore.getState().rows.map((r) => r.id)).toEqual(['free-nudge']);
    expect(useLifecycleStore.getState().openId).toBeNull();
    // The email that was selected is still selected: nothing reached it.
    expect(useMailStore.getState().selectedEmailId).toBe('acct|INBOX|7');
  });

  it('the Delete key on it, or on its Delete action, deletes the tip and never runs the app\'s delete', () => {
    rowActions('inline', MAIL_ACTIONS);
    const onDelete = vi.fn();
    const keys = (props = {}) => render(<WithShortcuts onDelete={onDelete}><LifecycleListRow row={TIP} height={52} compact {...props} /></WithShortcuts>);
    // The control: the same shortcut layer deletes on a Delete pressed elsewhere.
    keys();
    fireEvent.keyDown(document.body, { key: 'Delete' });
    expect(onDelete).toHaveBeenCalledTimes(1);
    onDelete.mockClear();
    fireEvent.keyDown(rowEl(), { key: 'Delete' });
    expect(onDelete).not.toHaveBeenCalled();
    expect(api.lifecycleDismiss).toHaveBeenCalledWith('tip:1');
    cleanup();
    api.lifecycleDismiss.mockClear();
    useLifecycleStore.setState({ rows: [TIP, NOTE] });
    keys();
    const button = within(inRow()).getByRole('button', { name: t('common.delete') });
    button.focus();
    fireEvent.keyDown(button, { key: 'Backspace' });
    fireEvent.keyDown(button, { key: 'Delete' });
    expect(onDelete).not.toHaveBeenCalled();
    expect(api.lifecycleDismiss).toHaveBeenCalledWith('tip:1');
    expect(useMailStore.getState().selectedEmailId).toBe('acct|INBOX|7');
  });

  it('is no list row: not a .virtual-row, not draggable, marked as a lifecycle row', () => {
    draw();
    expect(rowEl().classList.contains('virtual-row')).toBe(false);
    expect(rowEl().querySelector('.virtual-row')).toBeNull();
    expect(rowEl().getAttribute('draggable')).toBe('false');
    expect(rowEl().hasAttribute('data-lifecycle-row')).toBe(true);
    const drag = new Event('dragstart', { bubbles: true, cancelable: true });
    rowEl().dispatchEvent(drag);
    expect(drag.defaultPrevented).toBe(true);
  });
});

describe('the pinned notes', () => {
  it('pin the billing notes only: a tip lives in the list', () => {
    render(<LifecyclePinnedRows />);
    const pinned = screen.getAllByTestId('lifecycle-pinned-row');
    expect(pinned).toHaveLength(1);
    expect(pinned[0].textContent).toContain(t('lifecycle.freeNudge.subject'));
  });

  it('pin the tips too where the list cannot place them (asked for with `tips`)', () => {
    render(<LifecyclePinnedRows tips />);
    expect(screen.getAllByTestId('lifecycle-pinned-row')).toHaveLength(2);
  });
});
