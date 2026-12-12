// @vitest-environment jsdom
// The reader's custody band offers "Put back on server" over a vault copy the
// server lost. The daemon does the work; the band only asks.
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

vi.mock('../../../stores/safeStorage', () => ({ safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } }));
const mockPutBack = vi.fn();
vi.mock('../../../services/workflows/messageMutations', async importOriginal => ({
  ...(await importOriginal()),
  putBackOnServer: (...a) => mockPutBack(...a),
}));
const { CustodyPutBack } = await import('../CustodyPutBack');
const { useMailStore } = await import('../../../stores/mailStore');

const email = (extra = {}) => ({
  uid: 7, isArchived: true, source: 'local-only', serverDeleted: true, _accountId: 'a1', _mailbox: 'INBOX', ...extra,
});
const before = useMailStore.getState();

beforeEach(() => {
  mockPutBack.mockReset().mockResolvedValue({ restored: [], failed: [] });
  useMailStore.setState({ accounts: [{ id: 'a1', email: 'a1@x' }, { id: 'g1', email: 'g1@x', oauth2Transport: 'graph' }], activeAccountId: 'a1', activeMailbox: 'INBOX', localFolders: {} });
});
afterEach(() => {
  cleanup();
  useMailStore.setState({ accounts: before.accounts, activeAccountId: before.activeAccountId, activeMailbox: before.activeMailbox, localFolders: before.localFolders });
});

describe('CustodyPutBack', () => {
  it('puts the only copy back on the server in its own folder', async () => {
    render(<CustodyPutBack email={email()} />);
    const button = screen.getByTestId('custody-put-back');
    expect(button.textContent).toBe('Put back on server');
    fireEvent.click(button);
    await waitFor(() => expect(mockPutBack).toHaveBeenCalledWith([{ accountId: 'a1', mailbox: 'INBOX', uid: 7 }]));
  });

  it('is not offered where the server still holds the message, or the account is Outlook', () => {
    render(<CustodyPutBack email={email()} />);
    expect(screen.getByTestId('custody-put-back')).toBeTruthy();
    cleanup();
    render(<CustodyPutBack email={email({ source: 'local', serverDeleted: false })} />);
    expect(screen.queryByTestId('custody-put-back')).toBeNull();
    cleanup();
    render(<CustodyPutBack email={email({ _accountId: 'g1' })} />);
    expect(screen.queryByTestId('custody-put-back')).toBeNull();
  });

  it('says why when the daemon refuses', async () => {
    mockPutBack.mockRejectedValueOnce(new Error('This account can only recover emails locally for now.'));
    render(<CustodyPutBack email={email()} />);
    fireEvent.click(screen.getByTestId('custody-put-back'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This account can only recover emails locally for now.'));
  });
});
