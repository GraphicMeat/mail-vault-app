// @vitest-environment jsdom
// Settings > Billing around a checkout in the browser: what is promised before it, and how the plan gets here after.
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';
vi.mock('../../../services/api', () => ({ sendNotification: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../services/checkout', () => ({ startCheckout: vi.fn().mockResolvedValue({ ok: true }) }));
const plans = (e) => ({ currency: 'usd', plans: [
  { planId: 'monthly', interval: 'month', amount: 400, formattedAmount: '$4', trialDays: 0, trialEligible: e },
  { planId: 'yearly', interval: 'year', amount: 2500, formattedAmount: '$25', monthlyEquivalent: '$2', trialDays: 14, trialEligible: e, ...(e ? { trialForNew: true } : {}) }] });
const { useSettingsStore } = await import('../../../stores/settingsStore');
const { useMailStore } = await import('../../../stores/mailStore');
const { setLocale, t } = await import('../../../i18n/index.js');
const { BillingSettings } = await import('../BillingSettings');
const { startCheckout } = await import('../../../services/checkout');
let asked;
beforeEach(async () => {
  await useSettingsStore.persist.rehydrate(); useSettingsStore.setState(useSettingsStore.getInitialState(), true); await setLocale('en');
  useMailStore.setState({ accounts: [{ id: 'a1', email: 'lapsed@example.com' }] });
  asked = [];
  vi.stubGlobal('fetch', vi.fn(async (u) => { const url = new URL(u); asked.push(url.pathname + url.search);
    const json = (b) => new Response(JSON.stringify(b), { status: 200 });
    if (url.pathname.endsWith('/pricing')) return json(plans(url.searchParams.get('customerId') !== 'cus_old')); // as website/api/server.js
    if (url.pathname.endsWith('/signin/verify')) return json({ customerId: 'cus_old' });
    if (url.pathname.endsWith('/subscription-status')) return json({ customerId: 'cus_old', customerEmail: 'lapsed@example.com', hasSubscription: true, status: 'canceled', premiumAccess: false, clientAccessGranted: false });
    return json({ ok: true }); }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const tick = () => act(async () => { await new Promise((r) => { setTimeout(r, 50); }); });

it('after a checkout was opened it says how a paid plan gets here, and still does when Billing opens again', async () => {
  const { unmount } = render(<BillingSettings />);
  const cta = await screen.findByTestId('billing-checkout');
  await waitFor(() => expect(cta.disabled).toBe(false));
  expect(screen.queryByText(t('settings.billing.paidSignIn'))).toBeNull();
  fireEvent.click(cta);
  await screen.findByText(t('settings.billing.paidSignIn'));
  expect(asked.some((u) => u.includes('/signin/start'))).toBe(false); // looking at the page mails nobody
  unmount();
  useSettingsStore.getState().noteCheckoutOpened();
  render(<BillingSettings />);
  await screen.findByText(t('settings.billing.paidSignIn'));
});

it('promises the trial to nobody unknown, and offers none once a customer who had it signed in', async () => {
  render(<BillingSettings />);
  const cta = await screen.findByTestId('billing-checkout');
  expect(cta.textContent).not.toContain(t('settings.billing.startFreeTrial'));
  expect(screen.getAllByText(t('settings.billing.trialNewCustomers', { days: 14 })).length).toBeGreaterThan(0);
  const signIn = screen.getByRole('button', { name: t('settings.billing.signPremium') });
  await waitFor(() => expect(signIn.disabled).toBe(false));
  fireEvent.click(signIn);
  const code = await screen.findByPlaceholderText(t('settings.billing.code'));
  fireEvent.change(code, { target: { value: '123456' } });
  fireEvent.click(screen.getAllByRole('button').find((b) => b !== signIn && b.textContent === t('settings.billing.verifyCode')));
  await waitFor(() => expect(asked.some((u) => u.includes('/pricing') && u.includes('customerId=cus_old'))).toBe(true));
  await tick();
  expect(screen.queryByText(t('settings.billing.trialNewCustomers', { days: 14 }))).toBeNull();
  expect(screen.getByTestId('billing-checkout').textContent).not.toContain(t('settings.billing.startFreeTrial'));
});
