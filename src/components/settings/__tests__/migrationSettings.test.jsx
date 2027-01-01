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
