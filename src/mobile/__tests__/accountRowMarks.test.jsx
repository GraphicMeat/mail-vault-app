// @vitest-environment jsdom
// Desktop's account marks on the phone: an All Inboxes row tinted in its account's colour and/or
// a thin bar in it down the left edge. The phone has no pointer, so desktop's sidebar light is not
// offered and draws nothing.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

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
const { RowFace } = await import('../MessageRow.jsx');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');

const row = { uid: 1, dateMs: 1, subject: 'Budget', fromName: 'Padme', fromAddress: 'p@example.test', snippet: '', seen: true, flagged: false, to: [] };
const account = { id: 'a1', email: 'home@example.test', color: '#123456' };

beforeEach(() => {
  engine.calls = [];
  engine.prefs = {};
  useMobileStore.setState({ prefs: { ...PREF_DEFAULTS } });
});
afterEach(cleanup);

describe('the row marks', () => {
  it.each([
    [{ tint: false, bar: false, sidebar: false }],
    [{ tint: true, bar: false, sidebar: false }],
    [{ tint: false, bar: true, sidebar: false }],
    [{ tint: true, bar: true, sidebar: true }],
    [{ tint: false, bar: false, sidebar: true }],
  ])('%o', (marks) => {
    const { container } = render(<RowFace row={row} account={account} prefs={{ ...PREF_DEFAULTS, accountRowMarks: marks }} as="div" />);
    const tint = container.querySelector('.mv-row__tint');
    const bar = container.querySelector('.mv-row__bar');
    expect(!!tint).toBe(marks.tint);
    expect(!!bar).toBe(marks.bar);
    if (tint) expect(tint.style.getPropertyValue('--row-account')).toBe('#123456');
    if (bar) expect(bar.style.backgroundColor).toBe('rgb(18, 52, 86)');
  });

  it('is absent outside All Inboxes (no account on the row)', () => {
    const { container } = render(<RowFace row={row} prefs={{ ...PREF_DEFAULTS, accountRowMarks: { tint: true, bar: true } }} as="div" />);
    expect(container.querySelector('.mv-row__tint, .mv-row__bar')).toBeNull();
  });
});

describe('Settings > Appearance > Message list', () => {
  it('switches the tint and the bar, and offers no sidebar light (no pointer)', async () => {
    engine.prefs = { accountRowMarks: { tint: true } };
    useMobileStore.setState({ prefs: { ...PREF_DEFAULTS, accountRowMarks: { tint: true } } });
    render(<Appearance section="message-list" />);
    await act(async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); });
    expect(screen.queryByRole('switch', { name: 'Highlight the account in the sidebar' })).toBeNull();
    expect(screen.getByRole('switch', { name: 'Tint rows in the account color' }).getAttribute('aria-checked')).toBe('true');
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Color bar on the left edge' })); });
    expect(engine.calls.filter(([m]) => m === 'mobile.prefs.set').map(([, p]) => p))
      .toContainEqual({ accountRowMarks: { tint: true, bar: true, sidebar: false } });
  });
});
