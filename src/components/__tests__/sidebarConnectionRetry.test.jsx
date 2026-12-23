// @vitest-environment jsdom
//
// Retry on the connection notice hides it for as long as the attempt runs.
// A failure brings it straight back (the 3s gate already passed: the status
// never left `error`); a success keeps it gone. jsdom never finishes a framer
// exit animation, so exits here finish at once; the double click the exit
// window allows is covered in SidebarNavigation.test.jsx with the real one.

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Sidebar } from '../Sidebar';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { t } from '../../i18n';
import '../../services/workflows/bindStoreActions';

vi.mock('framer-motion', async importOriginal => ({
  ...await importOriginal(),
  AnimatePresence: ({ children }) => children,
}));
vi.mock('../../services/db', async importOriginal => ({
  ...await importOriginal(),
  getVaultUidSets: async () => ({ saved: new Set(), archived: new Set() }),
  readLocalEmailIndex: async () => [],
}));

const { activateAccount: realActivate, refreshAllAccounts: realRefreshAll } = useMailStore.getState();
let settle;
const pending = () => new Promise((resolve, reject) => { settle = { resolve, reject }; });
const activateAccount = vi.fn(pending);
const refreshAllAccounts = vi.fn(pending);

beforeEach(() => {
  activateAccount.mockClear();
  refreshAllAccounts.mockClear();
  useSettingsStore.setState({
    sidebarCollapsed: false, sidebarStyle: 'list', sidebarAccounts: 'list', sidebarFolders: 'shared', hiddenAccounts: {}, accountOrder: [],
    backupGlobalEnabled: false, billingProfile: null, transferHoverEnabled: false,
  });
  useMailStore.setState({
    accounts: [{ id: 'studio', name: 'Studio', email: 'studio@example.com', authType: 'password' }],
    activeAccountId: 'studio', activeMailbox: 'INBOX', unifiedInbox: false,
    mailboxes: [{ name: 'INBOX', path: 'INBOX' }], emails: [], localEmails: [],
    connectionStatus: 'error', connectionErrorType: 'serverError', connectionError: 'Connection failed',
    suspectEmptyServerData: null, activateAccount, refreshAllAccounts,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useMailStore.setState({ activateAccount: realActivate, refreshAllAccounts: realRefreshAll });
});

const details = () => screen.queryByRole('button', { name: t('sidebar.details') });

const unified = { unifiedInbox: true, activeMailbox: 'UNIFIED', unifiedFolder: 'INBOX' };

function clickRetry() {
  vi.useFakeTimers();
  render(<Sidebar />);
  act(() => vi.advanceTimersByTime(3000));
  fireEvent.click(screen.getByRole('button', { name: t('common.retry') }));
  expect(activateAccount.mock.calls.length + refreshAllAccounts.mock.calls.length).toBe(1);
}

describe('connection notice Retry', () => {
  it.each([
    ['an account folder', {}],
    ['All Inboxes', unified],
  ])('hides the notice while Retry runs in %s and brings it straight back on failure', async (_view, state) => {
    useMailStore.setState(state);
    clickRetry();
    expect(details()).toBeNull();
    act(() => vi.advanceTimersByTime(10_000));
    expect(details()).toBeNull();
    await act(async () => settle.resolve());
    expect(details()).not.toBeNull();
  });

  it('asks the server again for the view on screen instead of repainting a saved copy', async () => {
    clickRetry();
    expect(activateAccount).toHaveBeenCalledWith('studio', 'INBOX', { _backgroundRefresh: true });
    await act(async () => settle.resolve());
  });

  // activateAccount(id, 'UNIFIED') synced a folder named UNIFIED and never
  // cleared the status; All Inboxes refreshes that one account instead.
  it('reconnects that account in All Inboxes without leaving the view', async () => {
    useMailStore.setState(unified);
    clickRetry();
    expect(activateAccount).not.toHaveBeenCalled();
    expect(refreshAllAccounts).toHaveBeenCalledWith({ accountId: 'studio' });
    await act(async () => {
      useMailStore.setState({ connectionStatus: 'connected', connectionError: null, connectionErrorType: null });
      settle.resolve();
    });
    expect(details()).toBeNull();
  });

  it('brings the notice back when the retry throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    clickRetry();
    await act(async () => settle.reject(new Error('boom')));
    expect(details()).not.toBeNull();
    warn.mockRestore();
  });

  it('keeps the notice gone once the retry connects', async () => {
    clickRetry();
    await act(async () => {
      useMailStore.setState({ connectionStatus: 'connected', connectionError: null, connectionErrorType: null });
      settle.resolve();
    });
    expect(details()).toBeNull();
    act(() => vi.advanceTimersByTime(10_000));
    expect(details()).toBeNull();
  });
});

// The open drawer makes everything outside it inert. Change server is drawn by App: it opened over
// the drawer and every tap went through it to the rows underneath.
it('closes the drawer as Change server opens', () => {
  vi.useFakeTimers();
  const onDismissDrawer = vi.fn();
  render(<Sidebar onDismissDrawer={onDismissDrawer} />);
  act(() => vi.advanceTimersByTime(3000));
  fireEvent.click(details());
  expect(onDismissDrawer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: t('sidebar.changeServer') }));
  expect(useSettingsStore.getState().changeServerAccountId).toBe('studio');
  expect(onDismissDrawer).toHaveBeenCalledOnce();
  useSettingsStore.getState().closeChangeServer();
});
