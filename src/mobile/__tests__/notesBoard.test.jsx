// @vitest-environment jsdom
// Desktop's Notes to Self board on the phone (featureParity `notes`): the engine's cards
// (`mobile.notes.list`) under column chips; a card opens its message, stars every copy, and Done
// hides it (`mobile.notes.setDone`).
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';

const copies = [{ accountId: 'a1', folder: 'INBOX', uid: 1 }, { accountId: 'a1', folder: 'Sent', uid: 7 }];
const engine = vi.hoisted(() => ({ calls: [], cards: [] }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    if (method === 'mobile.notes.list') return { cards: engine.cards };
    if (method === 'mobile.notes.setDone') { engine.cards = engine.cards.slice(1); return { ok: true }; }
    if (method === 'mobile.actions.apply') return { queued: 1 };
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: NotesBoard, columnsOf } = await import('../NotesBoard.jsx');

const card = (over) => ({ key: 'id:n1', copies, subject: 'Buy milk', snippet: '', dateMs: 1, accountId: 'a1', column: 'Todo', links: [], starred: false, done: false, row: { uid: 1, accountId: 'a1', folder: 'INBOX', subject: 'Buy milk #todo' }, ...over });

beforeEach(() => {
  engine.calls = [];
  engine.cards = [card(), card({ key: 'id:n2', subject: 'Read this', column: 'Links', links: ['https://example.test/a'] })];
});
afterEach(cleanup);

describe('notes board', () => {
  it('columns: tags first, then desktop order', () => {
    expect(columnsOf([{ column: 'Links' }, { column: 'Todo' }, { column: 'Notes' }])).toEqual(['Todo', 'Notes', 'Links']);
  });

  it('shows a column at a time; a card opens its message', async () => {
    const onOpen = vi.fn();
    render(<NotesBoard onOpen={onOpen} onClose={() => {}} />);
    fireEvent.click(await screen.findByText('Buy milk'));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ uid: 1, folder: 'INBOX' }));
    expect(screen.queryByText('Read this')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Links/ }));
    expect(screen.getByText('Read this')).toBeTruthy();
    expect(screen.getByRole('link', { name: t('notes.openLink') }).getAttribute('href')).toBe('https://example.test/a');
  });

  it('stars every copy; Done hides the card', async () => {
    render(<NotesBoard onOpen={() => {}} onClose={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: t('notes.star') }));
    await waitFor(() => expect(engine.calls.filter(([m]) => m === 'mobile.actions.apply')).toHaveLength(2));
    expect(engine.calls.find(([m]) => m === 'mobile.actions.apply')[1]).toMatchObject({ kind: 'flag', uids: [1] });
    fireEvent.click(screen.getByRole('button', { name: t('notes.markDone') }));
    await waitFor(() => expect(screen.queryByText('Buy milk')).toBeNull());
    expect(engine.calls).toContainEqual(['mobile.notes.setDone', { items: copies, done: true }]);
  });

  it('the filter narrows the column', async () => {
    render(<NotesBoard onOpen={() => {}} onClose={() => {}} />);
    await screen.findByText('Buy milk');
    fireEvent.change(screen.getByRole('searchbox', { name: t('notes.filter') }), { target: { value: 'bread' } });
    expect(screen.getByText(t('notes.noMatches'))).toBeTruthy();
  });
});
