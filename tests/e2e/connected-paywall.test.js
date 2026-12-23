/**
 * E2E: the paywall in Settings > Billing.
 *
 * Two plans, yearly preselected, one button that opens the checkout. This used
 * to be the tour's last step; the first run no longer sells, so the same flow
 * is tested where it now lives. Billing is mocked at `window.fetch` (see
 * mockBilling.js), so what runs here is the shipped path: BillingSettings ->
 * startCheckout -> billingApi -> fetch. When billing cannot answer, the panel
 * still offers a way to subscribe, or the screen has a dead end.
 */

import { waitForApp, closeSettings } from './helpers.js';
import {
  installMockBilling, setBillingPlans, setBillingFault, checkoutCalls, seedSignedOut, openBillingAs,
} from './mockBilling.js';

const PLANS = [
  { planId: 'monthly', interval: 'month', currency: 'eur', amount: 400, formattedAmount: '€4', trialDays: 0, trialEligible: true },
  { planId: 'yearly', interval: 'year', currency: 'eur', amount: 2500, formattedAmount: '€25', monthlyEquivalent: '€2',
    savingsPercent: 48, trialDays: 14, trialEligible: true },
];

describe('Billing paywall', function () {
  this.timeout(180_000);

  before(async function () {
    await waitForApp();
    await installMockBilling();
    // The checkout URL is a scheme the shell refuses; openInBrowser then falls
    // back to window.open, which must not open a window on the runner.
    await browser.execute(() => { window.open = () => ({}); });
  });

  beforeEach(async function () {
    await seedSignedOut();
    // With no signed-in or last-premium address, Billing picks the first account.
    await browser.execute(() => {
      window.__SETTINGS_STORE__.setState({ billingLastPremiumEmail: '' });
      window.__MV_CHECKOUT_CALLS__ = [];
    });
  });

  afterEach(async function () {
    await setBillingFault(null);
    await closeSettings().catch(() => {});
  });

  it('shows both plans with yearly preselected and starts its trial', async function () {
    await setBillingPlans(PLANS);
    // Billing loads its prices when it mounts: open it after the plans are set.
    await openBillingAs(null);
    await $('[data-testid="billing-checkout"]').waitForExist({ timeout: 15000 });

    // The plans are one radio group (fields.jsx), whose radios carry their place in it as the
    // value: the plan is told by its name.
    const checked = await browser.execute(() =>
      [...document.querySelectorAll('input[type="radio"][name="billing-plan"]')]
        .map((r) => ({ plan: r.closest('label')?.textContent.match(/yearly|monthly/i)?.[0].toLowerCase(), checked: r.checked })));
    expect(checked).toEqual([{ plan: 'yearly', checked: true }, { plan: 'monthly', checked: false }]);
    expect(await $('[data-testid="billing-checkout"]').getText()).toMatch(/free trial/i);

    await $('[data-testid="billing-checkout"]').waitForEnabled({ timeout: 15000 });
    await $('[data-testid="billing-checkout"]').click();
    await browser.waitUntil(async () => (await checkoutCalls()).length === 1, {
      timeout: 15000, timeoutMsg: 'no checkout session was requested',
    });
    const [call] = await checkoutCalls();
    expect(call.planId).toBe('yearly');
    expect(call.email.toLowerCase()).toBe(browser.mockAccounts[0].email.toLowerCase());
  });

  it('still offers the plans in the browser when billing cannot answer', async function () {
    await setBillingFault('server_error');
    await openBillingAs(null);
    await $('[data-testid="billing-plans-unavailable"]').waitForExist({ timeout: 15000 });
    expect(await $('[data-testid="billing-view-plans-browser"]').isExisting()).toBe(true);
    expect(await $('[data-testid="billing-checkout"]').isExisting()).toBe(false);
  });
});
