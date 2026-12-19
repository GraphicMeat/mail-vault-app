import { listen } from '@tauri-apps/api/event';
import { useMailStore } from '../../stores/mailStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { ownAddresses } from '../../utils/ownAddresses';

/**
 * Billing's code sign-in: find the code MailVault just mailed and hand it over, so nobody has
 * to type it. The daemon does the looking (message.signin_watch.*, src-daemon/src/signin_watch.rs):
 * Inbox and the server's Spam of every account that receives the address, on a thread of its
 * own, until the code is found or its 10 minutes are up. The watch outlives the window that
 * started it, so a detached or reopened Settings picks it up from the status. The phone's engine
 * has no watch: there the code is typed.
 */

export const SIGNIN_WATCH_EVENT = 'signin-code-watch';

// A request ref (website/api/signin-code.js REQUEST_REF, core signin_code): 4 chars with no
// look-alikes, at least one a letter.
const REF_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** A new random request ref. Several devices can wait for a code for one address at once: each
 * request names itself, the mail's subject carries the name, and only the device that asked reads
 * that mail and spends its code. */
export function newRequestRef() {
  const pick = new Uint32Array(4);
  for (;;) {
    crypto.getRandomValues(pick);
    const ref = Array.from(pick, n => REF_CHARS[n % REF_CHARS.length]).join('');
    if (/[A-Z]/.test(ref)) return ref;
  }
}

const api = () => import('../api');

/** The accounts here that receive mail for `email` (its login, its aliases, its send-as). */
function accountsFor(email) {
  const wanted = String(email || '').trim().toLowerCase();
  const settings = useSettingsStore.getState();
  return (useMailStore.getState().accounts || []).filter(account => ownAddresses({
    account, sendAsAddress: settings.sendAsAddresses?.[account.id], aliases: settings.aliases?.[account.id],
  }).some(a => a.toLowerCase() === wanted));
}

const quietly = async (fn, fallback = null) => {
  try { return await fn(); } catch (e) {
    console.warn('[signinCodeWatch]', e?.message || e);
    return fallback;
  }
};

/**
 * Look for `email`'s code. `since` is the first live request (after a resend its mail may be
 * the only one that arrives), `startedAt` the latest, `requestIds` the refs of this computer's
 * live requests (only mail naming one is read). Replaces any watch already running.
 */
export async function startSigninWatch({ email, since, startedAt = since, requestIds = [] }) {
  if (import.meta.env.ARIA_PHONE) return;
  const accounts = accountsFor(email);
  if (!accounts.length) return;
  await quietly(async () => (await api()).signinWatchStart({ email, since, startedAt, accounts, requestIds }));
}

export async function stopSigninWatch() {
  if (import.meta.env.ARIA_PHONE) return;
  await quietly(async () => (await api()).signinWatchStop());
}

/** `{email, since, startedAt, requestIds, active, found}` or null. */
export async function signinWatchStatus() {
  if (import.meta.env.ARIA_PHONE) return null;
  return quietly(async () => (await api()).signinWatchStatus());
}

/** The found code, handed out once across every window, or null. */
export async function claimSigninCode(email) {
  if (import.meta.env.ARIA_PHONE) return null;
  return quietly(async () => (await (await api()).signinWatchClaim(email))?.code || null);
}

/** Calls `cb({email, state})` on every change the daemon tells; returns the stop function. */
export function onSigninWatch(cb) {
  let stop = null;
  let gone = false;
  listen(SIGNIN_WATCH_EVENT, e => cb(e.payload)).then(un => { if (gone) un(); else stop = un; }, () => {});
  return () => { gone = true; stop?.(); };
}
