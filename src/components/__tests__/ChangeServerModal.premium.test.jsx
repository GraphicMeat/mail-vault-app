// @vitest-environment jsdom
// Change server is Premium. An upload that is already running can always be reopened.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const { resolveEmailSettings } = vi.hoisted(() => ({ resolveEmailSettings: vi.fn(async () => null) }));
vi.mock('../../services/api.js', async (importOriginal) => ({ ...(await importOriginal()), resolveEmailSettings }));

import ChangeServerModal from '../ChangeServerModal';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { t } from '../../i18n';

const ACCOUNT = { id: 'a1', email: 'me@example.org', authType: 'password', imapHost: 'mail.example.org', smtpHost: 'mail.example.org' };
const PREMIUM = { hasSubscription: true, premiumAccess: true, status: 'active' };
const form = () => screen.queryByLabelText(t('changeServer.imapHost'));
const upsell = () => screen.queryByTestId('change-server-upsell');

beforeEach(() => {
  resolveEmailSettings.mockClear();
  useMailStore.setState({ accounts: [ACCOUNT] });
  useSettingsStore.setState({ changeServerAccountId: 'a1', activeRestore: null, billingProfile: null });
});
afterEach(() => { cleanup(); useSettingsStore.setState({ changeServerAccountId: null, activeRestore: null, billingProfile: null }); });

it('without Premium it says so, looks nothing up, and Upgrade closes it and opens Billing', () => {
  const onUpgrade = vi.fn();
  render(<ChangeServerModal onUpgrade={onUpgrade} />);
  expect(form()).toBeNull();
  expect(upsell().textContent).toContain(t('premium.serverChange.blurb'));
  expect(resolveEmailSettings).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: t('common.upgrade') }));
  expect(onUpgrade).toHaveBeenCalledTimes(1);
  expect(useSettingsStore.getState().changeServerAccountId).toBeNull();
});

it('with Premium the form opens, also when the plan starts while the note is up, and stays when it ends', async () => {
  render(<ChangeServerModal />);
  expect(upsell()).not.toBeNull();
  await act(async () => useSettingsStore.setState({ billingProfile: PREMIUM }));
  expect(form()).not.toBeNull();
  await act(async () => useSettingsStore.setState({ billingProfile: null }));
  expect(form()).not.toBeNull();
  await act(async () => useSettingsStore.setState({ changeServerAccountId: null }));
  await act(async () => useSettingsStore.setState({ changeServerAccountId: 'a1' }));
  expect(upsell()).not.toBeNull();
});

it('a running upload reopens without Premium', async () => {
  useSettingsStore.setState({ activeRestore: { account_id: 'a1', status: 'running', uploaded_emails: 1, skipped_emails: 0, failed_emails: 0 } });
  render(<ChangeServerModal />);
  await act(async () => {});
  expect(upsell()).toBeNull();
  expect(screen.getByRole('button', { name: t('common.cancel') })).toBeTruthy();
});

it('never opens for an account that signs in through its provider', () => {
  useMailStore.setState({ accounts: [{ ...ACCOUNT, authType: 'oauth2' }] });
  render(<ChangeServerModal />);
  expect(screen.queryByRole('dialog')).toBeNull();
});
