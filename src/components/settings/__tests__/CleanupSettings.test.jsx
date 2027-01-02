// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// Keep the real account facade: mocking it as a Zustand store hides this regression.
vi.mock('../../../services/classificationService', () => ({
  getSummary: vi.fn(), getResults: vi.fn(), getStatus: vi.fn(), run: vi.fn(),
}));
vi.mock('../../../services/BulkOperationManager', () => ({
  bulkOperationManager: { start: vi.fn() },
}));
vi.mock('../../../hooks/usePremiumPricing.js', () => ({ usePremiumPriceBlurb: () => '' }));
vi.mock('../../../services/attachmentUtils', () => ({ getRealAttachments: () => [], replaceCidUrls: html => html, hydrateInlineImages: email => email }));
// The preview resolves bodies through the shared resolver (vault, then the
// account's own transport). api.js fixes IS_TAURI at import, so mock there.
vi.mock('../../../services/api', async importOriginal => ({
  ...(await importOriginal()), fetchEmailLight: vi.fn(), graphGetMessage: vi.fn(), graphCacheMime: vi.fn(),
}));
vi.mock('../../../services/db', async importOriginal => ({ ...(await importOriginal()), getLocalEmailLight: vi.fn(), getEmailHeadersByUids: vi.fn() }));
vi.mock('../../email/AttachmentBar', () => ({ AttachmentItem: () => null }));
// db/keychain.js calls transportSend('get_app_data_dir', ..) eagerly at
// module load, before this file's own top-level statements run (its own
// import of CleanupSettings is static) — vi.hoisted keeps mockSend from
// being read out of the temporal dead zone at that point.
const mockSend = vi.hoisted(() => vi.fn());
vi.mock('../../../services/transport', () => ({ send: (...a) => Promise.resolve(mockSend(...a)) }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }) => ({
    getTotalSize: () => count * 60,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 60, size: 60 })),
  }),
}));

import { CleanupView } from '../CleanupSettings';
import { Dialog } from '../../ui/Dialog';
import { useMailStore } from '../../../stores/mailStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import * as classification from '../../../services/classificationService';
import { bulkOperationManager } from '../../../services/BulkOperationManager';
import * as api from '../../../services/api';
import * as db from '../../../services/db';
import '../../../services/workflows/bindStoreActions';

const account = { id: 'cleanup-account', email: 'cleanup@example.test' };
const item = { messageId: '<message-42>', uid: 42, mailbox: 'INBOX', subject: 'Cleanup regression message', from: 'sender@example.test', classification: { category: 'newsletter', action: 'archive', confidence: 0.9 } };
const nativeIdentity = { transport: 'imap', accountId: account.id, mailbox: 'INBOX', uidValidity: 7, originHash: 'origin' };
const header = { uid: 42, accountId: account.id, mailbox: 'INBOX', messageId: '<message-42>', nativeIdentity };
const invoke = vi.fn();
let mailState;
let settingsState;
beforeEach(() => {
  vi.clearAllMocks();
  mailState = useMailStore.getState();
  settingsState = useSettingsStore.getState();
  useMailStore.setState({ accounts: [account], activeAccountId: account.id, activeMailbox: 'INBOX' });
  useSettingsStore.setState({ customCategories: [], billingProfile: { premiumAccess: true, clientAccessGranted: true, hasSubscription: true, status: 'active' } });
  classification.getSummary.mockResolvedValue({ total: 1 });
  classification.getResults.mockResolvedValue([item]);
  classification.getStatus.mockResolvedValue({ status: 'Idle' });
  db.getLocalEmailLight.mockResolvedValue(undefined);
  api.fetchEmailLight.mockResolvedValue({ uid: 42, subject: item.subject, textBody: 'Fetched preview body' });
  db.getEmailHeadersByUids.mockResolvedValue([header]);
  bulkOperationManager.start.mockResolvedValue(undefined);
  mockSend.mockImplementation(async command => {
    if (command === 'maildir_read_light') return null;
    // Task 5.4a: imap_get_email_light now routes through send() (daemon RPC,
    // its Tauri twin is deleted), not a raw invoke() call.
    if (command === 'imap_get_email_light') return { email: { subject: item.subject, textBody: 'Fetched preview body' } };
  });
  vi.stubGlobal('__TAURI__', { core: { invoke } });
});
afterEach(() => {
  cleanup();
  useMailStore.setState(mailState, true);
  useSettingsStore.setState(settingsState, true);
  vi.unstubAllGlobals();
});

// Its own overlay was no layer of the Settings dialog: Escape closed all of Settings.
it('Escape on the bulk question closes the question only', async () => {
  const onClose = vi.fn();
  render(<Dialog open onClose={onClose} aria-label="Settings"><CleanupView /></Dialog>);
  await screen.findByText(item.subject);
  fireEvent.click(screen.getByText(/^Select All/));
  fireEvent.click(await screen.findByText(/^Save and delete from server \(1\)/));
  const question = await screen.findByRole('alertdialog');
  expect(question.textContent).toContain('Save emails and delete them from the server?');
  expect(question.contains(document.activeElement)).toBe(true);
  fireEvent.keyDown(document.activeElement, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(onClose).not.toHaveBeenCalled();
  expect(bulkOperationManager.start).not.toHaveBeenCalled();
});

describe('Cleanup account reads', () => {
  it('falls back from local storage to IMAP when a result is opened', async () => {
    render(<CleanupView />);
    const row = await screen.findByText(item.subject);
    // Imperative reads must see the latest account, even after the row rendered.
    const updatedAccount = { ...account, username: 'updated-login' };
    useMailStore.setState({ accounts: [updatedAccount] });
    fireEvent.click(row);
    expect(await screen.findByText('Fetched preview body')).toBeTruthy();
    expect(db.getLocalEmailLight).toHaveBeenCalledWith(account.id, 'INBOX', 42);
    expect(api.fetchEmailLight).toHaveBeenCalledWith(updatedAccount, 42, 'INBOX', account.id, { intent: 'export' });
  });

  // The daemon sends an OAuth account's own token, refreshed when due
  // (src-daemon/src/oauth_tokens.rs): the preview asks with the account as
  // the store has it and still shows the body of an uncached message.
  it('fetches an uncached OAuth preview with the stored account, the daemon minding its token', async () => {
    const oauth = { ...account, authType: 'oauth2', oauth2RefreshToken: 'refresh', oauth2AccessToken: 'stale-token' };
    useMailStore.setState({ accounts: [oauth] });
    const fetchAs = async acct => {
      if (acct.id !== oauth.id) throw new Error('wrong account');
      return { uid: 42, subject: item.subject, html: '<p>OAuth preview body</p>' };
    };
    api.fetchEmailLight.mockImplementation(fetchAs);
    mockSend.mockImplementation(async (command, args) => {
      if (command === 'imap_get_email_light') return { email: await fetchAs(args.account) };
      return null;
    });
    const { container } = render(<CleanupView />);
    fireEvent.click(await screen.findByText(item.subject));
    await waitFor(() => expect(container.querySelector('iframe')?.srcdoc).toContain('OAuth preview body'));
  });

  it('says why a preview body could not be loaded instead of rendering nothing', async () => {
    api.fetchEmailLight.mockRejectedValue(new Error('connection reset'));
    mockSend.mockImplementation(async command => {
      if (command === 'imap_get_email_light') throw new Error('connection reset');
      return null;
    });
    render(<CleanupView />);
    fireEvent.click(await screen.findByText(item.subject));
    expect(await screen.findByText(/connection reset/)).toBeTruthy();
  });


  it('preserves a preview while inactive and leaves Escape to the mail view', async () => {
    const onDetailChange = vi.fn();
    const { rerender } = render(<CleanupView accountId={account.id} onDetailChange={onDetailChange} />);
    fireEvent.click(await screen.findByText(item.subject));
    const body = await screen.findByText('Fetched preview body');
    expect(onDetailChange).toHaveBeenLastCalledWith(true);
    rerender(<CleanupView accountId={account.id} onDetailChange={onDetailChange} active={false} />);
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => document.body.dispatchEvent(escape));
    expect(escape.defaultPrevented).toBe(false);
    expect(screen.getByText('Fetched preview body')).toBe(body);
    expect(onDetailChange).toHaveBeenLastCalledWith(true);
    rerender(<CleanupView accountId={account.id} onDetailChange={onDetailChange} active />);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByText('Fetched preview body')).toBeNull();
    expect(onDetailChange).toHaveBeenLastCalledWith(false);
  });

  // Cleanup is for clearing the server: Archive keeps a verified local copy
  // and then deletes the server one, so the message leaves the list.
  it.each([
    ['Save and delete from server', 'archive_and_delete', '1 email will be saved to your vault, then deleted from the server.', 'Downloading…', 'Save emails and delete them from the server?'],
    ['Delete', 'delete', '1 email will be permanently deleted from the server.', 'Deleting…', 'Delete emails?'],
  ])('confirms and starts a selected %s operation', async (action, type, says, phase, title) => {
    render(<CleanupView />);
    await screen.findByText(item.subject);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: `${action} (1)` }));
    const confirmation = screen.getByRole('alertdialog', { name: title });
    expect(within(confirmation).getByText(says)).toBeTruthy();
    fireEvent.click(within(confirmation).getByRole('button', { name: action, exact: true }));
    await waitFor(() => expect(bulkOperationManager.start).toHaveBeenCalledWith({
      type,
      scope: {
        accountId: account.id, mailbox: 'INBOX', spans: false, keys: [42],
        targetHints: [expect.objectContaining({ accountId: account.id, mailbox: 'INBOX', uid: 42, messageId: '<message-42>', nativeIdentity: expect.objectContaining({ uidValidity: 7 }) })],
      },
      onProgress: expect.any(Function),
    }));
    expect(screen.getByText(phase)).toBeTruthy();
  });

  const archiveSelected = async () => {
    render(<CleanupView />);
    await screen.findByText(item.subject);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Save and delete from server (1)' }));
    const confirmation = screen.getByRole('alertdialog', { name: 'Save emails and delete them from the server?' });
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Save and delete from server', exact: true }));
  };

  // All Inboxes is no folder of the account: nothing was ever listed ("No emails in UNIFIED are sorted yet").
  it('lists the Inbox and acts on it while All Inboxes is open', async () => {
    useMailStore.setState({ activeMailbox: 'UNIFIED', unifiedInbox: true, unifiedFolder: 'INBOX' });
    await archiveSelected();
    await waitFor(() => expect(bulkOperationManager.start).toHaveBeenCalledWith(
      expect.objectContaining({ scope: expect.objectContaining({ mailbox: 'INBOX', keys: [42] }) })));
  });

  const uncertain = 'Message identity is uncertain. Refresh the folder before trying again.';

  // The daemon refuses a uid it cannot tie to a message, and a folder the server
  // rebuilt can hold another message under the uid Cleanup remembers.
  it('starts nothing for a uid that now holds another message, and says so', async () => {
    db.getEmailHeadersByUids.mockResolvedValue([{ ...header, messageId: '<someone-else>' }]);
    await archiveSelected();
    expect((await screen.findByRole('alert')).textContent).toBe(uncertain);
    expect(bulkOperationManager.start).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save and delete from server (1)' })).toBeTruthy();
  });

  it('says why a run was refused, and keeps the selection for another try', async () => {
    bulkOperationManager.start.mockImplementation(async ({ onProgress }) =>
      onProgress({ status: 'error', total: 1, completed: 0, lastError: 'errors.bulkIdentityUncertain' }));
    await archiveSelected();
    expect((await screen.findByRole('alert')).textContent).toBe(uncertain);
    expect(screen.getByRole('button', { name: 'Save and delete from server (1)' })).toBeTruthy();
  });
});

it('says what the server kept, and leaves it picked', async () => {
  bulkOperationManager.start.mockImplementation(async ({ onProgress }) =>
    onProgress({ status: 'complete', total: 1, completed: 0, errors: 1 }));
  render(<CleanupView />);
  await screen.findByText(item.subject);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Delete (1)' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete', exact: true }));
  expect((await screen.findByRole('alert')).textContent).toBe('1 email could not be removed from the server and was left there.');
  expect(await screen.findByRole('button', { name: 'Delete (1)' })).toBeTruthy();
});

it('says an archived copy that failed its check kept the email on the server', async () => {
  // The worker counts no error for it.
  bulkOperationManager.start.mockImplementation(async ({ onProgress }) =>
    onProgress({ status: 'complete', total: 1, completed: 0, errors: 0, result: { removed: 0, keptNotArchived: 1 } }));
  render(<CleanupView />);
  await screen.findByText(item.subject);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Save and delete from server (1)' }));
  const confirm = screen.queryByRole('alertdialog');
  if (confirm) fireEvent.click(within(confirm).getAllByRole('button').at(-1));
  expect((await screen.findByRole('alert')).textContent).toContain('kept on the server because it could not be verified in your vault');
  expect(await screen.findByRole('button', { name: 'Save and delete from server (1)' })).toBeTruthy();
});

describe('Cleanup with nothing to show', () => {
  it('says so and offers to sort, instead of three zeros', async () => {
    classification.getSummary.mockResolvedValue({ total: 3 });
    classification.getResults.mockResolvedValue([{ ...item, mailbox: 'Archive' }]);
    render(<CleanupView />);
    expect(await screen.findByTestId('cleanup-empty')).toBeTruthy();
    expect(screen.queryByTestId('cleanup-summary')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sort emails now' }));
    expect(classification.run).toHaveBeenCalledWith(account.id);
  });

  it('says when the sorted emails could not be read', async () => {
    classification.getSummary.mockRejectedValue(new Error('daemon away'));
    classification.getResults.mockRejectedValue(new Error('daemon away'));
    render(<CleanupView />);
    expect((await screen.findByRole('alert')).textContent).toContain('daemon away');
  });

  it('names what its archive does to the server copy', async () => {
    render(<CleanupView />);
    fireEvent.click((await screen.findAllByRole('checkbox'))[0]);
    expect(screen.getByRole('button', { name: 'Save and delete from server (1)' })).toBeTruthy();
  });
});
