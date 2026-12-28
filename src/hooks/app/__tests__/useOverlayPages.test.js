// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, cleanup, act } from '@testing-library/react';

import '../../../services/workflows/bindStoreActions';

const order = [];
vi.mock('../../../services/workflows/openNotified', () => ({
  openNotified: vi.fn(async target => { order.push(['open', target, useNotesStore.getState().isOpen]); }),
}));

vi.mock('../../../services/workflows/goToMessage', () => ({
  goToMessage: vi.fn(async email => { order.push(['goTo', email, useNotesStore.getState().isOpen]); return true; }),
}));

const findMessageId = vi.fn();
vi.mock('../../../services/api', async original => ({ ...await original(), findMessageId: (...a) => findMessageId(...a) }));

const { useOverlayPages } = await import('../useOverlayPages');
const { goToMessage } = await import('../../../services/workflows/goToMessage');
const { useKeepStore } = await import('../../../stores/keepStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useNotesStore } = await import('../../../stores/notesStore');
const { openNotified } = await import('../../../services/workflows/openNotified');

beforeEach(() => { order.length = 0; });
afterEach(() => { cleanup(); useNotesStore.setState({ isOpen: false }); });

describe('openMailTarget', () => {
  it('closes the open page before opening the email', async () => {
    useNotesStore.setState({ isOpen: true });
    const { result } = renderHook(() => useOverlayPages());
    const target = { accountId: 'a1', mailbox: 'INBOX', uid: 4 };
    await act(async () => { await result.current.openMailTarget(target); });
    expect(openNotified).toHaveBeenCalledWith(target);
    expect(order).toEqual([['open', target, false]]);
  });
});

describe('openKeptMail', () => {
  it('closes the open page, then goes to the kept message in its own folder, its thread open on it', async () => {
    useNotesStore.setState({ isOpen: true });
    const { result } = renderHook(() => useOverlayPages());
    await act(async () => { await result.current.openKeptMail({ accountId: 'a1', mailbox: 'INBOX', uid: 4 }); });
    expect(goToMessage).toHaveBeenCalledWith({ uid: 4, _accountId: 'a1', _mailbox: 'INBOX' });
    expect(order).toEqual([['goTo', { uid: 4, _accountId: 'a1', _mailbox: 'INBOX' }, false]]);
  });

  const away = { accountId: 'a1', mailbox: 'INBOX', uid: 4_000_000_000, keptAt: 1, messageId: '<m@x>', subject: '', sender: { name: 'S', address: '' }, elsewhere: true };
  it('finds an email kept on another device by its Message-ID, its own folder first, and remembers where', async () => {
    findMessageId.mockResolvedValueOnce({ found: [{ mailbox: 'All', uid: 3 }, { mailbox: 'INBOX', uid: 9 }] });
    useMailStore.setState({ accounts: [{ id: 'a1' }] });
    useKeepStore.setState({ items: [away] });
    const { result } = renderHook(() => useOverlayPages());
    await act(async () => { await result.current.openKeptMail(away); });
    expect(findMessageId).toHaveBeenCalledWith({ id: 'a1' }, '<m@x>', { stopOnFirst: false });
    expect(goToMessage).toHaveBeenLastCalledWith({ uid: 9, _accountId: 'a1', _mailbox: 'INBOX' });
    expect(useKeepStore.getState().items).toEqual([expect.objectContaining({ uid: 9, mailbox: 'INBOX' })]);
  });

  it('never opens another email in place of one that is not here', async () => {
    goToMessage.mockClear();
    findMessageId.mockResolvedValueOnce({ found: [] });
    const { result } = renderHook(() => useOverlayPages());
    await act(async () => { expect(await result.current.openKeptMail(away)).toBe(false); });
    expect(goToMessage).not.toHaveBeenCalled();
    expect(useMailStore.getState().error).toMatch(/not found/);
  });
});

