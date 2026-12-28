// @vitest-environment jsdom
// Billing on the phone: the engine holds the website account (preview/billing.js), so a profile has no
// customer id. Billing took that for an old sign-in by address and asked for a code again.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { t } from '../../../i18n/index.js';

const { rpc, shop } = vi.hoisted(() => ({ rpc: vi.fn(), shop: { storeProducts: vi.fn(), storePurchase: vi.fn(), storeRestore: vi.fn() } }));
vi.mock('../../../mobile/transport', async (orig) => ({ ...(await orig()), daemonCall: rpc, listen: () => () => {}, ...shop }));
const opened = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../../services/billingApi', async (orig) => ({ ...(await orig()), openInBrowser: opened }));
vi.mock('../../../services/api', () => ({ sendNotification: vi.fn() }));

const { useSettingsStore, hasPremiumAccess } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');
await import('../../../services/workflows/bindStoreActions');
const { BillingSettings } = await import('../BillingSettings');
const { watchPremium } = await import('../../../preview/billing');

const EMAIL = 'reader@example.test';
const ON = { premium: true, source: 'web', expiresMs: Date.now() + 9e8, web: { email: EMAIL, status: 'active', interval: 'year', cancelAtPeriodEnd: false, currentPeriodEnd: Date.now() + 9e8 } };
const OFF = { premium: false, source: null, expiresMs: null };
let engine;
const PRODUCTS = [
  { id: 'com.mailvault.app.premium.monthly', title: 'M', price: '€7.99', priceMicros: 7_990_000, currency: 'EUR', period: 'P1M' },
  { id: 'com.mailvault.app.premium.yearly', title: 'Y', price: '€59.99', priceMicros: 59_990_000, currency: 'EUR', period: 'P1Y', introOffer: { price: '€0.00', period: 'P2W', paymentMode: 'freeTrial', periodCount: 1 } },
];
const BOUGHT = (over) => ({ premium: true, source: 'apple', expiresMs: Date.now() + 9e8, store: { productId: PRODUCTS[1].id, trial: true, autoRenew: true, ...over } });
beforeEach(() => {
  for (const f of Object.values(shop)) f.mockReset();
  shop.storeProducts.mockResolvedValue(PRODUCTS);
  vi.stubEnv('ARIA_PHONE', 'true');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  engine = OFF;
  rpc.mockReset().mockImplementation(async (method) => {
    if (method === 'mobile.premium.webSignIn.verify') engine = ON;
    if (method === 'mobile.premium.webSignOut') engine = OFF;
    return method === 'mobile.premium.devices' ? { available: false } : engine;
  });
  useMailStore.setState({ accounts: [{ id: 'a1', email: EMAIL }] });
  useSettingsStore.setState({ billingProfile: null, billingEmail: '', billingLastChecked: null, shareGrant: null });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const premium = () => hasPremiumAccess(useSettingsStore.getState().billingProfile);

it('signs in with the mailed code and out again, all through the engine', async () => {
  render(<BillingSettings />);
  fireEvent.click(screen.getByText(t('settings.billing.signPremium')));
  fireEvent.change(await screen.findByLabelText(t('settings.billing.code')), { target: { value: '493817' } });
  fireEvent.submit(screen.getByTestId('billing-code-form'));
  await waitFor(() => expect(premium()).toBe(true));
  expect(screen.queryByText(t('settings.billing.manageNeedsCode'))).toBeNull();
  expect(screen.queryByTestId('billing-code-form')).toBeNull();

  fireEvent.click(screen.getByText(t('settings.billing.signOutPremiumDevice')));
  const buttons = await waitFor(() => {
    const all = screen.getAllByRole('button').filter((b) => b.closest('[role="dialog"],[role="alertdialog"]'));
    expect(all.length).toBeGreaterThan(0);
    return all;
  });
  fireEvent.click(buttons.at(-1));
  await waitFor(() => expect(premium()).toBe(false));
  expect(rpc).toHaveBeenCalledWith('mobile.premium.webSignOut', {});
});

it('sells through the store: its plans and prices, no website price or checkout', async () => {
  render(<BillingSettings />);
  const yearly = await screen.findByTestId('plan-yearly');
  expect(yearly.textContent).toContain('€59.99');
  expect(yearly.textContent).toContain(t('settings.billing.daysFreeThenMonth', { yearlyPlan: 14, yearlyPlan2: '€5.00' }));
  expect(screen.getByTestId('store-terms').textContent).toContain(t('settings.billing.trialThenPrice', { days: 14, price: '€59.99' }));
  expect(screen.queryByTestId('billing-checkout')).toBeNull();
  expect(screen.queryByTestId('billing-plans-unavailable')).toBeNull();
  expect(screen.queryByText(t('settings.billing.starShareUnlock'))).toBeNull();
  expect(screen.queryByText(t('settings.billing.earlyBirdFamilyPricing'))).toBeNull();
  expect(fetch).not.toHaveBeenCalled();

  shop.storePurchase.mockResolvedValue({ status: 'cancelled' });
  fireEvent.click(screen.getByTestId('plan-monthly'));
  expect(screen.getByTestId('store-buy').textContent).toContain(t('mobile.premium.subscribe'));
  fireEvent.click(screen.getByTestId('plan-yearly'));
  expect(screen.getByTestId('store-buy').textContent).toContain(t('settings.billing.startFreeTrial'));
  fireEvent.click(screen.getByTestId('store-buy'));
  await waitFor(() => expect(screen.getByTestId('store-buy').disabled).toBe(false));
  expect(shop.storePurchase).toHaveBeenCalledWith(PRODUCTS[1].id);

  shop.storeRestore.mockResolvedValue([]);
  fireEvent.click(screen.getByTestId('store-restore'));
  expect(await screen.findByText(t('mobile.premium.result.restoreNone'))).toBeTruthy();
});

it('asks the store again when it had no answer', async () => {
  shop.storeProducts.mockRejectedValueOnce({ code: 'UNAVAILABLE' });
  render(<BillingSettings />);
  expect(await screen.findByText(t('mobile.error.UNAVAILABLE'))).toBeTruthy();
  fireEvent.click(screen.getByText(t('common.retry')));
  expect(await screen.findByTestId('plan-yearly')).toBeTruthy();
});

it('a store plan is managed in the store, and a trial cancelled there shows its end', async () => {
  engine = BOUGHT();
  await watchPremium();
  render(<BillingSettings />);
  expect(screen.getByText(t('settings.billing.premiumTrial'))).toBeTruthy();
  expect(screen.getByText(t('mobile.premium.manageHint', { store: 'App Store' }))).toBeTruthy();
  expect(screen.queryByTestId('store-plans')).toBeNull();
  expect(screen.queryByText(t('settings.billing.signPremium'))).toBeNull();

  fireEvent.click(screen.getByText(t('settings.billing.manageSubscription')));
  fireEvent.click(await screen.findByText(t('settings.billing.trialIssuesNo')));
  await waitFor(() => expect(opened).toHaveBeenCalledWith('https://apps.apple.com/account/subscriptions'));
  rpc.mockClear();
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => expect(rpc).toHaveBeenCalledWith('mobile.premium.refresh', { force: true }));

  engine = BOUGHT({ autoRenew: false });
  await act(async () => { await watchPremium(); });
  expect(useSettingsStore.getState().billingProfile).toMatchObject({ status: 'trialing', cancelAtPeriodEnd: true, interval: 'year', store: 'apple' });
  expect(screen.getByText(/^Access until/)).toBeTruthy();
});
