// @vitest-environment jsdom

/**
 * Task 4.4 / plan decision 2: `import_backup` moves to the daemon, and the
 * daemon route never writes `accounts.json` (a cross-process race against
 * `db/accounts.js`'s own writer otherwise). `ImportResult.newAccounts`
 * changes shape from `string[]` (bare emails) to
 * `{id, email, imapHost, smtpHost, createdAt}[]` (`AccountsJsonEntry`,
 * `src-daemon/src/backup_zip.rs`). `BackupRestore.jsx`'s import handler must
 * merge those descriptors into `accounts.json` itself, before it reloads the
 * app, and its "these accounts still need passwords" message must read the
 * new shape's `.email`, not the old bare string.
 *
 * This is RED against the pre-Task-4.4 handler, which still does
 * `result.newAccounts.join('\n• ')` (works only for a string[]) and
 * never touches accounts.json at all.
 */

import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// In-memory accounts.json, exactly the surface `src/services/db/accounts.js`
// reads/writes through (`@tauri-apps/plugin-fs`, absolute paths under the dir
// `get_app_data_dir` answers).
const ACCOUNTS_PATH = '/data/accounts.json';
let fsFiles = {};
vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: (path) => (path in fsFiles ? Promise.resolve(fsFiles[path]) : Promise.reject(new Error('ENOENT'))),
  writeTextFile: (path, data) => { fsFiles[path] = data; return Promise.resolve(); },
  exists: (path) => Promise.resolve(path in fsFiles),
  mkdir: () => Promise.resolve(),
  remove: () => Promise.resolve(),
}));

// `db/keychain.js` calls `transportSend('get_app_data_dir', {})` as a
// top-level module side effect the moment anything pulls the `db` barrel
// in (mailStore's workflows do, statically), before any test's own
// beforeEach runs. The default must resolve, not return undefined.
// accounts.json is the daemon's (`accounts.*`): a stand-in over the same
// in-memory file, so the merge is still read back from "disk".
const { fakeAccountsDaemon } = await import('../../../services/db/__tests__/fakeAccountsDaemon.js');
const daemon = fakeAccountsDaemon({ read: () => fsFiles[ACCOUNTS_PATH] ?? null, write: (text) => { fsFiles[ACCOUNTS_PATH] = text; } });
const sendDefault = (cmd, args) => {
  if (typeof cmd === 'string' && cmd.startsWith('accounts.')) {
    try { return Promise.resolve(daemon.call(cmd, args)); } catch (e) { return Promise.reject(e); }
  }
  return Promise.resolve(cmd === 'get_app_data_dir' ? '/data' : null);
};
const sendMock = vi.fn(sendDefault);
vi.mock('../../../services/transport', () => ({ send: (...a) => sendMock(...a) }));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn().mockResolvedValue('/picked/mailvault-backup.zip'),
  save: vi.fn().mockResolvedValue('/picked/out.zip'),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

const { default: BackupRestore } = await import('../BackupRestore');
const { useMailStore } = await import('../../../stores/mailStore');
await import('../../../services/workflows/bindStoreActions');
const { safeStorage } = await import('../../../stores/safeStorage');

const NEW_ACCOUNTS = [
  { id: 'new-alice', email: 'alice@test.com', imapHost: 'imap.alice.test', smtpHost: 'smtp.alice.test', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'new-bob', email: 'bob@test.com', imapHost: 'imap.bob.test', smtpHost: null, createdAt: '2026-01-01T00:00:00Z' },
];

beforeEach(() => {
  fsFiles = { [ACCOUNTS_PATH]: JSON.stringify([{ id: 'existing-1', email: 'existing@test.com' }]) };
  sendMock.mockClear();
  sendMock.mockImplementation(sendDefault);
  window.__MAILVAULT_DEMO__ = true; // skip window.location.reload(), unrelated to the merge under test
  window.__TAURI__ = { core: { invoke: vi.fn() } };
  vi.stubGlobal('alert', vi.fn());
  useMailStore.setState({ accounts: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.__MAILVAULT_DEMO__;
  delete window.__TAURI__;
  vi.unstubAllGlobals();
});

it('merges import_backup\'s newAccounts descriptors into accounts.json and lists their emails, not [object Object]', async () => {
  sendMock.mockImplementation((cmd, args) => {
    if (cmd === 'import_backup') {
      return Promise.resolve({ emailCount: 5, accountCount: 2, newAccounts: NEW_ACCOUNTS, settingsJson: null, complete: true, importIntentId: 'intent-exact' });
    }
    return sendDefault(cmd, args);
  });

  render(<BackupRestore />);
  fireEvent.click(screen.getByRole('button', { name: /Import Backup/i }));

  await waitFor(() => expect(window.alert).toHaveBeenCalled(), { timeout: 3000 });

  const onDisk = JSON.parse(fsFiles[ACCOUNTS_PATH]);
  expect(onDisk.find((a) => a.email === 'existing@test.com')).toBeTruthy();
  expect(onDisk.find((a) => a.email === 'alice@test.com')).toMatchObject({ id: 'new-alice', imapHost: 'imap.alice.test' });
  expect(onDisk.find((a) => a.email === 'bob@test.com')).toMatchObject({ id: 'new-bob' });
  const completion = sendMock.mock.calls.find(([cmd]) => cmd === 'accounts.put');
  expect(completion[1]).toEqual({ entries: NEW_ACCOUNTS, ifAbsent: true, importIntentId: 'intent-exact' });

  const msg = window.alert.mock.calls.map((c) => c[0]).join('\n');
  expect(msg).toContain('alice@test.com');
  expect(msg).toContain('bob@test.com');
  expect(msg).not.toContain('[object Object]');
});

// The account objects the app keeps carry `imapHost`/`smtpHost`; the export
// once read `a.imapServer`/`a.smtpServer`, so every manifest host was null and
// a restored account landed in accounts.json with no host at all.
it('round-trips account hosts: export manifest -> import -> accounts.json', async () => {
  fsFiles = { [ACCOUNTS_PATH]: JSON.stringify([
    { id: 'acct-carol', email: 'carol@test.com', imapHost: 'imap.carol.test', smtpHost: 'smtp.carol.test', imapPort: 993 },
  ]) };
  let manifestAccounts = null;
  sendMock.mockImplementation((cmd, args) => {
    if (cmd === 'export_backup') {
      manifestAccounts = JSON.parse(args.accountsJson);
      return Promise.resolve({ emailCount: 1, accountCount: 1 });
    }
    if (cmd === 'import_backup') {
      // The daemon mints a fresh id per manifest account it does not know.
      const newAccounts = manifestAccounts.map((a) => ({ ...a, id: 'restored-carol', createdAt: '2026-01-01T00:00:00Z' }));
      return Promise.resolve({ emailCount: 1, accountCount: 1, newAccounts, settingsJson: null, complete: true, importIntentId: 'intent-exact' });
    }
    return sendDefault(cmd, args);
  });

  render(<BackupRestore />);
  fireEvent.click(screen.getByRole('button', { name: /Export Backup/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Choose a location/i }));
  await waitFor(() => expect(manifestAccounts).not.toBeNull());
  expect(manifestAccounts).toEqual([{ email: 'carol@test.com', imapHost: 'imap.carol.test', smtpHost: 'smtp.carol.test' }]);

  // Restore onto a fresh install.
  fsFiles = { [ACCOUNTS_PATH]: '[]' };
  fireEvent.click(screen.getByRole('button', { name: /Import Backup/i }));
  await waitFor(() => expect(window.alert).toHaveBeenCalled(), { timeout: 3000 });

  const onDisk = JSON.parse(fsFiles[ACCOUNTS_PATH]);
  expect(onDisk).toEqual([expect.objectContaining({
    id: 'restored-carol', email: 'carol@test.com', imapHost: 'imap.carol.test', smtpHost: 'smtp.carol.test',
  })]);
});

it('incomplete ZIP import does not publish metadata or settings and never repeats extraction', async () => {
  const before = fsFiles[ACCOUNTS_PATH];
  const settingsWrites = vi.spyOn(safeStorage, 'setItem');
  sendMock.mockImplementation((cmd, args) => cmd === 'import_backup'
    ? Promise.resolve({ emailCount: 1, accountCount: 2, newAccounts: NEW_ACCOUNTS,
      settingsJson: JSON.stringify({ theme: 'light', settings: '{"language":"lt"}' }),
      complete: false, importIntentId: 'partial-intent' })
    : sendDefault(cmd, args));

  render(<BackupRestore />);
  fireEvent.click(screen.getByRole('button', { name: /Import Backup/i }));
  await waitFor(() => expect(window.alert).toHaveBeenCalled(), { timeout: 3000 });

  expect(sendMock.mock.calls.filter(([cmd]) => cmd === 'import_backup')).toHaveLength(1);
  expect(sendMock.mock.calls.filter(([cmd]) => cmd === 'accounts.put')).toHaveLength(0);
  expect(fsFiles[ACCOUNTS_PATH]).toBe(before);
  expect(settingsWrites).not.toHaveBeenCalled();
  expect(window.alert.mock.calls[0][0]).toMatch(/incomplete/i);
  expect(window.alert.mock.calls[0][0]).not.toContain('nothing in your vault');
});

it('incomplete existing-account-only ZIP still blocks settings and success', async () => {
  const settingsWrites = vi.spyOn(safeStorage, 'setItem');
  sendMock.mockImplementation((cmd, args) => cmd === 'import_backup'
    ? Promise.resolve({ emailCount: 1, accountCount: 1, newAccounts: [],
      settingsJson: JSON.stringify({ theme: 'light' }), complete: false, importIntentId: 'partial' })
    : sendDefault(cmd, args));
  render(<BackupRestore />);
  fireEvent.click(screen.getByRole('button', { name: /Import Backup/i }));
  await waitFor(() => expect(window.alert).toHaveBeenCalled(), { timeout: 3000 });
  expect(sendMock.mock.calls.filter(([cmd]) => cmd === 'import_backup')).toHaveLength(1);
  expect(sendMock.mock.calls.filter(([cmd]) => cmd === 'accounts.put')).toHaveLength(0);
  expect(settingsWrites).not.toHaveBeenCalled();
  expect(window.alert.mock.calls[0][0]).toMatch(/incomplete/i);
  expect(window.alert.mock.calls[0][0]).not.toContain('nothing in your vault');
});

it('complete existing-account-only ZIP restores settings without metadata completion', async () => {
  const settingsWrites = vi.spyOn(safeStorage, 'setItem');
  sendMock.mockImplementation((cmd, args) => cmd === 'import_backup'
    ? Promise.resolve({ emailCount: 1, accountCount: 1, newAccounts: [],
      settingsJson: JSON.stringify({ theme: 'light' }), complete: true, importIntentId: 'finished' })
    : sendDefault(cmd, args));
  render(<BackupRestore />);
  fireEvent.click(screen.getByRole('button', { name: /Import Backup/i }));
  await waitFor(() => expect(window.alert).toHaveBeenCalled(), { timeout: 3000 });
  expect(sendMock.mock.calls.filter(([cmd]) => cmd === 'accounts.put')).toHaveLength(0);
  expect(settingsWrites).toHaveBeenCalledWith('mailvault-theme', 'light');
  expect(window.alert.mock.calls[0][0]).toContain('Backup restored');
});

it('unknown ZIP metadata completion blocks settings and does not repeat extraction', async () => {
  const settingsWrites = vi.spyOn(safeStorage, 'setItem');
  sendMock.mockImplementation((cmd, args) => {
    if (cmd === 'import_backup') return Promise.resolve({ emailCount: 2, accountCount: 2,
      newAccounts: NEW_ACCOUNTS, settingsJson: JSON.stringify({ theme: 'light' }),
      complete: true, importIntentId: 'intent-exact' });
    if (cmd === 'accounts.put') return Promise.resolve({ version: 2, changed: ['new-alice'] });
    return sendDefault(cmd, args);
  });
  render(<BackupRestore />);
  fireEvent.click(screen.getByRole('button', { name: /Import Backup/i }));
  await waitFor(() => expect(window.alert).toHaveBeenCalled(), { timeout: 3000 });
  expect(sendMock.mock.calls.filter(([cmd]) => cmd === 'import_backup')).toHaveLength(1);
  expect(sendMock.mock.calls.filter(([cmd]) => cmd === 'accounts.put')).toHaveLength(1);
  expect(settingsWrites).not.toHaveBeenCalled();
  expect(window.alert.mock.calls[0][0]).not.toContain('Backup restored');
});

// Importing an MBOX twice skips what the folder already holds; the success
// message says how many were skipped.
it('says how many MBOX messages the folder already had', async () => {
  useMailStore.setState({ accounts: [{ id: 'acct-1', email: 'me@test.com' }] });
  sendMock.mockImplementation((cmd, args) => (cmd === 'import_mbox'
    ? Promise.resolve({ emailCount: 2, skippedCount: 3, accountId: 'acct-1', mailbox: 'INBOX' })
    : sendDefault(cmd, args)));

  render(<BackupRestore />);
  fireEvent.click(screen.getByRole('button', { name: /Import MBOX/i }));
  // The import options dialog comes between the file pick and the import.
  const importButton = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Import' });
  await waitFor(() => expect(importButton.disabled).toBe(false));
  fireEvent.click(importButton);

  await waitFor(() => expect(window.alert).toHaveBeenCalled(), { timeout: 3000 });
  const msg = window.alert.mock.calls.map((c) => c[0]).join('\n');
  expect(msg).toContain('2 email(s) are now in your vault');
  expect(msg).toContain('3 email(s) were already in this folder and were skipped.');
});

it('a ZIP import says how many emails were already here', async () => {
  sendMock.mockImplementation((cmd, args) => cmd === 'import_backup'
    ? Promise.resolve({ emailCount: 1, accountCount: 1, newAccounts: [], settingsJson: null, skippedCount: 4, complete: true, importIntentId: 'finished' })
    : sendDefault(cmd, args));
  render(<BackupRestore />);
  fireEvent.click(screen.getByRole('button', { name: /Import Backup/i }));
  await waitFor(() => expect(window.alert).toHaveBeenCalled(), { timeout: 3000 });
  expect(window.alert.mock.calls[0][0]).toContain('4 email(s) were already in your vault');
});

it.each([['export_backup', /Export Backup/i], ['export_mbox_all', /Export MBOX/i]])('%s says what could not be read', async (method, button) => {
  sendMock.mockImplementation((cmd, args) => cmd === method
    ? Promise.resolve({ emailCount: 5, accountCount: 1, failedCount: 2 })
    : sendDefault(cmd, args));
  render(<BackupRestore />);
  fireEvent.click(screen.getByRole('button', { name: button }));
  if (method === 'export_backup') fireEvent.click(await screen.findByRole('button', { name: /Choose a location/i }));
  await waitFor(() => expect(window.alert).toHaveBeenCalled(), { timeout: 3000 });
  expect(window.alert.mock.calls[0][0]).toContain('2 email(s) or folder(s) could not be read and are not in the file.');
});
