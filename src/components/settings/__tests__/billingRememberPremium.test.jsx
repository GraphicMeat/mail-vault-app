// @vitest-environment jsdom

/**
 * Settings → Billing: after signing out of Premium, the address that held the
 * subscription is the one offered to sign back in, not the first account.
 *
 * lucide-react is deliberately NOT mocked (see billingPremiumDrop.test.jsx).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';

vi.mock('../../../services/api', () => ({ sendNotification: vi.fn().mockResolvedValue(undefined) }));

const FIRST = 'first@mock.test';
const PAID = 'paid@mock.test';

const PREMIUM = {
  customerId: 'cus_paid', customerEmail: PAID, hasSubscription: true, status: 'active',
  interval: 'year', premiumAccess: true, clientAccessGranted: true,
};

vi.mock('../../../services/billingApi', () => ({
  fetchSubscriptionStatus: vi.fn(),
  signinStart: vi.fn(),
  signinVerify: vi.fn(),
  fetchPricing: vi.fn().mockResolvedValue({ currency: 'eur', plans: [] }),
  createPortalSession: vi.fn(),
  unregisterBillingClient: vi.fn().mockResolvedValue({}),
  openInBrowser: vi.fn(),
  getClientInfo: vi.fn().mockResolvedValue({ clientId: 'c1', clientName: 'Test Mac', platform: 'macos', appVersion: '2.10.3', osVersion: '15.0' }),
  isBillingRateLimited: () => false,
  getBillingRateLimitedUntil: () => 0,
  BillingRateLimitError: class BillingRateLimitError extends Error {},
}));

const { fetchSubscriptionStatus } = await import('../../../services/billingApi');
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { setLocale, t } = await import('../../../i18n/index.js');
const { BillingSettings } = await import('../BillingSettings');

const selector = () => screen.getByRole('combobox', { name: t('account.emailAddress') });

beforeEach(async () => {
  await useSettingsStore.persist.rehydrate();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
  await setLocale('en');
  useMailStore.setState({ accounts: [{ id: 'a1', email: FIRST }, { id: 'a2', email: PAID }] });
  fetchSubscriptionStatus.mockReset();
  fetchSubscriptionStatus.mockResolvedValue(PREMIUM);
});
afterEach(cleanup);

describe('settings store: last Premium address', () => {
  it('remembers the address once it holds a subscription, in either order', () => {
    const s = useSettingsStore.getState();
    s.setBillingProfile(PREMIUM);
    s.setBillingEmail(PAID);
    expect(useSettingsStore.getState().billingLastPremiumEmail).toBe(PAID);

    useSettingsStore.setState(useSettingsStore.getInitialState(), true);
    useSettingsStore.getState().setBillingEmail(PAID);
    useSettingsStore.getState().setBillingProfile(PREMIUM);
    expect(useSettingsStore.getState().billingLastPremiumEmail).toBe(PAID);
  });

  it('keeps it through sign-out', () => {
    const s = useSettingsStore.getState();
    s.setBillingEmail(PAID);
    s.setBillingProfile(PREMIUM);
    s.clearBillingProfile();
    expect(useSettingsStore.getState().billingEmail).toBe('');
    expect(useSettingsStore.getState().billingLastPremiumEmail).toBe(PAID);
  });

  it('a free address never replaces it', () => {
    const s = useSettingsStore.getState();
    s.setBillingEmail(PAID);
    s.setBillingProfile(PREMIUM);
    s.clearBillingProfile();
    s.setBillingEmail(FIRST);
    s.setBillingProfile({ hasSubscription: false, premiumAccess: false });
    expect(useSettingsStore.getState().billingLastPremiumEmail).toBe(PAID);
  });
});

describe('Billing tab: suggests the last Premium address', () => {
  it('after sign-out, the picker holds the Premium address, not the first account', async () => {
    useSettingsStore.getState().setBillingEmail(PAID);
    useSettingsStore.getState().setBillingProfile(PREMIUM);
    render(<BillingSettings />);
    fireEvent.click(await screen.findByText(t('settings.billing.signOutPremiumDevice')));
    fireEvent.click(await screen.findByRole('button', { name: 'Sign Out' }));
    await waitFor(() => expect(useSettingsStore.getState().billingEmail).toBe(''));
    expect(selector().textContent).toContain(PAID);
    expect(selector().textContent).not.toContain(FIRST);
  });

  it('a signed-out launch picks the remembered Premium address', async () => {
    useSettingsStore.setState({ billingLastPremiumEmail: PAID });
    fetchSubscriptionStatus.mockResolvedValue({ hasSubscription: false, premiumAccess: false });
    render(<BillingSettings />);
    expect(selector().textContent).toContain(PAID);
    expect(selector().textContent).not.toContain(FIRST);
  });
});
