// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccountSettings } from '../AccountSettings';
import { useMailStore } from '../../../stores/mailStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { t } from '../../../i18n';
import '../../../services/workflows/bindStoreActions';

// These account preferences remain real; only disk/network reads are isolated.
vi.mock('../../../services/db', () => ({ getCachedMailboxes: async () => [], saveAccount: async () => {} }));
// Opening Aliases asks the daemon for the account's aliases.
vi.mock('../../../services/aliases', () => ({
  refreshAliases: vi.fn(async () => ({ added: [], suggestions: [], providerStatus: 'unsupported' })),
  addAlias: vi.fn(async () => ({ ok: true })),
  removeAlias: vi.fn(async () => true),
}));

const syncStatus = vi.hoisted(() => vi.fn(async () => ({ status: 'unknown' })));
vi.mock('../../../services/syncService', async orig => ({ ...(await orig()), getSyncStatus: syncStatus }));

const accounts = [
  { id: 'studio', name: 'Studio', email: 'studio@example.test', password: 'saved-password', imapHost: 'imap.example.test' },
  { id: 'personal', name: 'Personal', email: 'personal@example.test', authType: 'oauth2', oauth2Provider: 'google', oauth2ExpiresAt: 1 },
];
const tab = key => screen.getByRole('tab', { name: t(`settings.accounts.section${key}`) });

beforeEach(() => {
  useSettingsStore.setState({ signatures: {}, displayNames: {}, sendAsAddresses: {}, aliases: {}, dismissedAliases: {}, accountColors: {}, accountOrder: [], hiddenAccounts: {} });
  useMailStore.setState({ accounts, activeAccountId: 'studio', activeMailbox: 'INBOX', mailboxes: [], connectionStatus: 'connected', connectionError: null, connectionErrorType: null });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('keeps identity visible while revealing only the chosen category', () => {
  render(<AccountSettings accounts={accounts} />);
  expect(screen.getByRole('heading', { name: 'Studio' })).toBeTruthy();
  expect(screen.getByRole('textbox', { name: t('settings.accounts.displayName') })).toBeTruthy();
  expect(screen.queryByRole('button', { name: t('settings.accounts.changeServer') })).toBeNull();
  fireEvent.click(tab('Connection'));
  expect(screen.getByRole('heading', { name: 'Studio' })).toBeTruthy();
  expect(screen.getByRole('button', { name: t('settings.accounts.changeServer') })).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: t('settings.accounts.displayName') })).toBeNull();
  expect(screen.queryByRole('button', { name: t('settings.accounts.removeAccount2') })).toBeNull();
  fireEvent.click(tab('Advanced'));
  expect(screen.getByRole('button', { name: t('settings.accounts.removeAccount2') })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Account order' })).toBeNull();
});

it('keeps aliases in their own section between Profile and Connection', async () => {
  render(<AccountSettings accounts={accounts} />);
  expect(within(screen.getByRole('tablist', { name: t('settings.accounts.preferences') })).getAllByRole('tab').map(el => el.textContent))
    .toEqual(['Profile', 'Aliases', 'Connection', 'Advanced'].map(key => t(`settings.accounts.section${key}`)));
  // Profile holds the name and signature only.
  expect(screen.queryByTestId('aliases-section')).toBeNull();
  expect(screen.queryByTestId('send-as-input')).toBeNull();
  fireEvent.click(tab('Aliases'));
  expect(screen.getByTestId('aliases-section')).toBeTruthy();
  expect(screen.getByText(t('settings.accounts.aliasesIntro'))).toBeTruthy();
  expect(screen.getAllByTestId('alias-row')[0].getAttribute('data-address')).toBe('studio@example.test');
  expect(screen.queryByRole('textbox', { name: t('settings.accounts.displayName') })).toBeNull();
  await act(async () => {});
});

it('opens Aliases for the account a deep link names', async () => {
  render(<AccountSettings accounts={accounts} initialAccountId="personal" initialSection="aliases" />);
  expect(tab('Aliases').getAttribute('aria-selected')).toBe('true');
  expect(screen.getAllByTestId('alias-row')[0].getAttribute('data-address')).toBe('personal@example.test');
  await act(async () => {});
});

it('uses explicit buttons for signature and account visibility', () => {
  render(<AccountSettings accounts={accounts} />);
  const signature = screen.getByRole('group', { name: t('settings.accounts.enableSignature') });
  fireEvent.click(within(signature).getByRole('button', { name: t('views.tristate.yes') }));
  expect(useSettingsStore.getState().getSignature('studio').enabled).toBe(true);
  expect(within(signature).getByRole('button', { name: t('views.tristate.yes') }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(tab('Advanced'));
  const visibility = screen.getByRole('group', { name: t('settings.accounts.accountVisible') });
  expect(within(visibility).getByRole('button', { name: t('settings.accounts.accountVisible') }).getAttribute('aria-pressed')).toBe('true');
  expect(within(visibility).getByRole('button', { name: t('settings.accounts.accountHidden') }).getAttribute('aria-pressed')).toBe('false');
});

it('opens the requested section and honors a new search destination', () => {
  const { rerender } = render(<AccountSettings accounts={accounts} initialSection="connection" />);
  expect(tab('Connection').getAttribute('aria-selected')).toBe('true');
  rerender(<AccountSettings accounts={accounts} initialSection="advanced" />);
  expect(tab('Advanced').getAttribute('aria-selected')).toBe('true');
});

it('returns to a searched category repeatedly after manual navigation and password recovery', () => {
  function SettingsSearchHost() {
    const [destination, setDestination] = React.useState('profile');
    return <>
      <button onClick={() => setDestination('profile')}>Find signature</button>
      <AccountSettings accounts={accounts} initialSection={destination} onSectionChange={setDestination} />
    </>;
  }
  render(<SettingsSearchHost />);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    fireEvent.click(tab('Advanced'));
    expect(tab('Advanced').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Find signature' }));
    expect(tab('Profile').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('textbox', { name: t('settings.accounts.displayName') })).toBeTruthy();
  }
  act(() => useMailStore.setState({ connectionStatus: 'error', connectionErrorType: 'passwordMissing' }));
  fireEvent.click(screen.getByRole('button', { name: t('settings.accounts.enterPassword') }));
  expect(tab('Connection').getAttribute('aria-selected')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Find signature' }));
  expect(tab('Profile').getAttribute('aria-selected')).toBe('true');
});

it('retains pending identity edits across section and account changes', async () => {
  vi.useFakeTimers();
  const { unmount } = render(<AccountSettings accounts={accounts} />);
  fireEvent.change(screen.getByRole('textbox', { name: t('settings.accounts.displayName') }), { target: { value: 'Studio Team' } });
  fireEvent.click(tab('Connection'));
  fireEvent.click(tab('Profile'));
  expect(screen.getByRole('textbox', { name: t('settings.accounts.displayName') }).value).toBe('Studio Team');
  fireEvent.click(screen.getByRole('button', { name: /Personal personal@example.test/ }));
  expect(useSettingsStore.getState().getDisplayName('studio')).toBe('Studio Team');
  fireEvent.change(screen.getByRole('textbox', { name: t('settings.accounts.displayName') }), { target: { value: 'My Personal Mail' } });
  unmount();
  expect(useSettingsStore.getState().getDisplayName('personal')).toBe('My Personal Mail');
  await act(async () => {});
});

it('provides password recovery for the affected active account without exposing details first', () => {
  useMailStore.setState({ connectionStatus: 'error', connectionErrorType: 'passwordMissing', connectionError: 'Authentication failed on imap.example.test' });
  render(<AccountSettings accounts={accounts} />);
  const status = screen.getByRole('status');
  expect(within(status).getByText(t('settings.accounts.passwordRequired'))).toBeTruthy();
  fireEvent.click(within(status).getByRole('button', { name: t('settings.accounts.enterPassword') }));
  expect(tab('Connection').getAttribute('aria-selected')).toBe('true');
  expect(screen.getByLabelText(t('settings.accounts.newPassword'))).toBeTruthy();
  const details = screen.getByText('Authentication failed on imap.example.test').closest('details');
  expect(details.open).toBe(false);
});

it.each(['connection', 'recovery'])('focuses the password input when opened from %s', entry => {
  if (entry === 'recovery') {
    useMailStore.setState({ connectionStatus: 'error', connectionErrorType: 'passwordMissing' });
  }
  render(<AccountSettings accounts={accounts} initialSection={entry === 'connection' ? 'connection' : 'profile'} />);
  fireEvent.click(screen.getByRole('button', {
    name: t(entry === 'recovery' ? 'settings.accounts.enterPassword' : 'settings.accounts.update'),
    exact: true,
  }));
  expect(document.activeElement).toBe(screen.getByLabelText(t('settings.accounts.newPassword')));
});

it('does not label a different account broken, or OAuth access-token expiry disconnected', () => {
  useMailStore.setState({ connectionStatus: 'error', connectionErrorType: 'passwordMissing', connectionError: 'Authentication failed' });
  render(<AccountSettings accounts={accounts} initialAccountId="personal" initialSection="connection" />);
  expect(screen.queryByText(t('settings.accounts.passwordRequired'))).toBeNull();
  expect(screen.queryByText(t('settings.accounts.tokenExpired'))).toBeNull();
  expect(within(screen.getByRole('status')).getByText(t('settings.accounts.inactiveStatus'))).toBeTruthy();
  act(() => useMailStore.setState({ activeAccountId: 'personal', connectionStatus: 'connected', connectionErrorType: null, connectionError: null }));
  expect(within(screen.getByRole('status')).getByText(t('settings.accounts.connected'))).toBeTruthy();
});

it('distinguishes a disconnected active account from an account that is not open', () => {
  useMailStore.setState({ connectionStatus: 'disconnected' });
  render(<AccountSettings accounts={accounts} />);
  expect(within(screen.getByRole('status')).getByText(t('settings.accounts.disconnected'))).toBeTruthy();
  expect(within(screen.getByRole('status')).queryByText(t('settings.accounts.inactiveStatus'))).toBeNull();
});

it('clears unsubmitted password and destructive confirmation when choosing another account', () => {
  render(<AccountSettings accounts={accounts} initialSection="connection" />);
  fireEvent.click(screen.getByRole('button', { name: t('settings.accounts.update'), exact: true }));
  fireEvent.change(screen.getByLabelText(t('settings.accounts.newPassword')), { target: { value: 'unsubmitted' } });
  fireEvent.click(screen.getByRole('button', { name: /Personal personal@example.test/ }));
  fireEvent.click(screen.getByRole('button', { name: /Studio studio@example.test/ }));
  expect(screen.queryByLabelText(t('settings.accounts.newPassword'))).toBeNull();
  fireEvent.click(tab('Advanced'));
  fireEvent.click(screen.getByRole('button', { name: t('settings.accounts.removeAccount2') }));
  expect(screen.getByText(t('settings.accounts.sureRemoveAccount', { email: 'studio@example.test' }))).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Personal personal@example.test/ }));
  expect(screen.queryByText(t('settings.accounts.sureRemoveAccount', { email: 'personal@example.test' }))).toBeNull();
});

it('overrides the download mode for one account under Advanced', () => {
  useSettingsStore.setState({ fetchMode: 'keepRecent', fetchModes: {} });
  render(<AccountSettings accounts={accounts} />);
  fireEvent.click(tab('Advanced'));
  const modes = screen.getByRole('radiogroup', { name: t('settings.storage.downloadMode') });
  fireEvent.click(within(modes).getByRole('radio', { name: t('settings.storage.modeIndexOnly') }));
  expect(useSettingsStore.getState().fetchModes).toEqual({ studio: 'indexOnly' });
  expect(useSettingsStore.getState().fetchMode).toBe('keepRecent');
});

it('keeps removal confirmation and selected account visible when native removal is Busy', async () => {
  const original = useMailStore.getState().removeAccount;
  const busy = Object.assign(new Error('errors.accountRemovalBusy'), { outcome: 'busy' });
  const removeAccount = vi.fn().mockRejectedValue(busy);
  useMailStore.setState({ removeAccount });
  try {
    render(<AccountSettings accounts={accounts} initialSection="advanced" />);
    fireEvent.click(screen.getByRole('button', { name: t('settings.accounts.removeAccount2') }));
    fireEvent.click(screen.getByRole('button', { name: t('common.remove'), exact: true }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(t('settings.accounts.removeBusy')));
    expect(removeAccount).toHaveBeenCalledWith('studio');
    expect(screen.getByText(t('settings.accounts.sureRemoveAccount', { email: 'studio@example.test' }))).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Studio' })).toBeTruthy();
  } finally {
    useMailStore.setState({ removeAccount: original });
  }
});

it('says removal ends the Google grant for an own-client grant only, with no checkbox to opt out', async () => {
  const own = { id: 'own', name: 'Own', email: 'own@gmail.test', authType: 'oauth2', oauth2Provider: 'google',
    oauth2ClientId: 'own-client.apps.googleusercontent.com', oauth2ExpiresAt: 1 };
  const all = [...accounts, own];
  const original = useMailStore.getState().removeAccount;
  const removeAccount = vi.fn().mockResolvedValue({ billingLogoutWarning: null });
  useMailStore.setState({ accounts: all, removeAccount });
  const line = () => screen.queryByTestId('account-remove-revokes-google');
  try {
    // A Thunderbird-client grant (no stamp: Thunderbird's) gets no line: it is never revoked.
    render(<AccountSettings accounts={all} initialAccountId="personal" initialSection="advanced" />);
    fireEvent.click(screen.getByRole('button', { name: t('settings.accounts.removeAccount2') }));
    expect(screen.getByTestId('account-remove-confirm')).toBeTruthy();
    expect(line()).toBeNull();
    await act(async () => {});
    cleanup();

    render(<AccountSettings accounts={all} initialAccountId="own" initialSection="advanced" />);
    fireEvent.click(screen.getByRole('button', { name: t('settings.accounts.removeAccount2') }));
    expect(line().textContent).toBe(t('settings.accounts.removeEndsGoogleAccess'));
    expect(within(screen.getByTestId('account-remove-confirm')).queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: t('common.remove'), exact: true }));
    // The daemon revokes on a plain removal: nothing to ask for.
    await waitFor(() => expect(removeAccount).toHaveBeenCalledWith('own'));
  } finally {
    useMailStore.setState({ accounts, removeAccount: original });
  }
});

// Opened in the page under its last button, the question was out of sight on a phone.
it('asks about removal in a dialog over the page, and keeps a failure in it', async () => {
  const original = useMailStore.getState().removeAccount;
  useMailStore.setState({ removeAccount: vi.fn().mockRejectedValue({ outcome: 'busy' }) });
  try {
    render(<AccountSettings accounts={accounts} initialAccountId="personal" initialSection="advanced" />);
    const ask = () => fireEvent.click(screen.getByRole('button', { name: t('settings.accounts.removeAccount2') }));
    ask();
    const dialog = screen.getByRole('alertdialog');
    expect(within(dialog).getByTestId('account-remove-confirm').textContent).toContain('personal@');
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.click(within(dialog).getByText(t('common.cancel')));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    ask();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('common.remove'), exact: true })); });
    expect(within(screen.getByRole('alertdialog')).getByRole('alert').textContent).toBe(t('settings.accounts.removeBusy'));
  } finally {
    useMailStore.setState({ removeAccount: original });
  }
});

// Only the open account's connection was known: every other one read "Not currently open", broken or not.
it('says when an account that is not open was last checked, and when it fails', async () => {
  syncStatus.mockResolvedValue({ status: 'Idle', last_sync: 1_800_000_000 });
  render(<AccountSettings accounts={accounts} initialAccountId="personal" />);
  await waitFor(() => expect(screen.getByText(/^Working\. Last checked /)).toBeTruthy());
  act(() => useMailStore.setState({ failingAccounts: { personal: true } }));
  expect(screen.getByText(t('settings.accounts.connectionFailed'))).toBeTruthy();
  expect(screen.getByRole('button', { name: t('common.retry') })).toBeTruthy();
  expect(screen.getByLabelText(t('sidebar.connectionProblem'))).toBeTruthy();
  act(() => useMailStore.setState({ failingAccounts: {} }));
  cleanup();
  syncStatus.mockResolvedValue({ status: 'Error', last_error: 'refused' });
  render(<AccountSettings accounts={accounts} initialAccountId="personal" />);
  await waitFor(() => expect(screen.getByText(t('settings.accounts.connectionFailed'))).toBeTruthy());
});
