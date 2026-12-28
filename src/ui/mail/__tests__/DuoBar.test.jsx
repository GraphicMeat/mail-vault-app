// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useMailStore } from '../../../stores/mailStore';
import { DuoBar } from '../DuoBar';
import { ReaderReview, ThreadHeader, ThreadPick } from '../Reader';

const inbox = {
  _accountId: 'work',
  _mailbox: 'INBOX',
  uid: 3,
  subject: 'Design work',
  date: '2026-09-01',
  from: { name: 'Helen', address: 'helen@example.org' },
  text: 'Any updates?',
  source: 'server',
  flags: [],
};
const sent = {
  ...inbox,
  _mailbox: 'Sent',
  from: { name: 'Jack', address: 'jack@example.org' },
  text: 'Yes, tomorrow.',
  date: '2026-09-02',
};
const thread = { threadId: 'work', subject: inbox.subject, emails: [inbox, sent] };
const original = useMailStore.getState();
const props = () => ({
  onCompose: vi.fn(),
  onOpenSettings: vi.fn(),
  duoReply: vi.fn(),
  splitMail: true,
  back: vi.fn(),
  spinning: false,
  open: false,
  showFolders: vi.fn(),
});

beforeEach(() => {
  useMailStore.setState({
    activeAccountId: 'other',
    activeMailbox: 'INBOX',
    accounts: [{ id: 'work', email: 'jack@example.org' }],
    mailboxes: [{ path: 'Other', name: 'Other' }],
    accountMailboxes: { work: ['INBOX', 'Sent', 'Archive'].map((name) => ({ path: name, name })) },
    selectedThread: null,
    selectedEmail: inbox,
    selectedEmailIds: new Set(),
    selectedEmailSnapshots: new Map(),
    moveEmails: vi.fn().mockResolvedValue(undefined),
    sortedEmails: [inbox],
    sentEmails: [sent],
  });
});

afterEach(() => {
  cleanup();
  useMailStore.setState(original, true);
});

it('expands, restores the list, composes, and uses Back on the cover screen', () => {
  const handlers = props();
  const view = render(<DuoBar {...handlers} />);
  // Beside the list there is nothing to go back to; expanded, a swipe back brings the list.
  expect(screen.getByTestId('duo-expand').hasAttribute('data-nav-back')).toBe(false);
  fireEvent.click(screen.getByTestId('duo-expand'));
  expect(screen.getByTestId('duo-expand').getAttribute('aria-label')).toBe('Show message list');
  expect(screen.getByTestId('duo-expand').hasAttribute('data-nav-back')).toBe(true);
  expect(document.querySelector('.duo-folders')).toBeNull();
  fireEvent.click(screen.getByTestId('duo-expand'));
  fireEvent.click(document.querySelector('.duo-folders'));
  expect(handlers.showFolders).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByTestId('duo-compose'));
  expect(handlers.onCompose).toHaveBeenCalledOnce();
  view.rerender(<DuoBar {...handlers} splitMail={false} />);
  fireEvent.click(screen.getByTestId('duo-expand'));
  expect(handlers.back).toHaveBeenCalledOnce();
});

it('moves to a live folder belonging to the displayed account, excluding the source mailbox', async () => {
  render(<DuoBar {...props()} />);
  fireEvent.click(screen.getByTestId('duo-move'));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.queryByRole('button', { name: /Inbox|Other/i })).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: 'Archive' }));
  fireEvent.click(dialog.getByRole('button', { name: /Move.*1/ }));
  expect(useMailStore.getState().moveEmails).toHaveBeenCalledWith(['work:INBOX:3'], 'Archive');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('routes deletion of only the chosen Sent copy to the selection review', () => {
  useMailStore.setState({ selectedEmail: null, selectedThread: thread });
  const review = vi.fn((event) => event.preventDefault());
  const controller = new AbortController();
  window.addEventListener('mail:delete-selection', review, { signal: controller.signal });
  try {
    render(<DuoBar {...props()} />);
    fireEvent.click(screen.getByTestId('duo-delete'));
    expect(review).not.toHaveBeenCalled();
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: /Jack/ }));
    fireEvent.click(dialog.getByRole('button', { name: /Continue.*1/ }));
    expect(review).toHaveBeenCalledOnce();
    expect([...useMailStore.getState().selectedEmailIds]).toEqual(['work:Sent:3']);
  } finally {
    controller.abort();
  }
});

it('gives the review a way back to the empty selection the pick replaced', () => {
  useMailStore.setState({ selectedEmail: null, selectedThread: thread });
  let cancel;
  const review = vi.fn((event) => { cancel = event.detail?.onCancel; event.preventDefault(); });
  const controller = new AbortController();
  window.addEventListener('mail:delete-selection', review, { signal: controller.signal });
  try {
    render(<DuoBar {...props()} />);
    fireEvent.click(screen.getByTestId('duo-delete'));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: /Jack/ }));
    fireEvent.click(dialog.getByRole('button', { name: /Continue.*1/ }));
    expect(useMailStore.getState().selectedEmailIds.size).toBe(1);
    act(() => cancel());
    expect(useMailStore.getState().selectedEmailIds.size).toBe(0);
  } finally {
    controller.abort();
  }
});

it('leaves the list out of selection mode when no review takes the thread delete', () => {
  useMailStore.setState({ selectedEmail: null, selectedThread: thread });
  render(<DuoBar {...props()} />);
  fireEvent.click(screen.getByTestId('duo-delete'));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByRole('button', { name: /Jack/ }));
  fireEvent.click(dialog.getByRole('button', { name: /Continue.*1/ }));
  expect(useMailStore.getState().selectedEmailIds.size).toBe(0);
});

it('distinguishes selected messages from unchanged siblings and starts focus on Cancel', () => {
  useMailStore.setState({ selectedEmail: null, selectedThread: thread });
  const onClose = vi.fn();
  const confirm = vi.fn();
  const pending = {
    desktopRows: [sent],
    copy: { title: 'Trash', description: 'Move to Trash', confirmLabel: 'Move' },
  };
  render(<ReaderReview pending={pending} onClose={onClose} confirm={confirm} />);
  const review = within(screen.getByRole('alertdialog'));
  expect(review.getByText(/Unchanged/).textContent).toContain('1 in Inbox');
  expect(review.getByText('Jack')).toBeTruthy();
  expect(document.activeElement).toBe(review.getByRole('button', { name: 'Cancel' }));
  fireEvent.keyDown(document.activeElement, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
});

it('restores a prior thread selection when canceled, including account and folder identity', () => {
  useMailStore.setState({ selectedThread: thread, selectedEmail: null });
  useMailStore.getState().setEmailsSelected([inbox], true);
  function Choosing() {
    const [choosing, choose] = React.useState(false);
    return (
      <>
        <ThreadHeader
          thread={thread}
          rows={thread.emails}
          folderRows={[inbox]}
          archiveRows={[inbox]}
          choosing={choosing}
          choose={choose}
        />
        {choosing && <ThreadPick email={sent} />}
      </>
    );
  }
  render(<Choosing />);
  fireEvent.click(screen.getByRole('button', { name: 'Select emails in thread' }));
  fireEvent.click(screen.getByRole('button', { name: /Jack/ }));
  expect([...useMailStore.getState().selectedEmailIds]).toEqual(['work:INBOX:3', 'work:Sent:3']);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel thread selection' }));
  expect([...useMailStore.getState().selectedEmailIds]).toEqual(['work:INBOX:3']);
});

it('leaves read and unread to the selection bar, which has both', () => {
  useMailStore.setState({ selectedEmail: null, selectedEmailIds: new Set(['work:INBOX:3']) });
  render(<DuoBar {...props()} />);
  expect(screen.getByTestId('duo-delete')).toBeTruthy();
  expect(screen.getByTestId('duo-move')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Mark/ })).toBeNull();
});

const threadHeader = (extra) => (
  <ThreadHeader thread={thread} rows={[inbox, sent]} folderRows={[inbox]} archiveRows={[]} choosing={false} choose={vi.fn()} {...extra} />
);
const pressDelete = () => act(() => { window.dispatchEvent(new Event('mail:delete-thread', { cancelable: true })); });

// The key used to open the picker with nothing ticked, where a second Delete did nothing.
it('Delete on an open thread asks about its messages in this folder', () => {
  useMailStore.setState({ selectedEmail: null, selectedThread: thread });
  let cancel;
  const review = vi.fn((event) => { cancel = event.detail?.onCancel; event.preventDefault(); });
  const controller = new AbortController();
  window.addEventListener('mail:delete-selection', review, { signal: controller.signal });
  const choose = vi.fn();
  try {
    render(threadHeader({ choose }));
    pressDelete();
    expect(review).toHaveBeenCalledOnce();
    expect(choose).not.toHaveBeenCalled();
    expect([...useMailStore.getState().selectedEmailIds]).toEqual(['work:INBOX:3']);
    act(() => cancel());
    expect(useMailStore.getState().selectedEmailIds.size).toBe(0);
  } finally {
    controller.abort();
  }
});

it.each([['a read-only thread', { readOnly: true }], ['a picker with nothing ticked', { choosing: true }]])('Delete does nothing in %s', (_name, extra) => {
  const review = vi.fn((event) => event.preventDefault());
  const controller = new AbortController();
  window.addEventListener('mail:delete-selection', review, { signal: controller.signal });
  try {
    render(threadHeader(extra));
    pressDelete();
    expect(review).not.toHaveBeenCalled();
    expect(useMailStore.getState().selectedEmailIds.size).toBe(0);
  } finally {
    controller.abort();
  }
});

it('says mail is loading on the right while an email is open or some are selected', () => {
  const handlers = props();
  const view = render(<DuoBar {...handlers} spinning />);
  const loading = () => screen.queryByRole('status', { name: 'Loading emails…' });
  expect(loading().closest('[data-fold-slot=edge]')).not.toBeNull();
  view.rerender(<DuoBar {...handlers} />);
  expect(loading()).toBeNull();
  // Over the list alone the refresh button turns: one indicator, not two.
  act(() => useMailStore.setState({ selectedEmail: null }));
  view.rerender(<DuoBar {...handlers} spinning />);
  expect(loading()).toBeNull();
  expect(screen.getByRole('button', { name: 'Refresh emails' }).querySelector('.animate-spin')).not.toBeNull();
});
