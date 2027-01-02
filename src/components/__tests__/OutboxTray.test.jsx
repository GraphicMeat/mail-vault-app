// @vitest-environment jsdom
// The outbox bubble of a failed send. A send that may already have gone out
// (the daemon's `mayHaveSent`: an SMTP connection cut after DATA, or a Graph or
// JMAP submission that got no answer) is `uncertain`: it says "May not have
// sent" and offers Check Sent, Retry (the user's own resend) and Discard
// (drop the bubble, no draft reopened). It is never resent on its own. A JMAP
// refusal reads in the app's words.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OutboxTray } from '../OutboxTray';
import { useMailStore } from '../../stores/mailStore';
import { setLocale, t } from '../../i18n';
import '../../services/workflows/bindStoreActions';

const activateAccount = vi.fn();
const item = (error, status = 'error') => ({
  id: 1, status, error, startedAt: Date.now(), sendFn: vi.fn(),
  composeState: { mode: 'new', initialData: { subject: 'Quarterly', to: 'them@example.test', _accountId: 'jm' } },
});

beforeEach(() => {
  activateAccount.mockReset().mockResolvedValue(undefined);
  useMailStore.setState({
    accounts: [{ id: 'jm', email: 'me@example.test', jmapSessionUrl: 'https://jmap.example.test/jmap/session' }],
    activeAccountId: 'jm',
    mailboxes: [{ path: 'INBOX', name: 'INBOX' }, { path: 'Sent Items', name: 'Sent Items', specialUse: '\\Sent' }],
    activateAccount,
  });
});
afterEach(() => { cleanup(); useMailStore.setState({ outboxItems: [] }); });

it('shows an uncertain send as May not have sent, with Check Sent, Retry and Discard', async () => {
  const restore = vi.fn();
  useMailStore.setState({ outboxItems: [item('Connection closed after DATA', 'uncertain')] });
  render(<OutboxTray onRestoreDraft={restore} />);

  expect(screen.getByTestId('outbox-bubble-uncertain')).toBeTruthy();
  expect(screen.getByText(t('outbox.mayNotHaveSent'))).toBeTruthy();
  expect(screen.queryByText(/Connection closed after DATA/)).toBeNull();
  expect(screen.queryByRole('button', { name: new RegExp(t('outbox.edit')) })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: new RegExp(t('outbox.checkSent')) }));
  await waitFor(() => expect(activateAccount).toHaveBeenCalledWith('jm', 'Sent Items'));

  fireEvent.click(screen.getByRole('button', { name: new RegExp(t('common.discard')) }));
  expect(useMailStore.getState().outboxItems).toEqual([]);
  expect(restore).not.toHaveBeenCalled();
});

it('resends an uncertain send only when the user taps Retry', async () => {
  const sendFn = vi.fn().mockResolvedValue(undefined);
  useMailStore.setState({ outboxItems: [{ ...item('cut off', 'uncertain'), sendFn }] });
  render(<OutboxTray onRestoreDraft={vi.fn()} />);
  expect(sendFn).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: new RegExp(t('common.retry')) }));
  await waitFor(() => expect(sendFn).toHaveBeenCalledTimes(1));
});

it('marks a send the daemon says may have gone out uncertain, not error', async () => {
  const sendFn = vi.fn().mockRejectedValue(Object.assign(new Error('cut off'), { mayHaveSent: true }));
  useMailStore.setState({ outboxItems: [{ ...item(null, 'sending'), sendFn }] });
  vi.useFakeTimers();
  try {
    await useMailStore.getState()._runOutbox(1);
    expect(useMailStore.getState().outboxItems[0].status).toBe('uncertain');
    // The outbox is where a resend would come from: it never sends again on its own.
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(useMailStore.getState().outboxItems[0].status).toBe('uncertain');
  } finally {
    vi.useRealTimers();
  }
});

it('tries a send the network stopped again by itself, and not once it is cancelled', async () => {
  const lost = Object.assign(new Error('connection reset'), { retry: true });
  vi.useFakeTimers();
  try {
    const sendFn = vi.fn().mockRejectedValueOnce(lost).mockRejectedValueOnce(lost).mockResolvedValue(undefined);
    useMailStore.setState({ outboxItems: [{ ...item(null, 'sending'), sendFn }] });
    await useMailStore.getState()._runOutbox(1);
    expect(useMailStore.getState().outboxItems[0].status).toBe('sending');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sendFn).toHaveBeenCalledTimes(3);
    expect(useMailStore.getState().outboxItems).toEqual([]);

    const never = vi.fn().mockRejectedValue(lost);
    useMailStore.setState({ outboxItems: [{ ...item(null, 'sending'), sendFn: never }] });
    await useMailStore.getState()._runOutbox(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(never).toHaveBeenCalledTimes(4);
    expect(useMailStore.getState().outboxItems[0].status).toBe('error');

    const cancelled = vi.fn().mockRejectedValue(lost);
    useMailStore.setState({ outboxItems: [{ ...item(null, 'sending'), sendFn: cancelled }] });
    await useMailStore.getState()._runOutbox(1);
    useMailStore.getState().cancelOutbox(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cancelled).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

// The daemon cannot be asked to stop a send it has: a draft reopened beside it was sent a second time.
it.each([
  ['it went out', () => Promise.resolve(), 'sent'],
  ['it may have gone out', () => Promise.reject(Object.assign(new Error('cut off'), { mayHaveSent: true })), 'uncertain'],
])('offers no cancel while the daemon has the send, and says when %s', async (_, end, status) => {
  let finish;
  const sendFn = () => new Promise((resolve, reject) => { finish = () => end().then(resolve, reject); });
  const restore = vi.fn();
  useMailStore.setState({ outboxItems: [{ ...item(null, 'sending'), sendFn }] });
  render(<OutboxTray onRestoreDraft={restore} />);
  void useMailStore.getState()._runOutbox(1);

  expect(screen.queryByRole('button', { name: t('outbox.cancelSend') })).toBeNull();
  expect(useMailStore.getState().cancelOutbox(1)).toBe(false);
  finish();
  expect(await screen.findByTestId(`outbox-bubble-${status}`)).toBeTruthy();
  expect(restore).not.toHaveBeenCalled();
});

it('between two tries, cancel reopens the draft', async () => {
  const restore = vi.fn();
  const lost = Object.assign(new Error('offline'), { retry: true });
  useMailStore.setState({ outboxItems: [{ ...item(null, 'sending'), sendFn: vi.fn().mockRejectedValue(lost) }] });
  render(<OutboxTray onRestoreDraft={restore} />);
  void useMailStore.getState()._runOutbox(1);
  fireEvent.click(await screen.findByRole('button', { name: t('outbox.cancelSend') }));
  expect(restore).toHaveBeenCalledTimes(1);
  expect(useMailStore.getState().outboxItems).toEqual([]);
});

it('keeps Retry for a send that never left', () => {
  useMailStore.setState({ outboxItems: [item('Could not reach the server')] });
  render(<OutboxTray onRestoreDraft={vi.fn()} />);
  expect(screen.getByRole('button', { name: new RegExp(t('common.retry')) })).toBeTruthy();
  expect(screen.queryByRole('button', { name: new RegExp(t('outbox.checkSent')) })).toBeNull();
});

it('words a JMAP refusal in the catalog, not the daemon code', () => {
  useMailStore.setState({ outboxItems: [item('E_JMAP_NO_IDENTITY: the server lists no identity for b@x.test, so it will not send as that address')] });
  render(<OutboxTray onRestoreDraft={vi.fn()} />);
  expect(screen.getByText(t('errors.jmapNoIdentity'))).toBeTruthy();
  expect(screen.queryByText(/E_JMAP_NO_IDENTITY/)).toBeNull();
});

it('says the server refused a recipient, and which one', () => {
  useMailStore.setState({ outboxItems: [item('E_RECIPIENT_REFUSED: The server refused the recipient nobody@example.test: 550 5.1.1 no such user')] });
  render(<OutboxTray onRestoreDraft={vi.fn()} />);
  expect(screen.getByText('The server refused the recipient nobody@example.test: 550 5.1.1 no such user')).toBeTruthy();
});

it('names the recipient without the comma the To field ends with', () => {
  const failed = item('550');
  failed.composeState.initialData.to = 'them@example.test, ';
  useMailStore.setState({ outboxItems: [failed] });
  render(<OutboxTray onRestoreDraft={vi.fn()} />);
  expect(document.body.textContent).toContain('them@example.test');
  expect(document.body.textContent).not.toContain('them@example.test,');
});

it('says how a send is going in the app\'s language', async () => {
  await setLocale('de');
  try {
    useMailStore.setState({ outboxItems: [item(null, 'sending'), { ...item(null, 'sent'), id: 2 }, { ...item(null), id: 3 }] });
    render(<OutboxTray />);
    expect(screen.getByTestId('outbox-bubble-sending').textContent).toContain(t('scheduled.row.sending'));
    expect(screen.getByTestId('outbox-bubble-sent').textContent).toContain(t('list.sent'));
    expect(screen.getByTestId('outbox-bubble-error').textContent).toContain(t('scheduled.row.failedGeneric'));
    expect(document.body.textContent).not.toMatch(/Sending|Failed/);
  } finally { await setLocale('en'); }
});

it('says Could not send and keeps the server text behind Details', () => {
  useMailStore.setState({ outboxItems: [item('SMTP send failed: 454 4.7.0 STARTTLS not available')] });
  render(<OutboxTray onRestoreDraft={vi.fn()} />);
  expect(screen.getByText(t('outbox.couldNotSend'))).toBeTruthy();
  const raw = screen.getByText(/STARTTLS/).closest('details');
  expect(raw.open).toBe(false);
});

// The send failed before the daemon gave its own copy back: that one would go out beside the edited message.
it.each([['taken back', () => Promise.resolve(true), 1], ['already sent', () => Promise.resolve(false), 0]])('Edit asks the daemon for its copy first: %s', async (_, release, opened) => {
  const restore = vi.fn();
  const sendFn = Object.assign(vi.fn(), { release: vi.fn(release) });
  useMailStore.setState({ error: null, outboxItems: [{ ...item('Daemon connection lost'), sendFn }] });
  render(<OutboxTray onRestoreDraft={restore} />);
  fireEvent.click(screen.getByRole('button', { name: new RegExp(t('outbox.edit')) }));
  await waitFor(() => expect(useMailStore.getState().outboxItems).toEqual([]));
  await waitFor(() => expect(restore).toHaveBeenCalledTimes(opened));
  expect(sendFn.release).toHaveBeenCalledTimes(1);
  expect(useMailStore.getState().error).toBe(opened ? null : t('mobile.undoSend.tooLate'));
});

it('Edit with the daemon away reopens the message and asks for the copy until it answers', async () => {
  vi.useFakeTimers();
  try {
    const release = vi.fn().mockRejectedValueOnce(new Error('away')).mockRejectedValueOnce(new Error('away')).mockResolvedValue(false);
    useMailStore.setState({ error: null, outboxItems: [{ ...item('Daemon connection lost'), sendFn: Object.assign(vi.fn(), { release }) }] });
    expect(await useMailStore.getState().editOutbox(1)).toBeTruthy();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(release).toHaveBeenCalledTimes(3);
    expect(useMailStore.getState().error).toBe(t('mobile.undoSend.tooLate'));
  } finally { vi.useRealTimers(); }
});
