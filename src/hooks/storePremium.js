// Premium bought in the Mac App Store, as the billing profile every Premium check reads. StoreKit and
// the billing check are the shell's and the daemon's (src-tauri/src/mac_store.rs,
// src-daemon/src/handlers/premium.rs); the phone's own way is preview/billing.js.
import { IS_APPSTORE_BUILD } from '../utils/buildFlags';
import { hasPremiumAccess, useSettingsStore as settings } from '../stores/settingsStore';
import { notify } from '../stores/focusStore';
import { t } from '../i18n/index.js';
import { fetchSubscriptionStatus, getClientInfo } from '../services/billingApi';
import { storeProfile } from '../services/storeBilling';

/** Between two checks by themselves (a return to the app). */
const EVERY = 10 * 60 * 1000;
let checkedAt = 0;

/** Takes the daemon's status. A website plan that grants Premium here keeps its place. */
export function takeStoreStatus(status) {
  const { billingProfile: now, setBillingProfile } = settings.getState();
  if (status?.premium) {
    const byWebsite = now && !now.store && (now.clientAccessGranted ?? now.premiumAccess);
    const next = storeProfile(status);
    if (!byWebsite && JSON.stringify(next) !== JSON.stringify(now)) setBillingProfile(next);
  } else if (status && now?.store) {
    setBillingProfile({ hasSubscription: false, premiumAccess: false });
  }
}

/** Asks the App Store what this account holds now; no answer changes nothing. */
export async function refreshStorePremium({ now = false } = {}) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!IS_APPSTORE_BUILD || !invoke || (!now && Date.now() - checkedAt < EVERY)) return;
  checkedAt = Date.now();
  try { takeStoreStatus(await invoke('store_premium_refresh')); } catch { checkedAt = 0; }
}

/** A website plan's answer this old is asked for again. */
const WEBSITE_EVERY = 12 * 60 * 60 * 1000;

/**
 * Asks the website again what the signed-in plan grants, when the last answer is old or its period
 * is over: a plan can end without Billing ever being opened. No answer changes nothing.
 */
export async function refreshWebsitePlan() {
  const { billingProfile: now, billingEmail, billingLastChecked, setBillingProfile } = settings.getState();
  if (!now?.customerId || now.store || !hasPremiumAccess(now)) return;
  const over = now.currentPeriodEnd && new Date(now.currentPeriodEnd).getTime() < Date.now();
  if (!over && Date.now() - (billingLastChecked || 0) < WEBSITE_EVERY) return;
  try {
    // Never registers: a computer signed out of the plan elsewhere must not take its place back.
    const { clientId } = await getClientInfo();
    const next = await fetchSubscriptionStatus({ customerId: now.customerId, email: billingEmail, clientId });
    if (settings.getState().billingProfile?.customerId === now.customerId) setBillingProfile({ ...now, ...next });
  } catch { /* asked again at the next start */ }
}

/** Every way this build can hold Premium, asked now. */
export async function checkPremium() {
  if (import.meta.env.ARIA_PHONE) return (await import('../preview/billing')).refreshPremium();
  await Promise.all([refreshStorePremium({ now: true }), refreshWebsitePlan()]);
}

/**
 * The website build: the plan asked again from the start and on a return to the app, as it can end
 * without Billing ever being opened. Offline changes nothing. The Mac App Store build asks in
 * `watchStorePremium`, the phone in its engine.
 */
export function watchWebsitePlan() {
  if (IS_APPSTORE_BUILD || import.meta.env.ARIA_PHONE) return () => {};
  let askedAt = 0;
  const ask = async () => {
    if (!settings.persist.hasHydrated() || Date.now() - askedAt < EVERY) return;
    askedAt = Date.now();
    const had = hasPremiumAccess(settings.getState().billingProfile);
    await refreshWebsitePlan();
    if (had && !hasPremiumAccess(settings.getState().billingProfile)) {
      notify(t('settings.billing.noLongerActive'), t('settings.billing.premiumAccessEndedDevice2'));
    }
  };
  const onFocus = () => { void ask(); };
  window.addEventListener('focus', onFocus);
  const off = settings.persist.onFinishHydration(onFocus);
  onFocus();
  return () => { window.removeEventListener('focus', onFocus); off(); };
}

/** From the app's start: Premium as the store has it, each renewal, and again on a return. */
export function watchStorePremium({ listen }) {
  if (!IS_APPSTORE_BUILD) return () => {};
  const onFocus = () => { void refreshStorePremium(); void refreshWebsitePlan(); };
  const listening = listen('store-premium-changed', ({ payload }) => takeStoreStatus(payload));
  window.addEventListener('focus', onFocus);
  void refreshStorePremium({ now: true });
  return () => {
    window.removeEventListener('focus', onFocus);
    listening.then((off) => off()).catch(() => {});
  };
}
