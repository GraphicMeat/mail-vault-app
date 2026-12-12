// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

vi.mock('../../../stores/safeStorage', () => ({ safeStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } }));
const { KeepButton } = await import('../KeepButton');
const { useKeepStore } = await import('../../../stores/keepStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { DEFAULT_DOCK } = await import('../../../shared/keep');

const email = (extra = {}) => ({
  uid: 7, subject: 'Quarterly plan v3', from: { name: 'Sam Rivera', address: 'sam@x' },
  _accountId: 'a1', _mailbox: 'INBOX', ...extra,
});
const before = useMailStore.getState();

beforeEach(() => {
  useKeepStore.setState({ items: [], dock: DEFAULT_DOCK });
  useMailStore.setState({ activeAccountId: 'a1', activeMailbox: 'INBOX' });
});
afterEach(() => { cleanup(); useMailStore.setState({ activeAccountId: before.activeAccountId, activeMailbox: before.activeMailbox }); });

describe('KeepButton', () => {
  it('keeps the open email and shows it pressed', () => {
    render(<KeepButton email={email()} />);
    const button = screen.getByTestId('keep-toggle');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(useKeepStore.getState().items[0]).toMatchObject({
      accountId: 'a1', mailbox: 'INBOX', uid: 7, subject: 'Quarterly plan v3',
      sender: { name: 'Sam Rivera', address: 'sam@x' },
    });
  });

  it('is labelled Bookmark message, and Remove bookmark once kept', () => {
    render(<KeepButton email={email()} />);
    const button = screen.getByTestId('keep-toggle');
    expect(button.getAttribute('aria-label')).toBe('Bookmark message');
    fireEvent.click(button);
    expect(button.getAttribute('aria-label')).toBe('Remove bookmark');
  });

  it('pressed again removes the bookmark', () => {
    render(<KeepButton email={email()} />);
    fireEvent.click(screen.getByTestId('keep-toggle'));
    fireEvent.click(screen.getByTestId('keep-toggle'));
    expect(useKeepStore.getState().items).toEqual([]);
    expect(screen.getByTestId('keep-toggle').getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps a unified-inbox email in its own folder', () => {
    useMailStore.setState({ activeAccountId: 'a1', activeMailbox: 'UNIFIED' });
    render(<KeepButton email={email({ _accountId: 'a2', _mailbox: 'Work' })} />);
    fireEvent.click(screen.getByTestId('keep-toggle'));
    expect(useKeepStore.getState().items.map(i => `${i.accountId}|${i.mailbox}|${i.uid}`)).toEqual(['a2|Work|7']);
  });

  it('is disabled when the email has no folder', () => {
    useMailStore.setState({ activeAccountId: 'a1', activeMailbox: 'UNIFIED' });
    render(<KeepButton email={email({ _mailbox: undefined })} />);
    expect(screen.getByTestId('keep-toggle').disabled).toBe(true);
  });

  describe('in a thread', () => {
    // A thread an INBOX list shows: two received messages and your own reply merged in from Sent.
    const thread = () => ({
      threadId: 't1', subject: 'Quarterly plan',
      emails: [
        email({ uid: 5, subject: 'Quarterly plan', date: '2026-12-01T10:00:00Z' }),
        email({ uid: 7, subject: 'Re: Quarterly plan', date: '2026-12-02T10:00:00Z' }),
        email({ uid: 90, subject: 'Re: Quarterly plan', date: '2026-12-03T10:00:00Z', _mailbox: 'Sent', _fromSentFolder: true,
          from: { name: 'Me', address: 'me@x' } }),
      ],
    });

    it('is labelled Bookmark thread in the thread header', () => {
      render(<KeepButton thread={thread()} />);
      expect(screen.getByTestId('keep-toggle').getAttribute('aria-label')).toBe('Bookmark thread');
    });

    it("keeps the whole thread: its newest message in the folder, under the thread's subject, never the Sent copy", () => {
      render(<KeepButton thread={thread()} />);
      fireEvent.click(screen.getByTestId('keep-toggle'));
      const { items } = useKeepStore.getState();
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        accountId: 'a1', mailbox: 'INBOX', uid: 7, subject: 'Quarterly plan',
        sender: { name: 'Sam Rivera', address: 'sam@x' },
      });
    });

    it('shows kept when any message of the thread is kept, and pressed then removes every one', () => {
      useKeepStore.setState({ items: [
        { accountId: 'a1', mailbox: 'INBOX', uid: 5, keptAt: 1, subject: 'Quarterly plan', sender: { name: 'Sam Rivera', address: 'sam@x' } },
        { accountId: 'a1', mailbox: 'INBOX', uid: 99, keptAt: 2, subject: 'Other', sender: { name: 'Lena', address: 'lena@x' } },
      ] });
      render(<KeepButton thread={thread()} />);
      const button = screen.getByTestId('keep-toggle');
      expect(button.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(button);
      expect(useKeepStore.getState().items.map(i => i.uid)).toEqual([99]);
      expect(button.getAttribute('aria-pressed')).toBe('false');
    });
  });
});
