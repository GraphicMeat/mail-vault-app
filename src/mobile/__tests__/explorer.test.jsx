// @vitest-environment jsdom
// Desktop's Explorer on the phone (featureParity `explorer`): the folder as a tree from the engine
// (`mobile.explorer.browse`), walked a level at a time, ending in the folder's rows; how it groups
// is desktop's explorerGrouping / explorerDateDepth.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], prefs: {} }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.explorer.browse') {
      if (params.grouping === 'sender') {
        return { path: [], crumbs: [], rows: [], groups: [{ id: 's:ada@example.test', kind: 'sender', label: 'Ada', detail: 'ada@example.test', count: 2, unread: 1, lastMs: 1 }] };
      }
      if (params.path.length === 0) return { path: [], crumbs: [], rows: [], groups: [{ id: 'y:2026', kind: 'year', year: 2026, count: 3, unread: 1, lastMs: 1 }] };
      if (params.path.length === 1) return { path: ['y:2026'], crumbs: [{ id: 'y:2026', kind: 'year', year: 2026 }], rows: [], groups: [{ id: 'm:2026-03', kind: 'month', year: 2026, month: 3, count: 2, unread: 0, lastMs: 1 }] };
      return { path: params.path, crumbs: [{ id: 'y:2026', kind: 'year', year: 2026 }, { id: 'm:2026-03', kind: 'month', year: 2026, month: 3 }], groups: [],
        rows: [{ uid: 9, subject: 'Lunch', fromName: 'Ada', fromAddress: 'ada@example.test', dateMs: 1, snippet: '', seen: false, flagged: false, hasAttachments: false, to: [] }] };
    }
    if (method === 'mobile.prefs.set') { Object.assign(engine.prefs, params); return { ...engine.prefs }; }
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: Explorer, groupLabel } = await import('../Explorer.jsx');
const { useMobileStore } = await import('../store.js');

beforeEach(async () => { engine.calls = []; engine.prefs = {}; await useMobileStore.getState().setPrefs({ explorerGrouping: 'date', explorerDateDepth: 'month' }); });
afterEach(cleanup);

describe('explorer', () => {
  it('walks year, month, then rows; back climbs', async () => {
    const onOpen = vi.fn();
    render(<Explorer accountId="a1" folder="INBOX" list={null} onOpen={onOpen} onSwipe={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: t('explorer.openGroup', { name: '2026' }) }));
    const month = groupLabel({ kind: 'month', year: 2026, month: 3 }, 'en');
    fireEvent.click(await screen.findByRole('button', { name: t('explorer.openGroup', { name: month }) }));
    expect(await screen.findByText('Lunch')).toBeTruthy();
    expect(engine.calls.at(-1)[1]).toMatchObject({ accountId: 'a1', folder: 'INBOX', grouping: 'date', dateDepth: 'month', path: ['y:2026', 'm:2026-03'] });
    fireEvent.click(screen.getByRole('button', { name: t('explorer.back') }));
    expect(await screen.findByRole('button', { name: t('explorer.openGroup', { name: month }) })).toBeTruthy();
  });

  it('browse by sender is saved as desktop saves it', async () => {
    render(<Explorer accountId="a1" folder="INBOX" list={null} onOpen={() => {}} onSwipe={() => {}} />);
    fireEvent.change(await screen.findByRole('combobox', { name: t('explorer.browseBy') }), { target: { value: 'sender' } });
    await waitFor(() => expect(useMobileStore.getState().prefs.explorerGrouping).toBe('sender'));
    expect(await screen.findByText('ada@example.test')).toBeTruthy();
    expect(screen.getByText(t('explorer.unreadCount', { count: 1 }))).toBeTruthy();
  });

  it('names dates in the page language', () => {
    expect(groupLabel({ kind: 'year', year: 2026 }, 'en')).toBe('2026');
    expect(groupLabel({ kind: 'month', year: 2026, month: 3 }, 'en')).toBe('March 2026');
    expect(groupLabel({ kind: 'sender', label: '' }, 'en')).toBe(t('explorer.unknownSender'));
  });
});
