// @vitest-environment jsdom
// A view's Presentation on the phone, as desktop's: grouped by sender or by month under section
// headings (sections ordered by their newest message, rows joining theirs as pages load), and the
// month timeline, a strip of the months the view's loaded mail spans that jumps to each.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], pages: [] }));

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.views.evaluate') return engine.pages[params.cursor ? params.cursor[0] : 0];
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: ViewResults } = await import('../ViewResults.jsx');
const { viewSections, viewMonths } = await import('../viewSections.js');
const { useMobileStore } = await import('../store.js');
const { PREF_DEFAULTS } = await import('../prefs.js');

const flush = () => act(async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0)); });
const row = (uid, from, y, m, d) => ({ accountId: 'a1', folder: 'INBOX', uid, subject: `s${uid}`, fromName: from, fromAddress: `${from.toLowerCase()}@x.test`, dateMs: Date.UTC(y, m, d, 12), snippet: '', seen: true });
const view = (def) => ({ id: 'v1', name: 'Bills', icon: 'star', builtin: null, position: 0, def });

beforeEach(() => {
  engine.calls = [];
  engine.pages = [];
  useMobileStore.setState({ prefs: PREF_DEFAULTS, accounts: [{ id: 'a1', email: 'u@x.test' }] });
});
afterEach(cleanup);

describe('viewSections', () => {
  const rows = [row(1, 'Ann', 2026, 11, 3), row(2, 'Bob', 2026, 11, 1), row(3, 'Ann', 2026, 10, 20), row(4, 'Cy', 2026, 9, 2)];
  it('no grouping is one section', () => {
    expect(viewSections(rows, null)).toEqual([{ key: 'all', label: null, rows }]);
  });
  it('by sender: one section per address, newest first, every row of it inside', () => {
    const s = viewSections(rows, 'sender');
    expect(s.map((x) => x.label)).toEqual(['Ann', 'Bob', 'Cy']);
    expect(s[0].rows.map((r) => r.uid)).toEqual([1, 3]);
  });
  it('by date: one section per month', () => {
    const s = viewSections(rows, 'date', 'en');
    expect(s.map((x) => x.key)).toEqual(['2026-12', '2026-11', '2026-10']);
    expect(s[0].label).toBe('December 2026');
    expect(s[1].rows.map((r) => r.uid)).toEqual([3]);
  });
  it('a field grouping the phone rows do not carry falls back to one section', () => {
    expect(viewSections(rows, 'field:f1')).toHaveLength(1);
  });
  it('the timeline lists the months, newest first', () => {
    expect(viewMonths(rows, 'en').map((m) => m.label)).toEqual(['Dec 2026', 'Nov 2026', 'Oct 2026']);
  });
});

describe('a view with a presentation', () => {
  it('draws sender headings, and rows from the next page join their sender', async () => {
    engine.pages = [
      { available: true, rows: [row(1, 'Ann', 2026, 11, 3), row(2, 'Bob', 2026, 11, 1)], total: 3, cursor: [2] },
      undefined,
      { available: true, rows: [row(3, 'Ann', 2026, 10, 20)], total: 3, cursor: null },
    ];
    render(<ViewResults view={view({ group: 'sender' })} onOpen={() => {}} onClose={() => {}} />);
    await flush();
    const heads = [...document.querySelectorAll('[data-mv-view-section]')].map((h) => h.textContent);
    expect(heads).toEqual(['Ann', 'Bob']);
    const subjects = [...document.querySelectorAll('.mv-row__subject')].map((s) => s.textContent);
    expect(subjects).toEqual(['s1', 's3', 's2']);
  });

  it('the timeline jumps to a month', async () => {
    engine.pages = [{ available: true, rows: [row(1, 'Ann', 2026, 11, 3), row(2, 'Bob', 2026, 10, 1)], total: 2, cursor: null }];
    const jumped = vi.fn();
    window.HTMLElement.prototype.scrollIntoView = jumped;
    render(<ViewResults view={view({ showTimeline: true })} onOpen={() => {}} onClose={() => {}} />);
    await flush();
    const strip = screen.getByRole('navigation', { name: t('views.showTimeline') });
    const months = [...strip.querySelectorAll('button')];
    expect(months).toHaveLength(2);
    fireEvent.click(months[1]);
    expect(jumped).toHaveBeenCalled();
    expect(jumped.mock.contexts[0].getAttribute('data-mv-month')).toBe('2026-11');
  });

  it('no presentation: no headings, no timeline', async () => {
    engine.pages = [{ available: true, rows: [row(1, 'Ann', 2026, 11, 3)], total: 1, cursor: null }];
    render(<ViewResults view={view({})} onOpen={() => {}} onClose={() => {}} />);
    await flush();
    expect(document.querySelector('[data-mv-view-section]')).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
  });
});
