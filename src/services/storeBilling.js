// Premium sold by the app store (storeSells()): what the store offers, as the plans PlanPicker shows,
// and buying and restoring through the shell (`mobile_store_*`). The receipt never comes here: native
// code hands it to the billing check, and Premium arrives as the billing profile.
import { storeProducts, storePurchase, storeRestore } from '../mobile/transport';
import { errorKey } from '../mobile/errors';
import { getLocale, t } from '../i18n/index.js';

const PLANS = { P1Y: { planId: 'yearly', interval: 'year' }, P1M: { planId: 'monthly', interval: 'month' } };
const UNIT_DAYS = { D: 1, W: 7, M: 30, Y: 365 };

export const isAndroid = () => /Android/.test(navigator.userAgent);
export const storeName = (store = isAndroid() ? 'google' : 'apple') => t(`mobile.premium.source.${store}`);

/** Where the store lets its customer change or cancel a subscription. */
export const manageUrl = (store) => (store === 'google'
  ? 'https://play.google.com/store/account/subscriptions?package=com.mailvault.app'
  : 'https://apps.apple.com/account/subscriptions');

/** A store subscription (`{source, expiresMs, store: {productId, trial, autoRenew}}`) as the billing profile. */
export const storeProfile = ({ source, expiresMs, store }) => ({
  hasSubscription: true,
  premiumAccess: true,
  status: store?.trial ? 'trialing' : 'active',
  interval: store?.productId?.endsWith('.monthly') ? 'month' : store ? 'year' : null,
  cancelAtPeriodEnd: store?.autoRenew === false,
  currentPeriodEnd: expiresMs,
  customerEmail: null,
  store: source,
});

/** Days of a free trial the store offers this buyer; 0 for none. */
function trialDays({ introOffer } = {}) {
  if (introOffer?.paymentMode !== 'freeTrial') return 0;
  const [, count, unit] = /^P(\d+)([DWMY])$/.exec(introOffer.period) || [];
  return (Number(count) || 0) * (UNIT_DAYS[unit] || 0) * (introOffer.periodCount || 1);
}

/**
 * The store's plans in the shape of /api/billing/pricing. The price is the store's own text; the
 * price of a month in the yearly plan and what it saves are worked out from the amounts, and left out
 * when the store gives none or the two are in different currencies.
 */
export function plansOf(products) {
  const plans = products.filter((p) => PLANS[p.period]).map((p) => {
    const days = trialDays(p);
    return { ...PLANS[p.period], productId: p.id, formattedAmount: p.price, trialDays: days, trialEligible: days > 0, micros: p.priceMicros, currency: p.currency };
  });
  const year = plans.find((p) => p.interval === 'year');
  const month = plans.find((p) => p.interval === 'month');
  if (year?.micros && year.currency) {
    year.monthlyEquivalent = new Intl.NumberFormat(getLocale(), { style: 'currency', currency: year.currency }).format(year.micros / 12 / 1e6);
    if (month?.micros && month.currency === year.currency) year.savingsPercent = Math.floor((1 - year.micros / (month.micros * 12)) * 100);
  }
  return plans;
}

const said = (error) => t(errorKey(error?.code));

export async function loadStorePlans() {
  try {
    const plans = plansOf(await storeProducts());
    return plans.length ? { plans } : { error: t('mobile.premium.products.none') };
  } catch (error) { return { error: said(error) }; }
}

/**
 * Buys a plan. `{ on: true, text }` Premium is on, `{ text }` it is not yet (waiting for approval, or
 * paid and not checked yet), `{ error }`, or `{}` when the buyer closed the sheet.
 */
export async function buyStorePlan({ productId }) {
  try {
    const bought = await storePurchase(productId);
    if (bought.status === 'cancelled') return {};
    if (bought.status === 'pending') return { text: t('mobile.premium.result.pending') };
    if (bought.premium?.premium) return { on: true, text: t('mobile.premium.result.thanks') };
    if (bought.premium) return { error: t('mobile.premium.result.notActive') };
    // Paid: only the server could not be asked. The app hands the purchase over again by itself.
    if (['NETWORK', 'RATE_LIMITED', 'INTERNAL'].includes(bought.error?.code)) return { text: t('mobile.premium.result.activating') };
    return { error: said(bought.error) };
  } catch (error) { return { error: said(error) }; }
}

/** Restore Purchases, answered as `buyStorePlan` does. */
export async function restoreStorePlans() {
  try {
    const found = await storeRestore();
    if (found.some((item) => item.premium?.premium)) return { on: true, text: t('mobile.premium.result.restored') };
    if (!found.length) return { text: t('mobile.premium.result.restoreNone') };
    const failed = found.find((item) => item.error);
    return failed ? { error: said(failed.error) } : { text: t('mobile.premium.result.restoreInactive') };
  } catch (error) { return { error: said(error) }; }
}
