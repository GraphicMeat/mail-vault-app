// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: () => Promise.reject(new Error('ENOENT')),
  writeTextFile: () => Promise.resolve(),
  exists: () => Promise.resolve(false),
  mkdir: () => Promise.resolve(),
  remove: () => Promise.resolve(),
}));

vi.mock('../../../stores/settingsStore.js', async (actual) => ({ ...await actual(), hasPremiumAccess: () => true }));
const send = vi.fn(() => Promise.resolve(null));
vi.mock('../../../services/transport.js', async (actual) => ({ ...await actual(), send: (...args) => send(...args) }));
const { useSettingsStore } = await import('../../../stores/settingsStore.js');
const { useMailStore } = await import('../../../stores/mailStore.js');
const { default: MigrationSettings } = await import('../MigrationSettings');
const { MigrationToast } = await import('../../MigrationToast.jsx');
const { migrationManager } = await import('../../../services/migrationManager.js');
const { setLocale } = await import('../../../i18n/index.js');

afterEach(async () => { cleanup(); await setLocale('en'); });

const accounts = [
  { id: 'j', email: 'han@jmap.test', jmapSessionUrl: 'https://jmap.test/session' },
  { id: 'i', email: 'luke@mock.test' },
];

it('labels a JMAP account JMAP, not IMAP', () => {
  useMailStore.setState({ accounts });
  render(<MigrationSettings />);
  expect(screen.getByRole('button', { name: /han@jmap/ }).textContent).toContain('JMAP');
  expect(screen.getByRole('button', { name: /luke@mock/ }).textContent).toContain('IMAP');
});

it('names its steps in the app language', async () => {
  await setLocale('de');
  useMailStore.setState({ accounts });
  render(<MigrationSettings />);
  expect(screen.queryByText('Destination')).toBeNull();
});

const running = { status: 'running', source_email: 'han@jmap.test', dest_email: 'luke@mock.test', total_emails: 9, migrated_emails: 4, folders: [] };
const removals = () => send.mock.calls.filter(([method]) => method === 'remove_migrated_emails');

it('stays on the cancel dialog until the copies are removed, and says when some stay', async () => {
  let answer;
  send.mockReset().mockImplementation((method) => (method === 'remove_migrated_emails' ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve(null)));
  useMailStore.setState({ accounts });
  useSettingsStore.setState({ activeMigration: running, incompleteMigration: null });
  render(<MigrationSettings />);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel Migration' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove emails' }));
  await waitFor(() => expect(removals()).toHaveLength(1));
  expect(JSON.parse(removals()[0][1].destAccount).id).toBe('i');
  expect(send.mock.calls.map(([method]) => method)).not.toContain('cancel_migration');

  act(() => useSettingsStore.setState({ activeMigration: { ...running, status: 'cancelled' } }));
  expect(screen.getByRole('button', { name: 'Keep emails' }).disabled).toBe(true);
  await act(async () => answer({ removed: 3, left: 1 }));
  expect(screen.getByText('Removal failed. Some emails may remain at the destination.')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Remove emails' }));
  await waitFor(() => expect(removals()).toHaveLength(2));
  await act(async () => answer({ removed: 1, left: 0 }));
  await waitFor(() => expect(useSettingsStore.getState().activeMigration).toBeNull());
});

it('removes an unfinished migration\'s copies from the notice, and keeps the notice when that fails', async () => {
  send.mockReset().mockImplementation((method) => (method === 'remove_migrated_emails' ? Promise.reject(new Error('offline')) : Promise.resolve(null)));
  useMailStore.setState({ accounts });
  useSettingsStore.setState({ activeMigration: null, incompleteMigration: { ...running, status: 'paused', dest_transport: 'imap' } });
  render(<MigrationToast showSettings={false} onOpenSettings={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove emails' }));
  await screen.findByText(/offline/);
  expect(JSON.parse(removals()[0][1].destAccount).id).toBe('i');

  send.mockResolvedValue({ removed: 4, left: 0 });
  fireEvent.click(screen.getByRole('button', { name: 'Remove emails' }));
  await waitFor(() => expect(useSettingsStore.getState().incompleteMigration).toBeNull());
});

it('resumes from the notice with the whole account, not just its address', async () => {
  send.mockReset().mockResolvedValue(null);
  useMailStore.setState({ accounts });
  useSettingsStore.setState({ activeMigration: null, incompleteMigration: { ...running, status: 'paused' } });
  const openSettings = vi.fn();
  render(<MigrationToast showSettings={false} onOpenSettings={openSettings} />);
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  await waitFor(() => expect(useSettingsStore.getState().incompleteMigration).toBeNull());
  const [, params] = send.mock.calls.find(([method]) => method === 'resume_migration');
  expect([JSON.parse(params.sourceAccount).id, JSON.parse(params.destAccount).id]).toEqual(['j', 'i']);
  expect(openSettings).not.toHaveBeenCalled();
});

const ended = { ...running, status: 'failed', total_emails: 7, migrated_emails: 5, skipped_emails: 0, failed_emails: 0, elapsed_seconds: 60,
  folders: [{ source_path: 'INBOX', status: 'completed', email_count: 5 }, { source_path: 'Work', status: 'failed', failed: 0 }] };

it('names the folders a migration did not copy, and tries them again', async () => {
  send.mockReset().mockImplementation(() => Promise.resolve(null));
  useMailStore.setState({ accounts });
  useSettingsStore.setState({ activeMigration: ended, incompleteMigration: null });
  render(<MigrationSettings />);
  expect(screen.getByText('Not everything was copied')).toBeTruthy();
  expect(screen.getByText('Work')).toBeTruthy();
  expect(screen.queryByText('INBOX')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(send.mock.calls.map(([method]) => method)).toContain('resume_migration'));
});

it('the toast of a migration that stopped short says so and can be closed', () => {
  useSettingsStore.setState({ activeMigration: ended, incompleteMigration: null });
  render(<MigrationToast showSettings={false} onOpenSettings={() => {}} />);
  expect(screen.getByText('Not everything was copied')).toBeTruthy();
  expect(document.body.querySelector('.animate-spin')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByText('Not everything was copied')).toBeNull();
});

it('warns with the same words in the result, the history and the toast, and shows a failure only when nothing was copied', () => {
  useMailStore.setState({ accounts });
  for (const [copied, words, sign] of [[5, 'Not everything was copied', 'alert-triangle'], [0, 'Migration Failed', 'xcircle']]) {
    const entry = { id: '1', sourceEmail: 'han@jmap.test', destEmail: 'luke@mock.test', migratedEmails: copied, skippedEmails: 0, status: 'failed', completedAt: '2026-01-01T10:00:00Z' };
    useSettingsStore.setState({ activeMigration: { ...ended, migrated_emails: copied }, incompleteMigration: null, migrationHistory: [entry] });
    const { container } = render(<MigrationSettings />);
    expect(container.querySelector(`svg.lucide-${sign}`)).toBeTruthy();
    expect(screen.getAllByText(words)).toHaveLength(copied ? 2 : 1);
    expect(screen.queryAllByText('Failed')).toHaveLength(copied ? 0 : 1);
    cleanup();
    render(<MigrationToast showSettings={false} onOpenSettings={() => {}} />);
    expect(screen.getByText(words)).toBeTruthy();
    expect(document.body.querySelector(`svg.lucide-${sign}`)).toBeTruthy();
    cleanup();
  }
  useSettingsStore.setState({ migrationHistory: [] });
});

it('offers a migration that is not done at the next start, and counts its folders', async () => {
  const saved = { ...ended, status: 'paused', folder_mappings: ended.folders };
  send.mockReset().mockImplementation((method) => Promise.resolve(method === 'get_migration_state' ? saved : null));
  useMailStore.setState({ accounts });
  for (const status of ['paused', 'failed', 'running', 'completed']) {
    saved.status = status;
    useSettingsStore.setState({ activeMigration: null, incompleteMigration: null });
    await migrationManager.checkForIncompleteMigration();
    expect(!!useSettingsStore.getState().incompleteMigration, status).toBe(['paused', 'failed'].includes(status));
  }
  useSettingsStore.setState({ incompleteMigration: saved });
  render(<MigrationSettings />);
  expect(screen.getByText(/1 of 2 folders completed/)).toBeTruthy();
});

it('shows how far a run is, and of what', () => {
  useSettingsStore.setState({ incompleteMigration: null, activeMigration: { ...running, total_emails: 1000, migrated_emails: 9, skipped_emails: 1, failed_emails: 0, elapsed_seconds: 60, current_folder: 'INBOX',
    folder_progress: '10/900', folders: [{ source_path: 'INBOX', status: 'in_progress', email_count: 900 }, { source_path: 'Work', status: 'pending', email_count: 100 }] } });
  const { container } = render(<MigrationSettings />);
  expect(container.textContent).toContain('10/1000 emails (1%)');
  expect(screen.getByText('10/900')).toBeTruthy();
  expect(screen.getByText('ETA: ~99 min')).toBeTruthy();
});

it('warns about drafts before copying to Outlook, and sends the counted totals', async () => {
  const outlook = { id: 'o', email: 'leia@outlook.test', oauth2Transport: 'graph' };
  send.mockReset().mockImplementation((method) => Promise.resolve(method === 'get_folder_mappings' ? [{ source_path: 'INBOX', dest_path: 'INBOX', email_count: 0 }] : null));
  useMailStore.setState({ accounts: [accounts[1], outlook] });
  useSettingsStore.setState({ activeMigration: null, incompleteMigration: null });
  render(<MigrationSettings />);
  const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  fireEvent.click(screen.getByRole('button', { name: /luke@mock/ }));
  next();
  await screen.findByText(/select destination account/i);
  next();
  await screen.findByText('INBOX');
  act(() => useSettingsStore.getState().setMigrationFolderCount('INBOX', 12, false));
  next();
  expect(await screen.findByText(/Outlook marks emails copied this way as drafts/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Start Migration' }));
  await waitFor(() => expect(send.mock.calls.find(([method]) => method === 'start_migration')?.[1].folderMappings[0].email_count).toBe(12));
});
