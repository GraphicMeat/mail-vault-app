// Premium on the phone is the engine's (`mobile.premium.*`, src-mobile-engine/src/premium.rs): bought in
// the store, signed in with a mailed code, or brought by a desktop's QR code. Here it becomes the
// settings store's billing profile, which every Premium check of the shared UI reads, and answers the
// calls services/billingApi.js makes to the website on the desktop. The website customer's id stays in
// the engine: a profile here has none.
import { daemonCall, listen } from '../mobile/transport';
import { errorKey } from '../mobile/errors';
import { useSettingsStore as settings } from '../stores/settingsStore';
import { BillingRateLimitError } from '../services/billingApi';
import { t } from '../i18n/index.js';

/** This phone, as the client Billing signs out. */
export const THIS_PHONE = 'this-phone';

function profileOf({ premium, source, expiresMs, web, store } = {}) {
  // Bought in the app store: the store's plan, whatever website plan was here before.
  if (premium && (source === 'apple' || source === 'google')) {
    return {
      hasSubscription: true,
      premiumAccess: true,
      status: store?.trial ? 'trialing' : 'active',
      interval: store?.productId?.endsWith('.monthly') ? 'month' : store ? 'year' : null,
      cancelAtPeriodEnd: store?.autoRenew === false,
      currentPeriodEnd: expiresMs,
      customerEmail: null,
      store: source,
    };
  }
  return {
    hasSubscription: !!premium || !!web?.status,
    premiumAccess: !!premium,
    status: web?.status ?? (premium ? 'active' : null),
    interval: web?.interval ?? null,
    cancelAtPeriodEnd: !!web?.cancelAtPeriodEnd,
    currentPeriodEnd: web?.currentPeriodEnd ?? expiresMs ?? null,
    customerEmail: web?.email ?? null,
  };
}

const devicesOf = (list) => (list?.available ? {
  clientLimit: list.limit,
  activeClientCount: list.devices.length,
  activeClients: list.devices.map((d) => ({ clientId: d.key, clientName: d.name, platform: d.platform, appVersion: d.appVersion, lastSeenAt: d.lastSeenMs })),
  currentClientId: list.devices.find((d) => d.current)?.key ?? null,
} : {});

function show(status) {
  const { billingProfile, setBillingProfile, setBillingEmail } = settings.getState();
  const profile = profileOf(status);
  // The device list is not in the status: a change of the plan keeps the one Billing read.
  const { clientLimit, activeClientCount, activeClients, currentClientId } = billingProfile || {};
  const next = profile.premiumAccess && activeClients ? { ...profile, clientLimit, activeClientCount, activeClients, currentClientId } : profile;
  // Asked on every return to the app: the same answer draws nothing again.
  if (JSON.stringify(next) === JSON.stringify(billingProfile)) return;
  setBillingEmail(profile.premiumAccess ? profile.customerEmail || '' : '');
  setBillingProfile(next);
}

/** Asks the server again when the last answer is old (the engine decides); no answer changes nothing. */
export async function refreshPremium() {
  try { show(await daemonCall('mobile.premium.refresh', {})); } catch { /* DEVICE_REPLACED comes as a change, too */ }
}

let watching = false;
/** Premium as the engine holds it now, then as the server says, and each change of it after. */
export async function watchPremium() {
  if (!watching) listen('mobile.premium.changed', show);
  watching = true;
  try { show(await daemonCall('mobile.premium.status', {})); } catch { /* the refresh below may answer */ }
  await refreshPremium();
}

const PAGE_CODES = { CODE_WRONG: 'code_wrong', CODE_EXPIRED: 'code_expired' };
async function ask(method, params) {
  try { return await daemonCall(method, params); } catch (error) {
    if (error.code === 'RATE_LIMITED') throw new BillingRateLimitError(60);
    if (error.code === 'NETWORK') throw new Error(t('errors.billingUnreachable'));
    if (error.code === 'DEVICE_REPLACED') throw error;
    throw Object.assign(new Error(t(errorKey(error.code))), { code: PAGE_CODES[error.code] ?? error.code });
  }
}

/** The device the last sign-in took the place of, for the status Billing reads right after. */
let replaced = null;

export const signinStart = (email, lang) => ask('mobile.premium.webSignIn.start', { email, ...(lang ? { lang } : {}) });

/** Signs in: the engine keeps the customer. Answers only that it did; `signinVerify` on the desktop
 * answers the customer id. */
export async function signinVerify(email, code) {
  try {
    replaced = (await ask('mobile.premium.webSignIn.verify', { email, code })).replacedClient ?? null;
  } catch (error) {
    // Signed in, with no place among the account's devices: the status read next says so.
    if (error.code !== 'DEVICE_REPLACED') throw error;
  }
  return THIS_PHONE;
}

export async function fetchSubscriptionStatus() {
  let status;
  try { status = await ask('mobile.premium.refresh', { force: true }); } catch (error) {
    if (error.code !== 'DEVICE_REPLACED') throw error;
    return { ...profileOf(), hasSubscription: true, premiumAccess: true, clientAccessGranted: false };
  }
  const devices = await daemonCall('mobile.premium.devices', {}).catch(() => null);
  const replacedClient = replaced;
  replaced = null;
  return { ...profileOf(status), ...devicesOf(devices), ...(replacedClient ? { replacedClient } : {}) };
}

export async function unregisterBillingClient({ clientId }) {
  if (clientId === THIS_PHONE) return ask('mobile.premium.webSignOut', {});
  return devicesOf(await ask('mobile.premium.removeDevice', { key: clientId }));
}
