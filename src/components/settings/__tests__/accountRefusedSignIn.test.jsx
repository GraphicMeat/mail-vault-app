// @vitest-environment jsdom
// A mail server that refuses the sign-in needs a password or a new sign-in. Settings said "Mail could
// not connect" with Retry, which cannot help, and never the reason for an account that is not open.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AccountSettings } from '../AccountSettings';
import { useMailStore } from '../../../stores/mailStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { t } from '../../../i18n';
import '../../../services/workflows/bindStoreActions';

vi.mock('../../../services/db', () => ({
  getCachedMailboxes: async () => [], saveAccount: async () => {}, patchAccount: async () => {}, accountExpectedContext: () => ({}),
}));

const PASSWORD = { id: 'p', name: 'Studio', email: 'studio@example.com', authType: 'password', imapHost: 'imap.example.com' };
const OAUTH = { id: 'o', name: 'Post', email: 'post@example.com', authType: 'oauth2', oauth2Provider: 'google' };
const button = name => screen.queryByRole('button', { name });
const OK = { connectionStatus: 'connected', connectionError: null, connectionErrorType: null, connectionErrorCode: null, failingAccounts: {} };

beforeEach(() => {
  useSettingsStore.setState({ signatures: {}, displayNames: {}, accountColors: {}, accountOrder: [], hiddenAccounts: {} });
  useMailStore.setState({ accounts: [PASSWORD, OAUTH], activeAccountId: 'p', activeMailbox: 'INBOX', mailboxes: [], ...OK });
});
afterEach(() => { cleanup(); useMailStore.setState(OK); });
const show = id => render(<AccountSettings accounts={[PASSWORD, OAUTH]} initialAccountId={id} />);

it('asks the open account for its password', () => {
  useMailStore.setState({ connectionStatus: 'error', connectionErrorType: 'serverError', connectionErrorCode: 'auth' });
  show('p');
  expect(button(t('settings.accounts.enterPassword'))).toBeTruthy();
  expect(button(t('common.retry'))).toBeNull();
});

it.each([['oauthExpired', null], ['serverError', 'auth']])('asks another account to sign in again (%s)', (type, code) => {
  useMailStore.setState({ failingAccounts: { o: { type, code, message: 'why' } } });
  show('o');
  expect(screen.getByText(t('settings.accounts.reconnectRequired'))).toBeTruthy();
  expect(button(t('common.retry'))).toBeNull();
});

it('names the reason of an account that is not open', () => {
  useMailStore.setState({ failingAccounts: { o: { type: 'timeout', code: null, message: 'why' } } });
  show('o');
  expect(screen.getByText(t('sidebar.timedOut'))).toBeTruthy();
  expect(button(t('common.retry'))).toBeTruthy();
});
