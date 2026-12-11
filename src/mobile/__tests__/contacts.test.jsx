// @vitest-environment jsdom
// Desktop's Contacts workspace on the phone (featureParity `contacts`): core's people store through
// the engine (`mobile.people.*`), desktop's scopes, a person's sheet with VIP, and senders saved as
// contacts.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { t } from '../i18n.js';

const engine = vi.hoisted(() => ({ calls: [], people: [] }));
vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(async (method, params = {}) => {
    engine.calls.push([method, params]);
    const card = (p) => ({ id: p.id, displayName: p.displayName, emails: [{ address: p.primaryEmail }], vip: p.vip, notes: p.notes || '' });
    if (method === 'mobile.people.list') {
      const list = engine.people.filter((p) => !params.vipOnly || p.vip);
      return { people: list, total: list.length };
    }
    if (method === 'mobile.people.get') return { person: card(engine.people.find((p) => p.id === params.id)) };
    if (method === 'mobile.people.update') {
      const p = engine.people.find((x) => x.id === params.id);
      Object.assign(p, params.patch);
      return { person: card(p) };
    }
    if (method === 'mobile.people.create') {
      const p = { id: `p${engine.people.length + 1}`, displayName: params.displayName, primaryEmail: params.emails[0], vip: false };
      engine.people.push(p);
      return { id: p.id, person: card(p) };
    }
    if (method === 'mobile.contacts.top') return { latest: [], popular: [{ address: 'cy@example.test', name: 'Cy', count: 4 }] };
    throw Object.assign(new Error(method), { code: 'UNSUPPORTED' });
  }),
  listen: vi.fn(() => () => {}),
}));

const { default: Contacts } = await import('../Contacts.jsx');

beforeEach(() => { engine.calls = []; engine.people = [{ id: 'p1', displayName: 'Ada', primaryEmail: 'ada@example.test', vip: false }]; });
afterEach(cleanup);

describe('contacts', () => {
  it('a person opens; VIP puts them in Favorites; an address writes to it', async () => {
    const onEmail = vi.fn();
    render(<Contacts onEmail={onEmail} onClose={() => {}} />);
    fireEvent.click(await screen.findByText('Ada'));
    const vip = await screen.findByRole('switch', { name: t('contacts.vip') });
    fireEvent.click(vip);
    await waitFor(() => expect(engine.people[0].vip).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: `${t('contacts.action.email')} ada@example.test` }));
    expect(onEmail).toHaveBeenCalledWith('ada@example.test');
    cleanup();
    render(<Contacts onEmail={onEmail} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('tab', { name: t('contacts.scope.favorites') }));
    await waitFor(() => expect(engine.calls.at(-1)).toEqual(['mobile.people.list', { query: undefined, vipOnly: true }]));
    expect(await screen.findByText('Ada')).toBeTruthy();
  });

  it('a sender is saved as a contact', async () => {
    render(<Contacts onEmail={() => {}} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('tab', { name: t('contacts.scope.senders') }));
    fireEvent.click(await screen.findByRole('button', { name: `${t('contacts.action.save')} cy@example.test` }));
    await waitFor(() => expect(engine.calls).toContainEqual(['mobile.people.create', { displayName: 'Cy', emails: ['cy@example.test'] }]));
  });

  it('new contact from the form', async () => {
    render(<Contacts onEmail={() => {}} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: t('contacts.new') }));
    fireEvent.change(screen.getByRole('textbox', { name: t('contacts.field.name') }), { target: { value: 'Dee' } });
    fireEvent.click(screen.getByRole('button', { name: t('contacts.action.save') }));
    expect(await screen.findByText('Dee')).toBeTruthy();
  });
});
