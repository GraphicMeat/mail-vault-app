// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
window.__TAURI__ = { core: { invoke }, event: { listen: vi.fn() } };
const { loadStorePlans, buyStorePlan, restoreStorePlans, plansOf } = await import('../storeBilling');
const { t } = await import('../../i18n/index.js');

const MONTHLY = { id: 'com.mailvault.app.premium.monthly', title: 'M', price: '7,99 €', priceMicros: 7_990_000, currency: 'EUR', period: 'P1M' };
const YEARLY = { id: 'com.mailvault.app.premium.yearly', title: 'Y', price: '59,99 €', priceMicros: 59_990_000, currency: 'EUR', period: 'P1Y', introOffer: { price: '0,00 €', period: 'P2W', paymentMode: 'freeTrial', periodCount: 1 } };
const answer = (value) => invoke.mockResolvedValue(value);
const refuse = (code) => invoke.mockRejectedValue({ code, message: code });
afterEach(() => invoke.mockReset());

it('shows the price of the store, what a month of the year costs, and the free trial', async () => {
  answer([MONTHLY, YEARLY]);
  const { plans } = await loadStorePlans();
  expect(plans.find((p) => p.planId === 'yearly')).toMatchObject({ interval: 'year', productId: YEARLY.id, formattedAmount: '59,99 €', monthlyEquivalent: '€5.00', savingsPercent: 37, trialDays: 14, trialEligible: true });
  expect(plans.find((p) => p.planId === 'monthly')).toMatchObject({ interval: 'month', formattedAmount: '7,99 €', trialEligible: false });
});

it('promises no trial to an Apple account that had one, and no saving it cannot work out', () => {
  const [yearly] = plansOf([{ ...YEARLY, introOffer: undefined, priceMicros: undefined }, MONTHLY]);
  expect(yearly).toMatchObject({ trialDays: 0, trialEligible: false });
  expect(yearly.monthlyEquivalent).toBeUndefined();
  expect(yearly.savingsPercent).toBeUndefined();
});

it('says why there are no plans', async () => {
  answer([]);
  expect(await loadStorePlans()).toEqual({ error: t('mobile.premium.products.none') });
  refuse('UNAVAILABLE');
  expect(await loadStorePlans()).toEqual({ error: t('mobile.error.UNAVAILABLE') });
});

it('reads every end of a purchase', async () => {
  const buy = () => buyStorePlan({ productId: YEARLY.id });
  answer({ status: 'purchased', platform: 'apple', premium: { premium: true, source: 'apple', expiresMs: 1 } });
  expect(await buy()).toEqual({ on: true, text: t('mobile.premium.result.thanks') });
  expect(invoke).toHaveBeenCalledWith('mobile_store_purchase', { productId: YEARLY.id });
  answer({ status: 'cancelled' });
  expect(await buy()).toEqual({});
  answer({ status: 'pending' });
  expect(await buy()).toEqual({ text: t('mobile.premium.result.pending') });
  answer({ status: 'purchased', error: { code: 'NETWORK' } });
  expect(await buy()).toEqual({ text: t('mobile.premium.result.activating') });
  answer({ status: 'purchased', error: { code: 'REFUSED' } });
  expect(await buy()).toEqual({ error: t('mobile.error.REFUSED') });
  answer({ status: 'purchased', premium: { premium: false } });
  expect(await buy()).toEqual({ error: t('mobile.premium.result.notActive') });
  refuse('NETWORK');
  expect(await buy()).toEqual({ error: t('mobile.error.NETWORK') });
});

it('reads every end of a restore', async () => {
  const item = (rest) => ({ platform: 'apple', productId: YEARLY.id, ...rest });
  answer([item({ error: { code: 'REFUSED' } }), item({ premium: { premium: true } })]);
  expect(await restoreStorePlans()).toEqual({ on: true, text: t('mobile.premium.result.restored') });
  answer([]);
  expect(await restoreStorePlans()).toEqual({ text: t('mobile.premium.result.restoreNone') });
  answer([item({ premium: { premium: false } })]);
  expect(await restoreStorePlans()).toEqual({ text: t('mobile.premium.result.restoreInactive') });
  answer([item({ error: { code: 'INSTALL_LIMIT' } })]);
  expect(await restoreStorePlans()).toEqual({ error: t('mobile.error.INSTALL_LIMIT') });
});
