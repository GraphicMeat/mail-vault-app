// @vitest-environment jsdom
// Desktop's Save view on the phone's search screen (featureParity `saveSearchAsView`): the search
// typed becomes a saved view through the same definition desktop builds (viewDefFromSearch) and the
// engine's `mobile.views.save`; the free plan's cap shows desktop's words.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, cleanup, act, fireEvent, screen } from '@testing-library/react';
import { t } from '../i18n.js';
import { viewDefFromSearch } from '../../utils/viewDefFromSearch.js';
import { MAX_FREE_VIEWS } from '../../utils/viewLimit.js';

const engine = vi.hoisted(() => ({ calls: [], save: null }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.search.local') return { rows: [], cursor: null };
    if (method === 'mobile.search.server') return { rows: [] };
    if (method === 'mobile.views.save') return engine.save(params);
    if (method === 'mobile.views.list') return { views: [] };
    if (method === 'mobile.views.counts') return { counts: {} };
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: Search } = await import('../Search.jsx');
const { useMobileStore } = await import('../store.js');
const { useTagStore } = await import('../tags.js');

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
const type = (value) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } });

beforeEach(() => {
  engine.calls = [];
  engine.save = ({ view }) => ({ view });
  window.localStorage.clear();
  useMobileStore.setState({ activeAccountId: 'a1', activeFolder: 'INBOX', recentSearches: [] });
  useTagStore.setState({ tags: [{ id: 't1', name: 'Receipts' }] });
});
afterEach(cleanup);

describe('viewDefFromSearch', () => {
  it('builds desktop\'s view definition from a typed search', () => {
    expect(viewDefFromSearch('from:ada tag:receipts invoice has:attachment', [{ id: 't1', name: 'Receipts' }])).toEqual({
      query: 'invoice', tags: ['t1'], sender: 'ada', hasAttachments: true, dateFrom: null, dateTo: null,
    });
    expect(viewDefFromSearch('is:unread', []).unread).toBe(true);
  });

  it('keeps the whole last day of a date range', () => {
    const def = viewDefFromSearch('', [], { dateFrom: '2026-09-01', dateTo: '2026-09-03' });
    expect(def.dateFrom).toBe(Date.parse('2026-09-01T00:00:00Z') / 1000);
    expect(def.dateTo).toBe(Date.parse('2026-09-03T23:59:59Z') / 1000);
  });
});

describe('save search as view', () => {
  it('appears only with a query', async () => {
    render(<Search onOpen={() => {}} onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: t('views.saveSearch') })).toBeNull();
    type('tag:Receipts invoice');
    await settle();
    expect(screen.getByRole('button', { name: t('views.saveSearch') })).toBeTruthy();
  });

  it('saves the search under the name given', async () => {
    render(<Search onOpen={() => {}} onClose={() => {}} />);
    type('tag:Receipts invoice');
    await settle();
    fireEvent.click(screen.getByRole('button', { name: t('views.saveSearch') }));
    fireEvent.change(screen.getByRole('textbox', { name: t('views.name') }), { target: { value: '  Receipts  ' } });
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }));
    await settle();
    const saved = engine.calls.filter(([m]) => m === 'mobile.views.save').map(([, p]) => p.view);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ name: 'Receipts', icon: 'tag', position: 0, builtin: null, def: { query: 'invoice', tags: ['t1'] } });
    expect(saved[0].id).toMatch(/\S/);
    expect(document.querySelector('[data-mv-save-view-done]')).toBeTruthy();
  });

  it('the free plan\'s cap shows desktop\'s words', async () => {
    engine.save = () => { throw Object.assign(new Error('premium'), { code: 'PREMIUM_REQUIRED' }); };
    render(<Search onOpen={() => {}} onClose={() => {}} />);
    type('invoice');
    await settle();
    fireEvent.click(screen.getByRole('button', { name: t('views.saveSearch') }));
    fireEvent.change(screen.getByRole('textbox', { name: t('views.name') }), { target: { value: 'Bills' } });
    fireEvent.click(screen.getByRole('button', { name: t('common.save') }));
    await settle();
    expect(document.querySelector('[data-mv-save-view-refused]').textContent).toBe(t('views.limitReached', { max: MAX_FREE_VIEWS }));
  });
});
