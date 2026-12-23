// @vitest-environment jsdom
// One action bar for every reader, on the desktop and the phone: the person's actions in their
// order, whatever the color style, as many as fit, and every one of them in the "This email" sheet.
import { readFileSync } from 'node:fs';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('framer-motion', () => ({
  motion: { div: React.forwardRef(({ initial, animate, exit, transition, ...props }, ref) => <div {...props} ref={ref} />) },
  AnimatePresence: ({ children }) => children,
}));
const settings = vi.hoisted(() => ({ actionButtonDisplay: 'icon-only' }));
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: Object.assign(selector => selector(settings), { getState: () => settings }),
}));
const mail = vi.hoisted(() => {
  const state = { activeAccountId: 'acct-1', activeMailbox: 'INBOX', accounts: [{ id: 'acct-1' }], mailboxes: [] };
  return { state, set: next => Object.assign(state, next) };
});
vi.mock('../../stores/mailStore', () => ({
  useMailStore: Object.assign(selector => selector(mail.state), { getState: () => mail.state, setState: mail.set }),
}));

import { EmailActionBar } from '../email/EmailActionBar';
import { DEFAULT_QUICK_ACTIONS, QUICK_ACTION_PALETTES } from '../../utils/quickActions';
import { ACTION_COLORS } from '../../utils/quickActionColors';

const EMAIL = { uid: 1, subject: 'Quarterly notes', from: { name: 'Ann Lee', address: 'ann@mock.test' }, date: '2026-12-01T10:00:00Z', to: [{ address: 'a@mock.test' }] };
const HANDLERS = ['onReply', 'onReplyAll', 'onForward', 'onArchive', 'onDelete', 'onMove', 'onToggleRead', 'onToggleFlag', 'onExport',
  'onOpenInWindow', 'onViewSource', 'onToggleEmailTheme', 'onKeep'];
const DEFAULT = DEFAULT_QUICK_ACTIONS.defaults.reader;
// Export .eml shows only on an archived message, which EMAIL is not (exportEmlAction.test.js).
const DEFAULT_IDS = DEFAULT.entries.map(entry => entry.action).filter(action => action !== 'exportEml');
const list = actions => actions.map((action, index) => ({ id: ['spacer', 'divider'].includes(action) ? `${action}:${index}` : action, action }));

// The room the bar has, and what each thing in it takes: jsdom lays nothing out.
let room;
const BUTTON = 40;
beforeEach(() => {
  room = 2000;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect() {
    const is = name => this.classList.contains(name);
    const width = is('email-action-bar') ? room : is('quick-action-button') || is('quick-actions-trigger') ? BUTTON : is('quick-actions-divider') ? 1 : 0;
    return { width, height: 32, top: 0, left: 0, right: width, bottom: 32, x: 0, y: 0, toJSON() {} };
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); document.documentElement.removeAttribute('data-fold'); delete mail.state.error; });

const handlers = () => Object.fromEntries(HANDLERS.map(name => [name, vi.fn()]));
function bar(config = {}, props = {}) {
  const wired = handlers();
  const view = render(<EmailActionBar email={EMAIL} variant="single" configOverride={{ ...DEFAULT, ...config }} {...wired} {...props} />);
  return { ...view, handlers: wired };
}
const inBar = () => [...document.querySelectorAll('.email-action-bar [data-quick-action]')];
const shown = () => inBar().map(button => button.dataset.quickAction);
const more = () => screen.queryByRole('button', { name: 'More' });
const sheet = () => screen.getByRole('dialog', { name: 'This email' });
const inSheet = () => [...sheet().querySelectorAll('[data-quick-action]')];
const color = element => element.style.getPropertyValue('--quick-action-color');

describe('the reader shows the same actions in every color style', () => {
  for (const variant of ['single', 'thread', 'chat']) {
    it.each(QUICK_ACTION_PALETTES)(`${variant}: the default actions, in order, in %s`, palette => {
      bar({ palette }, { variant });
      expect(shown()).toEqual(DEFAULT_IDS);
      expect(more()).toBeNull();
    });
  }

  it.each(QUICK_ACTION_PALETTES)('the actions the person set, in their order, in %s', palette => {
    const mine = ['star', 'delete', 'reply', 'source', 'archive'];
    bar({ palette, entries: list(mine) });
    expect(shown()).toEqual(mine);
    expect(more()).toBeNull();
  });

  it('changes nothing but the color', () => {
    const markup = QUICK_ACTION_PALETTES.map(palette => {
      const { unmount } = bar({ palette });
      const out = inBar().map(button => `${button.dataset.quickAction}:${button.textContent}:${button.getAttribute('aria-label')}`);
      unmount();
      return out;
    });
    expect(markup[1]).toEqual(markup[0]);
    expect(markup[2]).toEqual(markup[0]);
  });

  it('colors every action by the style: none, its own, the picked one', () => {
    const entries = DEFAULT.entries.map(entry => (entry.action === 'reply' ? { ...entry, color: '#123456' } : entry));
    const colors = palette => {
      const { unmount } = bar({ palette, entries });
      const out = Object.fromEntries(inBar().map(button => [button.dataset.quickAction, color(button)]));
      unmount();
      return out;
    };
    const semantic = Object.fromEntries(DEFAULT_IDS.map(action => [action, ACTION_COLORS[action]]));
    expect(Object.values(semantic).every(Boolean)).toBe(true);
    expect(new Set(Object.values(colors('neutral')))).toEqual(new Set(['']));
    expect(colors('semantic')).toEqual(semantic);
    expect(colors('custom')).toEqual({ ...semantic, reply: '#123456' });
  });
});

describe('More opens every action', () => {
  it('is absent while everything fits', () => {
    room = DEFAULT_IDS.length * (BUTTON + 2);
    bar();
    expect(shown()).toEqual(DEFAULT_IDS);
    expect(more()).toBeNull();
  });

  it.each(QUICK_ACTION_PALETTES)('lists them all, those the bar already shows too, in %s', palette => {
    room = 300;
    bar({ palette });
    const direct = shown();
    expect(direct.length).toBeGreaterThan(2);
    expect(direct).toEqual(DEFAULT_IDS.slice(0, direct.length));
    fireEvent.click(more());
    const rest = inSheet().map(row => row.dataset.quickAction);
    expect(rest).toHaveLength(DEFAULT_IDS.length);
    expect([...rest].sort()).toEqual([...DEFAULT_IDS].sort());
  });

  it('gives a wider bar back its actions, and a narrower one fewer', async () => {
    let resized;
    vi.stubGlobal('ResizeObserver', class { constructor(fn) { resized = fn; } observe() {} disconnect() {} });
    try {
      room = 300;
      bar();
      const before = shown().length;
      room = 200;
      React.act(() => resized());
      expect(shown().length).toBeLessThan(before);
      room = 2000;
      React.act(() => resized());
      expect(shown()).toEqual(DEFAULT_IDS);
      expect(more()).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('the More sheet', () => {
  it('is the shared sheet: what message it is for, deletes apart, rows in the action colors', () => {
    room = 300;
    bar({ palette: 'semantic' });
    fireEvent.click(more());
    expect(sheet().className).toBe('desk-sheet');
    expect(within(sheet()).getByText('Ann Lee')).toBeTruthy();
    expect(within(sheet()).getByText('Quarterly notes')).toBeTruthy();
    for (const row of inSheet()) {
      expect(row.classList.contains('desk-row')).toBe(true);
      expect(row.getAttribute('role')).toBe('menuitem');
      expect(color(row)).toBe(ACTION_COLORS[row.dataset.quickAction]);
    }
  });

  it('leaves its rows uncolored in Neutral', () => {
    room = 300;
    bar({ palette: 'neutral' });
    fireEvent.click(more());
    expect(inSheet().map(color).filter(Boolean)).toEqual([]);
  });

  it('is what every layout with a menu opens', () => {
    for (const mode of ['menu', 'favorite-menu']) {
      const { unmount } = bar({ mode });
      fireEvent.click(more());
      const direct = mode === 'menu' ? [] : ['reply'];
      expect(shown()).toEqual(direct);
      expect(inSheet().map(row => row.dataset.quickAction).sort()).toEqual([...DEFAULT_IDS].sort());
      unmount();
    }
  });

  it('runs an action once and closes, and Escape gives focus back to More', async () => {
    room = 300;
    const { handlers: wired } = bar();
    fireEvent.click(more());
    fireEvent.click(within(sheet()).getByRole('menuitem', { name: 'Source' }));
    expect(wired.onViewSource).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(more());
    expect(document.activeElement).toBe(inSheet()[0]);
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(more()));
  });

  it('anchors the folder picker to More while Move is inside the sheet', () => {
    const moveButtonRef = React.createRef();
    bar({ mode: 'menu' }, { moveButtonRef });
    expect(moveButtonRef.current).toBe(more());
    fireEvent.click(more());
    fireEvent.click(within(sheet()).getByRole('menuitem', { name: 'Move' }));
    expect(moveButtonRef.current).toBe(more());
  });

  it('keeps the folder picker on Move while the bar shows it', () => {
    room = 300;
    const moveButtonRef = React.createRef();
    bar({ entries: list(['move', ...DEFAULT_IDS.filter(id => id !== 'move')]) }, { moveButtonRef, moveDropdownOpen: false });
    // Says it opens something: a double click keeps the picker open (utils/doubleClickGuard.js).
    expect(inBar()[0].getAttribute('aria-haspopup')).toBe('dialog');
    expect(more()).toBeTruthy();
    expect(moveButtonRef.current).toBe(inBar()[0]);
  });

  it('shows no focus ring for a tap, only for a key', () => {
    room = 300;
    bar();
    fireEvent.click(more(), { detail: 1 });
    const menu = sheet().querySelector('[role="menu"]');
    expect(menu.hasAttribute('data-pointer')).toBe(true);
    const row = inSheet()[0];
    expect(document.activeElement).toBe(row);
    fireEvent.keyDown(row, { key: 'ArrowDown' });
    expect(menu.hasAttribute('data-pointer')).toBe(false);
  });

  it('says why an action failed', async () => {
    bar({}, { onExport: vi.fn(async () => { throw new Error('Disk full'); }) });
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    await waitFor(() => expect(mail.state.error).toBe('Disk full'));
  });
});

describe('spacers and dividers', () => {
  const strip = () => [...document.querySelector('.email-action-bar .quick-actions').children].map(element =>
    element.dataset.quickAction || element.dataset.quickActionMark || 'more');

  it('draws as many as the person placed, where they placed them', () => {
    const mine = ['reply', 'divider', 'archive', 'delete', 'divider', 'star', 'spacer', 'source', 'spacer', 'theme'];
    bar({ entries: list(mine) });
    expect(strip()).toEqual(mine);
    expect(screen.getAllByRole('separator')).toHaveLength(2);
  });

  it('never offers one as an action, in the bar, the sheet or as the favorite', () => {
    bar({ mode: 'favorite-menu', favoriteId: null, entries: list(['spacer', 'divider', 'reply', 'star']) });
    expect(shown()).toEqual(['reply']);
    fireEvent.click(more());
    expect(inSheet().map(row => row.dataset.quickAction)).toEqual(['reply', 'star']);
  });

  it('drops the divider of a group this message has none of', () => {
    bar({ entries: list(['reply', 'divider', 'archive', 'divider', 'star']) }, { onArchive: null });
    expect(strip()).toEqual(['reply', 'divider', 'star']);
    cleanup();
    bar({ entries: list(['archive', 'divider', 'reply']) }, { onArchive: null });
    expect(strip()).toEqual(['reply']);
  });

  it('groups the sheet by them, in the person\'s order', () => {
    bar({ mode: 'menu', entries: list(['delete', 'reply', 'divider', 'star', 'spacer', 'source', 'theme']) });
    fireEvent.click(more());
    expect([...sheet().querySelectorAll('.desk-group')].map(group => [...group.children].map(row => row.dataset.quickAction)))
      .toEqual([['delete', 'reply'], ['star'], ['source', 'theme']]);
  });

  it('counts their room when it fits the bar', () => {
    const plain = ['reply', 'replyAll', 'forward', 'star', 'source', 'theme'];
    room = plain.length * (BUTTON + 2);
    bar({ entries: list(plain) });
    expect(more()).toBeNull();
    cleanup();
    bar({ entries: list(['reply', 'divider', 'replyAll', 'spacer', 'forward', 'spacer', 'star', 'spacer', 'source', 'divider', 'theme']) });
    expect(more()).not.toBeNull();
  });
});

it('leaves Reply to the foldable\'s own strip, folding or unfolding after the reader opened', async () => {
  bar();
  expect(shown()).toContain('reply');
  await React.act(async () => document.documentElement.setAttribute('data-fold', 'open'));
  await waitFor(() => expect(shown()).toEqual(DEFAULT_IDS.filter(id => id !== 'reply')));
});

it('still lists Reply in the sheet of a foldable, whose strip has it', async () => {
  document.documentElement.setAttribute('data-fold', 'open');
  room = 300;
  bar();
  expect(shown()).not.toContain('reply');
  fireEvent.click(more());
  expect(inSheet().map(row => row.dataset.quickAction).sort()).toEqual([...DEFAULT_IDS].sort());
});

it('rounds the first and last row of a card like the card, so the focus ring follows it', () => {
  const style = document.head.appendChild(document.createElement('style'));
  style.textContent = readFileSync('src/ui/mail/workspace.css', 'utf8');
  try {
    bar({ mode: 'menu', entries: list(['reply', 'star', 'source', 'divider', 'theme']) });
    fireEvent.click(more());
    const corners = inSheet().map(row => {
      const css = getComputedStyle(row);
      return [css.borderTopLeftRadius, css.borderTopRightRadius, css.borderBottomRightRadius, css.borderBottomLeftRadius].map(value => parseFloat(value) || 0);
    });
    expect(corners).toEqual([[16, 16, 0, 0], [0, 0, 0, 0], [0, 0, 16, 16], [16, 16, 16, 16]]);
  } finally { style.remove(); }
});

// Unfolding right after a send left the bar with its More button alone: it was measured in the
// middle of the change, and no observer call came for the size it ended with.
it('measures again once a resized window has settled', () => {
  vi.useFakeTimers();
  try {
    bar();
    const all = shown().length;
    room = 60;
    window.dispatchEvent(new Event('resize'));
    act(() => { vi.advanceTimersByTime(500); });
    expect(shown().length).toBeLessThan(2);
    room = 2000;
    window.dispatchEvent(new Event('resize'));
    act(() => { vi.advanceTimersByTime(500); });
    expect(shown()).toHaveLength(all);
  } finally { vi.useRealTimers(); }
});
