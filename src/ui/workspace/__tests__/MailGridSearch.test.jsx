// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { usePrivacyStore } from '../../../stores/privacyStore';
import { MailGrid } from '../MailGrid';

const email = {
  uid: 42, flags: ['\\Flagged'], hasAttachments: true, date: '2026-03-20T14:00:00Z',
  from: { name: 'Print Studio', address: 'print@example.org' },
  subject: 'March Invoice (invoice) for print', previewText: 'A preview of the message.',
};

function List({ query, openEmail }) {
  return <MailGrid label="Inbox" rows={[{ type: 'email', email }]} rowKey={() => 'mail'}
    selKey={message => message.uid} selected={new Set()} monthHeaders={new Set()}
    searchQuery={query} openEmail={openEmail} rowHeight={query == null ? 84 : 68} />;
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', callback => setTimeout(callback, 1));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
});

afterEach(() => {
  cleanup();
  usePrivacyStore.setState({ captureMask: false });
  vi.unstubAllGlobals();
});

it('highlights literal search terms in the sender and subject without losing message controls', () => {
  const openEmail = vi.fn();
  const { container } = render(<List query="print invoice -March tag:Studio" openEmail={openEmail} />);
  expect(screen.getByTestId('search-initials').textContent).toBe('PS');
  expect([...container.querySelectorAll('mark')].map(mark => mark.textContent)).toEqual([
    'Print', 'Invoice', 'invoice', 'print',
  ]);
  expect(screen.getByTestId('row-subject').textContent).toBe(email.subject);
  expect(screen.getByTestId('msg-state-icon')).toBeTruthy();
  expect(screen.getByLabelText('Unread')).toBeTruthy();
  expect(screen.getByLabelText('Has attachments')).toBeTruthy();
  expect(screen.getByLabelText('Starred')).toBeTruthy();
  expect(screen.queryByTestId('row-snippet')).toBeNull();
  fireEvent.click(screen.getByTestId('row-subject'));
  expect(openEmail).toHaveBeenCalledWith(email.uid, email);
});

it('channels filter-only results through the same cell and keeps normal and saved lists unchanged', () => {
  const { rerender } = render(<List query="" />);
  expect(screen.getByTestId('search-initials')).toBeTruthy();
  rerender(<List query={null} />);
  expect(screen.queryByTestId('search-initials')).toBeNull();
  expect(screen.getByTestId('row-snippet').textContent).toBe(email.previewText);
});

it('never renders raw sender initials or query markup after masking is enabled', () => {
  const { container } = render(<List query="print" />);
  expect(screen.getByTestId('search-initials').textContent).toBe('PS');
  act(() => usePrivacyStore.setState({ captureMask: true }));
  expect(screen.getByTestId('row-sender').textContent).not.toContain('Print Studio');
  expect(container.textContent).not.toContain('PS');
  expect(container.querySelector('mark')).toBeNull();
});

it('keeps inbox touch targets, unread state, and actions while matching a specific field', () => {
  const { container } = render(<List query="subject:print" />);
  expect(screen.getByTestId('row-sender').querySelector('mark')).toBeNull();
  expect(screen.getByTestId('row-subject').querySelector('mark').textContent).toBe('print');
  expect(container.querySelector('.ios-dot[data-unread]')).toBeTruthy();
  expect(screen.getByTestId('msg-state-icon').closest('.ios-line')).toBeTruthy();
});

it('treats punctuation in the query as literal text', () => {
  const { container } = render(<List query="(invoice)" />);
  expect(container.querySelector('mark').textContent).toBe('(invoice)');
});
