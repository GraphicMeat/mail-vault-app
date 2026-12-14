// @vitest-environment jsdom

/**
 * Import from Outlook or Thunderbird (Settings > Backup > Import & Export).
 * Premium only: without Premium the row is shown locked with the price, never
 * hidden. With it, the dialog picks a source (an Outlook file, a Thunderbird
 * profile folder, or one discovery found), shows what the daemon's scan read,
 * and asks where the mail goes. It only collects choices: `mail_import_start`
 * answers with a job id at once and the corner chip follows the job.
 */

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { pickEmail } from '../../../test/pickEmail';

vi.mock('@tauri-apps/plugin-fs', () => ({
  readTextFile: () => Promise.reject(new Error('ENOENT')),
  writeTextFile: () => Promise.resolve(),
  exists: () => Promise.resolve(false),
  mkdir: () => Promise.resolve(),
  remove: () => Promise.resolve(),
}));
vi.mock('../../../hooks/usePremiumPricing.js', () => ({ usePremiumPriceBlurb: () => 'PRICE-BLURB' }));

const PLAIN_LIST = [
  { name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox', flags: [], delimiter: '/', noselect: false, children: [] },
  { name: 'Archive', path: 'Archive', specialUse: '\\Archive', flags: [], delimiter: '/', noselect: false, children: [] },
  { name: 'Work', path: 'Work', specialUse: null, flags: [], delimiter: '/', noselect: false, children: [] },
];
const ONE = { id: 'acct-one', email: 'me@one.test' };
const TWO = { id: 'acct-two', email: 'me@two.test' };

const PST = '/Users/me/Documents/Outlook Files/me.pst';
const PROFILE = '/Users/me/Library/Thunderbird/Profiles/x1y2.default-release';
const DISCOVERED = {
  candidates: [{ path: PROFILE, kind: 'thunderbirdProfile', label: 'x1y2.default-release' }],
  thunderbirdRoots: ['/Users/me/Library/Thunderbird/Profiles'],
  outlookDirs: ['/Users/me/Documents/Outlook Files'],
};
const PST_SCAN = {
  kind: 'pst', accounts: [],
  folders: [{ path: ['Inbox'], role: 'inbox', count: 5, account: null }, { path: ['Workshop Messages'], role: null, count: 3, account: null }],
  total: 8,
};
const TB_SCAN = {
  kind: 'thunderbirdProfile',
  accounts: [{ id: 'Mail/Local Folders', label: 'Local Folders' }, { id: 'ImapMail/imap.work.test', label: 'Work Mail' }],
  folders: [{ path: ['Inbox'], role: 'inbox', count: null, account: 'Mail/Local Folders' }],
  total: null,
};

let scanReply;
let startReply;
let discoverReply;
let cacheReply;
const sendImpl = (cmd, args) => {
  if (cmd === 'get_app_data_dir') return Promise.resolve('/data');
  if (cmd === 'load_mailbox_cache') return cacheReply(args);
  if (cmd === 'mail_import_discover') return discoverReply();
  if (cmd === 'mail_import_scan') return scanReply(args);
  if (cmd === 'mail_import_start') return startReply(args);
  if (cmd === 'mail_import_status') return Promise.resolve({ jobs: [] });
  return Promise.resolve(null);
};
const sendMock = vi.fn(sendImpl);
vi.mock('../../../services/transport', () => ({ send: (...a) => sendMock(...a) }));

const openMock = vi.fn();
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: (...a) => openMock(...a), save: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

const { default: BackupRestore } = await import('../BackupRestore');
const { useMailStore } = await import('../../../stores/mailStore');
const { useSettingsStore } = await import('../../../stores/settingsStore');
await import('../../../services/workflows/bindStoreActions');

const PREMIUM = { hasSubscription: true, status: 'active' };
const OPEN = 'Import from Outlook or Thunderbird';
const calls = (cmd) => sendMock.mock.calls.filter(([c]) => c === cmd).map(([, a]) => a);

beforeEach(() => {
  scanReply = (args) => Promise.resolve(args.sourcePath === PST ? PST_SCAN : TB_SCAN);
  startReply = () => Promise.resolve({ jobId: 'job-1' });
  discoverReply = () => Promise.resolve(DISCOVERED);
  cacheReply = () => Promise.resolve(JSON.stringify({ mailboxes: PLAIN_LIST, fetchedAt: 1 }));
  sendMock.mockClear();
  sendMock.mockImplementation(sendImpl);
  openMock.mockReset();
  window.__TAURI__ = { core: { invoke: vi.fn() } };
  vi.stubGlobal('alert', vi.fn());
  useMailStore.setState({ accounts: [ONE, TWO], activeAccountId: null, exportProgress: null });
  useSettingsStore.setState({ billingProfile: PREMIUM, shareGrant: null });
});

afterEach(() => {
  cleanup();
  delete window.__TAURI__;
  vi.unstubAllGlobals();
});

async function openDialog() {
  render(<BackupRestore onUpgrade={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: OPEN }));
  return screen.findByTestId('mail-import-dialog');
}

async function pickPst(dialog) {
  openMock.mockResolvedValueOnce(PST);
  fireEvent.click(within(dialog).getByTestId('mail-import-pick-outlook'));
  return within(dialog).findByTestId('mail-import-summary');
}

const modeButton = (dialog, mode) => within(dialog).getByTestId(`mail-import-mode-${mode}`);
const startButton = (dialog) => within(dialog).getByTestId('mail-import-start');

describe('the Premium gate', () => {
  it('without Premium shows the row locked, with the price and Upgrade, and opens nothing', () => {
    useSettingsStore.setState({ billingProfile: null });
    const onUpgrade = vi.fn();
    render(<BackupRestore onUpgrade={onUpgrade} />);
    const locked = screen.getByTestId('mail-import-locked');
    expect(within(locked).getByText('Premium Feature')).toBeTruthy();
    expect(within(locked).getByText('PRICE-BLURB')).toBeTruthy();
    expect(locked.textContent).toContain('Outlook');
    expect(screen.queryByRole('button', { name: OPEN })).toBeNull();
    fireEvent.click(within(locked).getByRole('button', { name: 'Upgrade' }));
    expect(onUpgrade).toHaveBeenCalled();
    expect(calls('mail_import_discover')).toEqual([]);
  });

  it('with Premium offers the import', () => {
    render(<BackupRestore onUpgrade={() => {}} />);
    expect(screen.queryByTestId('mail-import-locked')).toBeNull();
    expect(screen.getByRole('button', { name: OPEN })).toBeTruthy();
  });
});

describe('choosing the source', () => {
  it('offers an Outlook file, a Thunderbird profile and what discovery found, and says new Outlook keeps no file', async () => {
    const dialog = await openDialog();
    expect(within(dialog).getByTestId('mail-import-pick-outlook').textContent).toContain('.pst, .ost, .olm');
    expect(within(dialog).getByTestId('mail-import-pick-thunderbird').textContent).toContain('Thunderbird profile folder');
    const note = within(dialog).getByTestId('mail-import-new-outlook').textContent;
    expect(note).toContain('new Outlook');
    expect(note).toContain('.olm');
    const quick = await within(dialog).findAllByTestId('mail-import-candidate');
    expect(quick.map((b) => b.getAttribute('data-path'))).toEqual([PROFILE]);
    expect(quick[0].textContent).toContain('x1y2.default-release');
    expect(calls('mail_import_scan')).toEqual([]);
  });

  it('opens the panels where discovery found Outlook and Thunderbird', async () => {
    const dialog = await openDialog();
    await within(dialog).findAllByTestId('mail-import-candidate');
    openMock.mockResolvedValueOnce(null);
    fireEvent.click(within(dialog).getByTestId('mail-import-pick-outlook'));
    await waitFor(() => expect(openMock).toHaveBeenCalledTimes(1));
    expect(openMock.mock.calls[0][0].defaultPath).toBe('/Users/me/Documents/Outlook Files');
    openMock.mockResolvedValueOnce(null);
    fireEvent.click(within(dialog).getByTestId('mail-import-pick-thunderbird'));
    await waitFor(() => expect(openMock).toHaveBeenCalledTimes(2));
    expect(openMock.mock.calls[1][0]).toMatchObject({ directory: true, defaultPath: '/Users/me/Library/Thunderbird/Profiles' });
    // A cancelled pick scans nothing.
    expect(calls('mail_import_scan')).toEqual([]);
  });

  it('a quick pick the daemon may not read falls back to the folder panel opened there', async () => {
    scanReply = (args) => (args.sourcePath === PROFILE
      ? Promise.reject(new Error(`E_MAIL_IMPORT_ACCESS_DENIED: ${PROFILE}`))
      : Promise.resolve(TB_SCAN));
    const dialog = await openDialog();
    openMock.mockResolvedValueOnce('/picked/profile');
    fireEvent.click((await within(dialog).findAllByTestId('mail-import-candidate'))[0]);
    await waitFor(() => expect(openMock).toHaveBeenCalledTimes(1));
    expect(openMock.mock.calls[0][0]).toMatchObject({ directory: true, defaultPath: PROFILE });
    await within(dialog).findByTestId('mail-import-summary');
    expect(calls('mail_import_scan').map((a) => a.sourcePath)).toEqual([PROFILE, '/picked/profile']);
  });

  it('a scan refused because Outlook holds the file says to close Outlook, and stays on the source step', async () => {
    scanReply = () => Promise.reject(new Error('E_MAIL_IMPORT_LOCKED: Outlook.ost'));
    const dialog = await openDialog();
    openMock.mockResolvedValueOnce(PST);
    fireEvent.click(within(dialog).getByTestId('mail-import-pick-outlook'));
    const error = await within(dialog).findByTestId('mail-import-error');
    expect(error.textContent).toContain('Close Outlook');
    expect(error.textContent).not.toContain('Outlook.ost');
    expect(within(dialog).queryByTestId('mail-import-summary')).toBeNull();
    expect(within(dialog).getByTestId('mail-import-pick-outlook')).toBeTruthy();
  });
});

describe('after the scan', () => {
  it('sums up the source and starts into the existing folders by default, with INBOX for mail with no match', async () => {
    const dialog = await openDialog();
    const summary = await pickPst(dialog);
    expect(summary.textContent).toContain('Outlook data file');
    expect(summary.textContent).toContain('2');
    expect(summary.textContent).toContain('8');
    expect(modeButton(dialog, 'local').getAttribute('aria-pressed')).toBe('true');
    const fallback = await within(dialog).findByTestId('mail-import-fallback');
    await waitFor(() => expect([...fallback.options].map((o) => o.value)).toEqual(['INBOX', 'Archive', 'Work']));
    expect(fallback.value).toBe('INBOX');
    fireEvent.change(fallback, { target: { value: 'Archive' } });
    // One source account: no checklist.
    expect(within(dialog).queryAllByRole('checkbox')).toEqual([]);

    fireEvent.click(startButton(dialog));
    await waitFor(() => expect(calls('mail_import_start')).toHaveLength(1));
    expect(calls('mail_import_start')[0]).toEqual({ sourcePath: PST, accountId: ONE.id, mode: 'local', fallbackMailbox: 'Archive' });
    await waitFor(() => expect(screen.queryByTestId('mail-import-dialog')).toBeNull());
  });

  it('as separate folders asks for no folder and sends none, into the account picked', async () => {
    const dialog = await openDialog();
    await pickPst(dialog);
    pickEmail('mail-import-account', TWO.id);
    fireEvent.click(modeButton(dialog, 'folders'));
    expect(modeButton(dialog, 'folders').getAttribute('aria-pressed')).toBe('true');
    expect(within(dialog).queryByTestId('mail-import-fallback')).toBeNull();
    fireEvent.click(startButton(dialog));
    await waitFor(() => expect(calls('mail_import_start')).toHaveLength(1));
    expect(calls('mail_import_start')[0]).toEqual({ sourcePath: PST, accountId: TWO.id, mode: 'folders' });
  });

  it('defaults the account to the one on screen', async () => {
    useMailStore.setState({ activeAccountId: TWO.id });
    const dialog = await openDialog();
    await pickPst(dialog);
    expect(within(dialog).getByTestId('mail-import-account').getAttribute('data-value')).toBe(TWO.id);
    fireEvent.click(modeButton(dialog, 'folders'));
    fireEvent.click(startButton(dialog));
    await waitFor(() => expect(calls('mail_import_start')).toHaveLength(1));
    expect(calls('mail_import_start')[0].accountId).toBe(TWO.id);
  });

  it('lists the source accounts of a profile with more than one, all ticked, and sends the ones kept', async () => {
    const dialog = await openDialog();
    openMock.mockResolvedValueOnce(PROFILE);
    fireEvent.click(within(dialog).getByTestId('mail-import-pick-thunderbird'));
    const summary = await within(dialog).findByTestId('mail-import-summary');
    expect(summary.textContent).toContain('Thunderbird profile');
    const boxes = within(dialog).getAllByRole('checkbox');
    expect(boxes.map((b) => b.checked)).toEqual([true, true]);
    expect(within(dialog).getByRole('checkbox', { name: 'Work Mail' })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Work Mail' }));
    fireEvent.click(modeButton(dialog, 'folders'));
    fireEvent.click(startButton(dialog));
    await waitFor(() => expect(calls('mail_import_start')).toHaveLength(1));
    expect(calls('mail_import_start')[0]).toEqual({ sourcePath: PROFILE, accountId: ONE.id, mode: 'folders', sourceAccounts: ['Mail/Local Folders'] });
  });

  it('cannot start with no source account ticked', async () => {
    const dialog = await openDialog();
    openMock.mockResolvedValueOnce(PROFILE);
    fireEvent.click(within(dialog).getByTestId('mail-import-pick-thunderbird'));
    await within(dialog).findByTestId('mail-import-summary');
    for (const box of within(dialog).getAllByRole('checkbox')) fireEvent.click(box);
    expect(startButton(dialog).disabled).toBe(true);
  });

  it('a start the daemon refuses keeps the dialog open and says why in catalog words', async () => {
    startReply = () => Promise.reject(new Error('E_MAIL_IMPORT_RUNNING: job-0'));
    const dialog = await openDialog();
    await pickPst(dialog);
    fireEvent.click(startButton(dialog));
    const error = await within(dialog).findByTestId('mail-import-error');
    expect(error.textContent).toContain('already running');
    expect(error.textContent).not.toContain('job-0');
    expect(screen.getByTestId('mail-import-dialog')).toBeTruthy();
  });

  it('into the existing folders, Start waits for the account\'s folder list', async () => {
    const waiting = [];
    const release = () => waiting.splice(0).forEach((resolve) => resolve(JSON.stringify({ mailboxes: PLAIN_LIST, fetchedAt: 1 })));
    cacheReply = () => new Promise((resolve) => { waiting.push(resolve); });
    useMailStore.setState({ activeAccountId: TWO.id });
    const dialog = await openDialog();
    await pickPst(dialog);
    await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
    expect(startButton(dialog).disabled).toBe(true);
    // As separate folders needs no list.
    fireEvent.click(modeButton(dialog, 'folders'));
    expect(startButton(dialog).disabled).toBe(false);
    fireEvent.click(modeButton(dialog, 'local'));
    expect(startButton(dialog).disabled).toBe(true);
    release();
    await waitFor(() => expect(startButton(dialog).disabled).toBe(false));
  });

  it('into the existing folders of an account with no folder list yet, it cannot start and says why', async () => {
    cacheReply = () => Promise.resolve(null);
    useMailStore.setState({ activeAccountId: TWO.id });
    const dialog = await openDialog();
    await pickPst(dialog);
    const why = await within(dialog).findByTestId('mail-import-no-folders');
    expect(why.textContent).toContain('folder list');
    expect(startButton(dialog).disabled).toBe(true);
    fireEvent.click(modeButton(dialog, 'folders'));
    expect(startButton(dialog).disabled).toBe(false);
    expect(within(dialog).queryByTestId('mail-import-no-folders')).toBeNull();
  });

  it('cancel closes the dialog and starts nothing', async () => {
    const dialog = await openDialog();
    await pickPst(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByTestId('mail-import-dialog')).toBeNull());
    expect(calls('mail_import_start')).toEqual([]);
  });
});
