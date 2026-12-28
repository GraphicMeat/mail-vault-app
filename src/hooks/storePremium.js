// Premium bought in the Mac App Store, as the billing profile every Premium check reads. StoreKit and
// the billing check are the shell's and the daemon's (src-tauri/src/mac_store.rs,
// src-daemon/src/handlers/premium.rs); the phone's own way is preview/billing.js.
import { IS_APPSTORE_BUILD } from '../utils/buildFlags';
import { useSettingsStore as settings } from '../stores/settingsStore';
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

/** From the app's start: Premium as the store has it, each renewal, and again on a return. */
export function watchStorePremium({ listen }) {
  if (!IS_APPSTORE_BUILD) return () => {};
  const onFocus = () => { void refreshStorePremium(); };
  const listening = listen('store-premium-changed', ({ payload }) => takeStoreStatus(payload));
  window.addEventListener('focus', onFocus);
  void refreshStorePremium({ now: true });
  return () => {
    window.removeEventListener('focus', onFocus);
    listening.then((off) => off()).catch(() => {});
  };
}
