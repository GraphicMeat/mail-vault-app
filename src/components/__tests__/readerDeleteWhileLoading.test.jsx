// @vitest-environment jsdom

// The Delete key while the body is still on its way. The reader owns the key
// (useDeleteShortcut), so one it declines does nothing at all: the press was
// lost for as long as the server took to send the body.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../../services/workflows/bindStoreActions';

const { useMailStore } = await import('../../stores/mailStore');
const { useSettingsStore } = await import('../../stores/settingsStore');
const { EmailViewer } = await import('../EmailViewer');

const row = {
  uid: 7, source: 'server', subject: 'Slow one', messageId: '<m7@x>', flags: [],
  from: { name: 'Nell', address: 'nell@example.test' }, to: [], date: '2026-10-01T10:00:00Z',
};
const pressDelete = () => act(async () => {
  window.dispatchEvent(new Event('mail:delete-message', { cancelable: true }));
});

let deleteEmailFromServer;
beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  deleteEmailFromServer = vi.fn().mockResolvedValue(undefined);
  useSettingsStore.setState({ confirmBeforeDelete: true });
  useMailStore.setState({
    accounts: [{ id: 'acct-1', email: 'me@example.test' }], activeAccountId: 'acct-1', activeMailbox: 'INBOX', mailboxScope: null,
    emails: [row], sortedEmails: [row], selectedThread: null, selectedEmail: null, selectedEmailId: 'acct-1:INBOX:7',
    loadingEmail: true, savedEmailIds: new Set(), archivedEmailIds: new Set(), deleteEmailFromServer,
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('asks, and deletes the message that is loading', async () => {
  render(<EmailViewer />);
  expect(screen.getByTestId('email-viewer-loading')).toBeTruthy();
  await pressDelete();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });
  expect(deleteEmailFromServer).toHaveBeenCalledWith(7, expect.objectContaining({ accountId: 'acct-1', mailboxOverride: 'INBOX' }));
});

it('deletes at once when the setting asks nothing', async () => {
  useSettingsStore.setState({ confirmBeforeDelete: false });
  render(<EmailViewer />);
  await pressDelete();
  expect(deleteEmailFromServer).toHaveBeenCalledTimes(1);
});

it('deletes everywhere, by its row alone, when Delete is set to', async () => {
  const purgeSelectedEverywhere = vi.fn(async () => { purged = useMailStore.getState().selectedEmailSnapshots; });
  let purged;
  const { purgeSelectedEverywhere: real } = useMailStore.getState();
  useMailStore.setState({ purgeSelectedEverywhere });
  useSettingsStore.setState({ deleteAction: 'everywhere', confirmDeleteEverywhere: false });
  try {
    render(<EmailViewer />);
    await pressDelete();
    expect(purgeSelectedEverywhere).toHaveBeenCalledTimes(1);
    expect(deleteEmailFromServer).not.toHaveBeenCalled();
    // The daemon proves the copies from what the row says.
    const [snapshot] = [...purged.values()];
    expect(snapshot).toMatchObject({ uid: 7, messageId: '<m7@x>' });
    expect(purgeSelectedEverywhere.mock.calls[0][0].scope).toBeTruthy();
  } finally {
    useMailStore.setState({ purgeSelectedEverywhere: real });
    useSettingsStore.setState({ deleteAction: 'trash', confirmDeleteEverywhere: true });
  }
});

it('keeps the same confirmation when the body arrives under it', async () => {
  render(<EmailViewer />);
  await pressDelete();
  const button = screen.getByRole('button', { name: 'Delete' });
  await act(async () => { useMailStore.setState({ selectedEmail: { ...row, text: 'Body', attachments: [] }, loadingEmail: false }); });
  expect(button.isConnected).toBe(true);
});

it('says the message is loading, never that it is empty, when there is no preview to show', () => {
  useMailStore.setState({ selectedEmail: { ...row, text: '', _bodyLoading: true }, loadingEmail: false });
  render(<EmailViewer />);
  expect(screen.getByTestId('email-body-loading').textContent).toBe('Loading message…');
  expect(document.body.textContent).not.toContain('No content');
});
