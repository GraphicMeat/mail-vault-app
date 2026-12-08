// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ReaderHeaderTools } from '../ReaderHeaderTools';
import { useMailStore } from '../../../stores/mailStore';

afterEach(cleanup);

describe('ReaderHeaderTools', () => {
  it('shows open in window only when the reader offers it', () => {
    const open = vi.fn();
    const { rerender } = render(<ReaderHeaderTools />);
    expect(screen.queryByTestId('open-in-window')).toBeNull();
    rerender(<ReaderHeaderTools onOpenInWindow={open} />);
    fireEvent.click(screen.getByTestId('open-in-window'));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('close calls onClose, else closes the selection', () => {
    const onClose = vi.fn();
    const closeEmail = vi.fn();
    useMailStore.setState({ closeEmail });
    const { rerender } = render(<ReaderHeaderTools onClose={onClose} />);
    fireEvent.click(screen.getByTestId('close-viewer'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(closeEmail).not.toHaveBeenCalled();
    rerender(<ReaderHeaderTools />);
    fireEvent.click(screen.getByTestId('close-viewer'));
    expect(closeEmail).toHaveBeenCalledTimes(1);
  });

  it('keeps a thread as a whole when the reader shows one', () => {
    useMailStore.setState({ activeAccountId: 'a1', activeMailbox: 'INBOX' });
    const thread = { threadId: 't1', subject: 'Plan', emails: [
      { uid: 7, subject: 'Re: Plan', date: '2026-12-02', from: { name: 'Sam', address: 'sam@x' }, _accountId: 'a1', _mailbox: 'INBOX' },
    ] };
    const { rerender } = render(<ReaderHeaderTools />);
    expect(screen.queryByTestId('keep-toggle')).toBeNull();
    rerender(<ReaderHeaderTools keepThread={thread} />);
    const order = [...screen.getByTestId('keep-toggle').parentElement.children].map(el => el.getAttribute('data-testid'));
    expect(order).toEqual(['keep-toggle', 'close-viewer']);
  });
});
