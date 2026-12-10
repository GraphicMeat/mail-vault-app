// @vitest-environment jsdom
// Desktop's contacts picker (ContactsPicker.jsx) as a compose sheet: the engine's lists
// (`mobile.contacts.top`) by Latest or Most popular, one account or all, the field's own
// recipients left out; a tap adds that contact to the field and the sheet stays for more.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import ContactsSheet from '../ContactsSheet.jsx';
import { useMobileStore } from '../store.js';
import { daemonCall } from '../transport.js';
import { t } from '../i18n.js';

vi.mock('../transport.js', () => ({
  daemonCall: vi.fn(),
  listen: vi.fn(() => () => {}),
}));

const ADA = { address: 'ada@example.test', name: 'Ada, L', count: 3, lastSeen: 5, accountIds: ['a1'] };
const BOB = { address: 'bob@example.test', name: '', count: 9, lastSeen: 2, accountIds: ['a2'] };
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

beforeEach(() => {
  useMobileStore.setState({ accounts: [{ id: 'a1', email: 'me@a.test' }, { id: 'a2', email: 'me@b.test' }] });
  daemonCall.mockImplementation(async (method, params) => {
    if (method !== 'mobile.contacts.top') throw new Error(method);
    const keep = (c) => !params.accountId || c.accountIds.includes(params.accountId);
    return { latest: [ADA, BOB].filter(keep), popular: [BOB, ADA].filter(keep) };
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const names = () => [...document.querySelectorAll('[data-mv-contact]')].map((b) => b.getAttribute('data-mv-contact'));

describe('Contacts picker sheet', () => {
  it('lists Latest for the From account, switches to Most popular and to All', async () => {
    render(<ContactsSheet field={t('common.to')} accountId="a1" exclude={[]} onPick={vi.fn()} onClose={vi.fn()} />);
    await flush();
    expect(daemonCall).toHaveBeenCalledWith('mobile.contacts.top', { accountId: 'a1', limit: 50 });
    expect(names()).toEqual(['ada@example.test']);
    fireEvent.click(screen.getByRole('button', { name: t('contacts.all') }));
    await flush();
    expect(names()).toEqual(['ada@example.test', 'bob@example.test']);
    fireEvent.click(screen.getByRole('tab', { name: t('contacts.mostPopular') }));
    expect(names()).toEqual(['bob@example.test', 'ada@example.test']);
  });

  it('a tap hands the field a quoted entry and leaves out what the field has', async () => {
    const onPick = vi.fn();
    render(<ContactsSheet field={t('common.to')} accountId={null} exclude={['bob@example.test']} onPick={onPick} onClose={vi.fn()} />);
    await flush();
    expect(names()).toEqual(['ada@example.test']);
    fireEvent.click(document.querySelector('[data-mv-contact="ada@example.test"]'));
    expect(onPick).toHaveBeenCalledWith('"Ada, L" <ada@example.test>');
  });

  it('says so when there is nobody yet', async () => {
    daemonCall.mockResolvedValue({ latest: [], popular: [] });
    render(<ContactsSheet field={t('common.to')} accountId="a1" exclude={[]} onPick={vi.fn()} onClose={vi.fn()} />);
    await flush();
    expect(screen.getByText(t('contacts.noContactsYet'))).toBeTruthy();
  });
});
