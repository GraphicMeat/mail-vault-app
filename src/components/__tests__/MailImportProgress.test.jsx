// @vitest-environment jsdom
/**
 * The corner chip of the Outlook and Thunderbird import. The daemon job
 * reports by `mail-import-progress` (at most twice a second); the chip shows
 * what it says, offers Cancel while it runs and a summary when it ends, and is
 * never a modal. It asks `mail_import_status` at start and when the daemon
 * comes back, for a job that was already running.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('framer-motion', () => {
  const div = React.forwardRef(({ children, initial, animate, exit, transition, ...props }, ref) =>
    React.createElement('div', { ...props, ref }, children));
  return { motion: { div }, AnimatePresence: ({ children }) => children };
});
vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: () => Promise.reject(new Error('ENOENT')),
  writeTextFile: () => Promise.resolve(),
  exists: () => Promise.resolve(false),
  mkdir: () => Promise.resolve(),
  remove: () => Promise.resolve(),
}));

const listeners = {};
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event, cb) => {
    (listeners[event] ||= new Set()).add(cb);
    return () => listeners[event].delete(cb);
  }),
}));

let statusReply;
let cancelReply;
const sendMock = vi.fn((cmd, args) => {
  if (cmd === 'mail_import_status') return Promise.resolve(statusReply);
  if (cmd === 'mail_import_cancel') return cancelReply(args);
  return Promise.resolve(null);
});
vi.mock('../../services/transport', () => ({ send: (...a) => sendMock(...a) }));

const { MailImportProgress } = await import('../MailImportProgress');
const { runningAccounts } = await import('../../services/mailImport');
const { useMailStore } = await import('../../stores/mailStore');
await import('../../services/workflows/bindStoreActions');

const emit = (event, payload) => act(() => { for (const cb of listeners[event] || []) cb({ payload }); });
const running = (extra = {}) => ({
  jobId: 'job-1', accountId: 'acct', active: true, foldersDone: 1, foldersTotal: 4, completed: 30, total: 120,
  skippedCount: 2, failedCount: 1, skippedNonMail: 0, currentFolder: 'Inbox/Projects', ...extra,
});
const finished = (extra = {}) => ({
  ...running({ active: false, foldersDone: 4, completed: 110 }),
  cancelled: false,
  result: { imported: 100, skipped: 8, failed: 2, skippedNonMail: 3, expunged: 0, folders: [{ mailbox: 'INBOX', imported: 100, skipped: 8 }] },
  ...extra,
});
const job = () => screen.queryByTestId('mail-import-job');

let activateAccount;
beforeEach(() => {
  statusReply = { jobs: [] };
  cancelReply = (args) => Promise.resolve({ jobId: args.jobId, cancelled: true });
  sendMock.mockClear();
  for (const k of Object.keys(listeners)) delete listeners[k];
  activateAccount = vi.fn(() => Promise.resolve());
  useMailStore.setState({ activateAccount, activeAccountId: 'other', activeMailbox: 'INBOX' });
});
afterEach(cleanup);

describe('the mail import chip', () => {
  it('shows nothing with no job', async () => {
    render(<MailImportProgress />);
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith('mail_import_status', {}));
    expect(screen.queryByTestId('mail-import-chip')).toBeNull();
  });

  it('follows a running job: folder, counts and a progress bar, without a modal', async () => {
    render(<MailImportProgress />);
    await waitFor(() => expect(listeners['mail-import-progress']?.size).toBe(1));
    emit('mail-import-progress', running());
    const row = job();
    expect(row.getAttribute('data-state')).toBe('running');
    expect(row.textContent).toContain('Inbox/Projects');
    expect(row.textContent).toContain('2 already there');
    expect(row.textContent).toContain('1 failed');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('25');
    expect(screen.queryByRole('dialog')).toBeNull();
    // The folder menu holds back a local folder delete of that account meanwhile.
    expect(runningAccounts.has('acct')).toBe(true);
    emit('mail-import-progress', finished());
    expect(runningAccounts.has('acct')).toBe(false);
  });

  it('with no message count the bar goes by folders', async () => {
    render(<MailImportProgress />);
    await waitFor(() => expect(listeners['mail-import-progress']?.size).toBe(1));
    emit('mail-import-progress', running({ total: null, foldersDone: 3, foldersTotal: 4 }));
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('75');
  });

  it('picks up a job already running from the daemon at start, and again when it comes back', async () => {
    statusReply = { jobs: [running(), finished({ jobId: 'old' })] };
    render(<MailImportProgress />);
    // A finished job from before is not shown again: its summary was.
    await waitFor(() => expect(job()).not.toBeNull());
    expect(screen.getAllByTestId('mail-import-job')).toHaveLength(1);
    statusReply = { jobs: [] };
    sendMock.mockClear();
    emit('daemon-reconnected', {});
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith('mail_import_status', {}));
    await waitFor(() => expect(job()).toBeNull());
  });

  it('Cancel asks the daemon to stop the job', async () => {
    render(<MailImportProgress />);
    await waitFor(() => expect(listeners['mail-import-progress']?.size).toBe(1));
    emit('mail-import-progress', running());
    fireEvent.click(screen.getByTestId('mail-import-cancel'));
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith('mail_import_cancel', { jobId: 'job-1' }));
    emit('mail-import-progress', finished({ cancelled: true }));
    expect(job().getAttribute('data-state')).toBe('cancelled');
    expect(screen.queryByTestId('mail-import-cancel')).toBeNull();
  });

  it('ends with a summary that can be dismissed', async () => {
    render(<MailImportProgress />);
    await waitFor(() => expect(listeners['mail-import-progress']?.size).toBe(1));
    emit('mail-import-progress', finished());
    const row = job();
    expect(row.getAttribute('data-state')).toBe('done');
    expect(row.textContent).toContain('100 imported');
    expect(row.textContent).toContain('8 already there');
    expect(row.textContent).toContain('3');
    expect(screen.queryByRole('progressbar')).toBeNull();
    fireEvent.click(screen.getByTestId('mail-import-dismiss'));
    expect(job()).toBeNull();
  });

  it('counts the messages Thunderbird had only partly downloaded', async () => {
    render(<MailImportProgress />);
    await waitFor(() => expect(listeners['mail-import-progress']?.size).toBe(1));
    emit('mail-import-progress', finished({ result: { ...finished().result, partial: 4 } }));
    expect(job().textContent).toContain('only partly downloaded, left out: 4');
  });

  it('a run that failed says why in catalog words', async () => {
    render(<MailImportProgress />);
    await waitFor(() => expect(listeners['mail-import-progress']?.size).toBe(1));
    emit('mail-import-progress', finished({ error: 'E_MAIL_IMPORT_UNREADABLE: /secret/path.pst' }));
    expect(job().getAttribute('data-state')).toBe('failed');
    expect(job().textContent).toContain('could not read');
    expect(job().textContent).not.toContain('/secret/path.pst');
  });

  it('opens the new folder of a separate-folders import started while it was open', async () => {
    render(<MailImportProgress />);
    await waitFor(() => expect(listeners['mail-import-progress']?.size).toBe(1));
    emit('mail-import-progress', finished({ result: { ...finished().result, rootFolder: { name: 'me 2026-12-14', dir: 'me_2026-12-14' } } }));
    await waitFor(() => expect(activateAccount).toHaveBeenCalledWith('acct', 'me 2026-12-14'));
  });

  it('does not move the user for a job it only found running', async () => {
    statusReply = { jobs: [running()] };
    render(<MailImportProgress />);
    await waitFor(() => expect(job()).not.toBeNull());
    emit('mail-import-progress', finished({ result: { ...finished().result, rootFolder: { name: 'me 2026-12-14', dir: 'me_2026-12-14' } } }));
    await new Promise((r) => setTimeout(r, 20));
    expect(activateAccount).not.toHaveBeenCalledWith('acct', 'me 2026-12-14');
  });
});
