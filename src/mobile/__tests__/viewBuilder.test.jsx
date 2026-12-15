// @vitest-environment jsdom
// Desktop's view builder and keyword hovercards on the phone (featureParity `viewBuilder`): the
// viewer's More opens a sheet of the message's ranked words (`mobile.views.keywords`) and its
// sender; picks are added to a saved view or made into a new one; a long press on a word shows who
// sends it and about what (`mobile.views.keywordDetail`).
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Wand2 } from 'lucide-react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], views: [], saved: [] }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.message.body') return { html: '<p>Hi</p>', text: null, attachments: [], remoteImages: 0, trackers: 0, gone: false };
    if (method === 'mobile.views.keywords') {
      return { available: true, keywords: [
        { term: 'INV-2042', kind: 'identifier', tf: 1, df: 1 },
        { term: 'kubernetes', kind: 'word', tf: 2, df: 3 },
        { term: 'cluster', kind: 'word', tf: 1, df: 4 },
      ] };
    }
    if (method === 'mobile.views.keywordDetail') {
      return { available: true, total: 3, senders: [{ name: 'Ada', address: 'ada@example.test', count: 2 }], subjects: [{ subject: 'Cluster update', sender: 'Ada', count: 2 }] };
    }
    if (method === 'mobile.views.list') return { views: engine.views };
    if (method === 'mobile.views.save') { engine.saved.push(params.view); return { view: params.view }; }
    if (method === 'mobile.views.counts') return { counts: {}, unread: {} };
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
  openFile: vi.fn(async () => {}),
  shareFile: vi.fn(async () => {}),
}));

const { default: Viewer } = await import('../Viewer.jsx');
const { default: ViewBuilder, KeywordCard } = await import('../ViewBuilder.jsx');
const { resetViewsForTests } = await import('../views.js');

const row = { uid: 7, subject: 'Cluster', fromName: 'Ada', fromAddress: 'ada@example.test', to: [], dateMs: 1, snippet: '', seen: true, flagged: false, hasAttachments: false };
const view = { id: 'v1', name: 'Work', icon: 'tag', position: 0, builtin: null, def: { query: 'invoice', accounts: [], mailboxes: [] } };

beforeEach(() => { engine.calls = []; engine.views = []; engine.saved = []; resetViewsForTests(); });
afterEach(cleanup);

const chip = (name) => screen.getByRole('checkbox', { name });

describe('view builder', () => {
  it('opens from the viewer More', async () => {
    render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: t('mobile.viewer.more') }));
    fireEvent.click(await screen.findByText(t('viewBuilder.open')));
    expect(await screen.findByText(t('viewBuilder.title'), { selector: 'h2' })).toBeTruthy();
    await waitFor(() => expect(engine.calls).toContainEqual(['mobile.views.keywords', { accountId: 'a1', folder: 'INBOX', uid: 7 }]));
  });

  it('opens from its own button beside the sender, as on desktop', async () => {
    render(<Viewer accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    const open = document.querySelector('.mv-viewer__header [data-mv-view-builder-open]');
    expect(open).toBeTruthy();
    expect(open.getAttribute('aria-label')).toBe(t('viewBuilder.open'));
    // Desktop's wand (EmailSenderInfo.jsx), not the views' filter glyph.
    const { container } = render(<Wand2 />);
    const wand = [...container.querySelector('svg').classList].find((c) => c.startsWith('lucide-') && c !== 'lucide');
    expect(open.querySelector('svg').classList.contains(wand)).toBe(true);
    fireEvent.click(open);
    expect(await screen.findByText(t('viewBuilder.title'), { selector: 'h2' })).toBeTruthy();
  });

  it('the From and To labels sit on their line\'s text baseline', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/mobile/mobile.css'), 'utf8');
    expect(css).toMatch(/\.mv-viewer__line \{[^}]*align-items: baseline/);
  });

  it('makes a new view of the picked words and sender', async () => {
    render(<ViewBuilder accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'kubernetes' }));
    fireEvent.click(chip('ada@example.test'));
    fireEvent.click(screen.getByRole('button', { name: t('viewBuilder.newView') }));
    await screen.findByText(t('viewBuilder.created'));
    expect(engine.saved[0]).toMatchObject({ name: 'kubernetes', def: { query: 'kubernetes', accounts: ['a1'], mailboxes: [], senders: ['ada@example.test'] } });
    expect(chip('kubernetes').getAttribute('aria-checked')).toBe('false');
  });

  it('adds words to a saved view, asking first when the view searches for nothing', async () => {
    engine.views = [view, { ...view, id: 'v2', name: 'All', def: { query: '', accounts: [], mailboxes: [] } }];
    render(<ViewBuilder accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'INV-2042' }));
    await screen.findByRole('option', { name: 'Work' });
    fireEvent.click(screen.getByRole('button', { name: t('viewBuilder.addTo') }));
    await screen.findByText(t('viewBuilder.added'));
    expect(engine.saved[0]).toMatchObject({ id: 'v1', def: { query: expect.stringContaining('INV-2042') } });
    expect(engine.saved[0].def.query).toContain('invoice');

    fireEvent.change(screen.getByRole('combobox', { name: t('viewBuilder.addTo') }), { target: { value: 'v2' } });
    fireEvent.click(chip('cluster'));
    fireEvent.click(screen.getByRole('button', { name: t('viewBuilder.addTo') }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(engine.saved).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: t('viewBuilder.confirm') }));
    await waitFor(() => expect(engine.saved[1]).toMatchObject({ id: 'v2', def: { query: 'cluster' } }));
  });

  it('blocks the sender in the chosen view', async () => {
    engine.views = [{ ...view, def: { ...view.def, senders: ['ada@example.test'] } }];
    render(<ViewBuilder accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: t('viewBuilder.blockSender', { view: 'Work' }) }));
    await screen.findByText(t('viewBuilder.blocked'));
    expect(engine.saved[0].def).toMatchObject({ senders: [], excludeSenders: ['ada@example.test'] });
  });

  it('the keyword card names who sends a word and about what', async () => {
    render(<KeywordCard term="cluster" accountId="a1" onClose={() => {}} />);
    expect(await screen.findByText('Cluster update')).toBeTruthy();
    expect(screen.getByText('Ada')).toBeTruthy();
    expect(engine.calls).toContainEqual(['mobile.views.keywordDetail', { term: 'cluster', accountId: 'a1' }]);
  });

  it('a long press (context menu) on a word opens its card', async () => {
    render(<ViewBuilder accountId="a1" folder="INBOX" row={row} onClose={() => {}} />);
    fireEvent.contextMenu(await screen.findByRole('checkbox', { name: 'cluster' }));
    expect(await screen.findByText(t('viewBuilder.topSubjects'))).toBeTruthy();
  });
});
