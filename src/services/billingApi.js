import { t } from '../i18n/index.js';
/**
 * Billing API client — communicates with the hosted website API (not Tauri IPC).
 * All Stripe interactions happen server-side; this client handles checkout/portal
 * URLs and subscription status reads. On the phone the engine signs in and holds
 * the account (preview/billing.js answers those calls).
 */

const BASE = import.meta.env.VITE_BILLING_API_URL || 'https://mailvaultapp.com';

// Rate-limit tracking — set when server returns 429
let _rateLimitedUntil = 0; // timestamp

class BillingRateLimitError extends Error {
  constructor(retryAfterSec) {
    const mins = Math.ceil(retryAfterSec / 60);
    super(mins > 1
      ? t('errors.billingRateLimitedMinutes', { count: mins })
      : t('errors.billingRateLimitedSeconds', { count: retryAfterSec }));
    this.name = 'BillingRateLimitError';
    this.retryAfterMs = retryAfterSec * 1000;
    this.rateLimitedUntil = Date.now() + this.retryAfterMs;
  }
}

// `ownLimit`: a 429 here is this request's own limit (one address's codes), not the server's,
// so it neither waits for nor sets the lock every other billing call honours.
async function billingFetch(endpoint, { ownLimit = false, ...options } = {}) {
  // Block if locally rate-limited
  if (!ownLimit && Date.now() < _rateLimitedUntil) {
    const remaining = Math.ceil((_rateLimitedUntil - Date.now()) / 1000);
    throw new BillingRateLimitError(remaining);
  }

  const url = `${BASE}${endpoint}`;
  let res;
  try {
    res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new Error(t('errors.billingTimeout'));
    }
    throw new Error(t('errors.billingUnreachable'));
  }

  // Handle 429 with Retry-After
  if (res.status === 429) {
    const retryAfter = parseInt(res.headers.get('Retry-After') || res.headers.get('retry-after'), 10);
    const secs = (retryAfter > 0 && retryAfter <= 3600) ? retryAfter : 60;
    if (!ownLimit) _rateLimitedUntil = Date.now() + secs * 1000;
    throw new BillingRateLimitError(secs);
  }

  if (!res.ok) {
    let body;
    try { body = await res.json(); } catch {
      throw new Error(t('errors.billingHttp', { status: res.status, endpoint }));
    }
    const err = new Error(body.message || body.error || t('errors.billingHttp', { status: res.status, endpoint }));
    err.status = res.status;
    err.code = body.error;
    throw err;
  }
  return res.json();
}

export function getBillingRateLimitedUntil() { return _rateLimitedUntil; }
export function isBillingRateLimited() { return Date.now() < _rateLimitedUntil; }
export { BillingRateLimitError };

/** Fetch available pricing plans for the user's detected currency. */
export async function fetchPricing({ currency, country, email, customerId } = {}) {
  const params = new URLSearchParams();
  if (currency) params.set('currency', currency);
  if (country) params.set('country', country);
  if (email) params.set('email', email);
  if (customerId) params.set('customerId', customerId);
  return billingFetch(`/api/billing/pricing?${params.toString()}`);
}

/** Create a Stripe Checkout Session and return the URL to open in browser. */
export async function createCheckoutSession(email, { planId } = {}) {
  return billingFetch('/api/billing/checkout-session', {
    method: 'POST',
    body: JSON.stringify({ email, planId }),
  });
}

/** Spend the one-time token from a mailvault://activate link: who paid, once. Throws with `status` 410 when it is used or expired. */
export async function redeemActivation(token) {
  if (import.meta.env.ARIA_PHONE) return (await import('../preview/billing')).redeemActivation(token);
  return billingFetch('/api/billing/activate', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
}

// What this window's live sign-in requests are waited for with, by request ref: only the device that
// asked has it.
const waits = new Map();

/** Mail a sign-in link and code to `email` (a customer's; another address is told it has no
 * subscription; the answer is the same either way). `requestId` names this request (`newRequestRef`):
 * the mail's subject carries it, so only this computer's watch reads that mail. Answers the request's
 * ref as `ref` (the phone's engine makes its own). */
export async function signinStart(email, lang, requestId) {
  if (import.meta.env.ARIA_PHONE) return (await import('../preview/billing')).signinStart(email, lang);
  const wait = requestId && Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) => n.toString(16).padStart(2, '0')).join('');
  const { platform } = await getClientInfo();
  const answer = await billingFetch('/api/billing/signin/start', {
    ownLimit: true,
    method: 'POST',
    body: JSON.stringify({ email, ...(lang ? { lang } : {}), ...(requestId ? { requestId, wait, platform } : {}) }),
  });
  if (requestId) waits.set(requestId, wait);
  return { ...answer, ref: requestId };
}

/** The customer id once the mail's button was pressed for one of these requests, on whatever device
 * the mail was opened; null until then. */
export async function signinWait(requestIds) {
  if (import.meta.env.ARIA_PHONE) return (await import('../preview/billing')).signinWait();
  const mine = requestIds.map((id) => waits.get(id)).filter(Boolean);
  if (!mine.length) return null;
  const { customerId } = await billingFetch('/api/billing/signin/wait', { ownLimit: true, method: 'POST', body: JSON.stringify({ waits: mine }) });
  return customerId || null;
}

/** Trade the mailed code for the customer id. `requestIds`: this computer's live request refs;
 * the server matches (and spends) only their codes, never another device's. Throws with `code`
 * 'code_wrong' or 'code_expired'. */
export async function signinVerify(email, code, requestIds) {
  if (import.meta.env.ARIA_PHONE) return (await import('../preview/billing')).signinVerify(email, code);
  const { customerId } = await billingFetch('/api/billing/signin/verify', {
    method: 'POST',
    body: JSON.stringify({ email, code, ...(requestIds?.length ? { requestIds } : {}) }),
  });
  return customerId;
}

/** Create a Stripe Customer Portal session and return the URL. */
export async function createPortalSession(customerId, email) {
  return billingFetch('/api/billing/portal-session', {
    method: 'POST',
    body: JSON.stringify({ customerId, email }),
  });
}

/**
 * Fetch subscription status + optionally register the current client in one call.
 * `register: true` takes a seat for this device, so only right after a sign-in: a refresh that
 * registered could bring back a device the user removed.
 */
export async function fetchSubscriptionStatus({ customerId, email, clientId, register, clientName, platform, appVersion, osVersion }) {
  if (import.meta.env.ARIA_PHONE) return (await import('../preview/billing')).fetchSubscriptionStatus();
  const params = new URLSearchParams();
  if (customerId) params.set('customerId', customerId);
  else if (email) params.set('email', email);
  if (clientId) params.set('clientId', clientId);
  if (register) params.set('register', '1');
  if (clientName) params.set('clientName', clientName);
  if (platform) params.set('platform', platform);
  if (appVersion) params.set('appVersion', appVersion);
  if (osVersion) params.set('osVersion', osVersion);
  return billingFetch(`/api/billing/subscription-status?${params.toString()}`);
}

/** Unregister/disconnect a billing client. */
export async function unregisterBillingClient({ customerId, email, clientId }) {
  if (import.meta.env.ARIA_PHONE) return (await import('../preview/billing')).unregisterBillingClient({ clientId });
  return billingFetch('/api/billing/unregister-client', {
    method: 'POST',
    body: JSON.stringify({ customerId, email, clientId }),
  });
}

/** Get the persistent client identity from the desktop app (Tauri IPC). */
let _cachedClientInfo = null;
const WEB_CLIENT_ID_KEY = 'mailvault_billing_client_id';

export async function getClientInfo() {
  if (import.meta.env.ARIA_PHONE) return { clientId: (await import('../preview/billing')).THIS_PHONE };
  if (_cachedClientInfo) return _cachedClientInfo;
  try {
    const invoke = window.__TAURI__?.core?.invoke;
    if (invoke) {
      _cachedClientInfo = await invoke('get_client_info');
      return _cachedClientInfo;
    }
  } catch (e) {
    console.warn('[billingApi] get_client_info failed:', e);
  }
  // Web fallback — persist ID in localStorage so the same browser reuses it
  let webId;
  try { webId = localStorage.getItem(WEB_CLIENT_ID_KEY); } catch { /* ignore */ }
  if (!webId) {
    webId = 'web-' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
    try { localStorage.setItem(WEB_CLIENT_ID_KEY, webId); } catch { /* ignore */ }
  }
  _cachedClientInfo = { clientId: webId, appVersion: '0.0.0', platform: 'web', osVersion: '', clientName: t('svc.billingApi.browser') };
  return _cachedClientInfo;
}

/** Open a URL in the external browser (Tauri) or a new tab (web). */
export async function openInBrowser(url) {
  try {
    if (window.__TAURI__) {
      const { open } = await import('@tauri-apps/plugin-shell');
      await open(url);
      return true;
    }
  } catch (e) {
    console.warn('[billingApi] Tauri shell.open failed, falling back to window.open:', e);
  }
  const win = window.open(url, '_blank');
  if (!win) {
    throw new Error(t('errors.cannotOpenBrowser'));
  }
  return true;
}
