'use strict';
// Who a billing request is about, and whether an admin request may proceed.
//
// A billing customer is named only by the Stripe customer id, which the app gets from a
// mailed sign-in code (POST /api/billing/signin/verify), a checkout activation token, or a
// phone store purchase. An email address alone is never enough: anyone can type one, and it
// would hand them the owner's Premium, device list and billing portal.

const crypto = require('crypto');

const CUSTOMER_ID_REQUIRED = {
  error: 'customer_id_required',
  message: 'Sign in with the code we email you. If this keeps happening, update MailVault.',
};

// What an app holds as `customerId` is the Stripe customer id, or for some a key made here (signinKey).
// It starts with cus_ like a Stripe id because the apps check for that (the phone transfer drops anything
// else). Stripe's own ids have no second underscore, and this one never goes to Stripe: every call there
// takes its id from the row.
const PROVEN = /^cus_key_[a-f0-9]{48}$/;

/**
 * The customer row for `customerId`, or undefined. Never looks a customer up by email. `proven`: the
 * key was given for a mail that was read, so its holder owns the address.
 */
async function findCustomer(db, customerId) {
  if (typeof customerId !== 'string' || !customerId) return undefined;
  if (PROVEN.test(customerId)) {
    const [rows] = await db.execute('SELECT * FROM billing_customers WHERE proven_key = ?', [customerId]);
    return rows[0] && { ...rows[0], proven: true };
  }
  const [rows] = await db.execute('SELECT * FROM billing_customers WHERE stripe_customer_id = ?', [customerId]);
  return rows[0];
}

/**
 * What to hand the app that just proved this customer's address by mail: the Stripe customer id. Where a
 * website buyer got that id without proving the address, and another purchase hangs on the row, it is a
 * key of its own, as only the owner may manage that purchase (portalCustomer). Never fails the sign-in.
 */
async function signinKey(db, stripeCustomerId) {
  try {
    const read = async () => (await db.execute(
      'SELECT id, proven_key FROM billing_customers c WHERE stripe_customer_id = ? AND key_from_checkout = 1 '
      + 'AND EXISTS (SELECT 1 FROM billing_customer_aliases a WHERE a.billing_customer_id = c.id)', [stripeCustomerId]))[0][0];
    const row = await read();
    if (!row) return stripeCustomerId;
    if (row.proven_key) return row.proven_key;
    await db.execute('UPDATE billing_customers SET proven_key = ? WHERE id = ? AND proven_key IS NULL', [`cus_key_${crypto.randomBytes(24).toString('hex')}`, row.id]);
    return (await read())?.proven_key || stripeCustomerId;
  } catch (err) {
    console.error('[billing] sign-in key not made:', err.code || err.message);
    return stripeCustomerId;
  }
}

// The last desktop release without the code sign-in screen. It names itself by address alone,
// which signs nobody in: a device that already holds a seat keeps it until
// LEGACY_EMAIL_SIGNIN_UNTIL (seatRefreshOpen), any other is told to update.
// After that day the REMINDER test in billing-identity.test.js says what to delete.
const LAST_EMAIL_SIGNIN_VERSION = '2.25.0';
const LEGACY_EMAIL_SIGNIN_UNTIL = Date.UTC(2027, 5, 1);

function parseVersion(v) {
  const m = typeof v === 'string' ? /^(\d+)\.(\d+)\.(\d+)/.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function atOrBelowLast(v) {
  const last = parseVersion(LAST_EMAIL_SIGNIN_VERSION);
  for (let i = 0; i < 3; i++) if (v[i] !== last[i]) return v[i] < last[i];
  return true;
}

/** An app that has no screen for the code: all it can be told is to update. */
function signsInByAddressOnly(appVersion) {
  const app = parseVersion(appVersion);
  return !!(app && atOrBelowLast(app));
}

/**
 * A computer signed in by address on 2.25.0 keeps a device seat but has no Stripe id. It stays
 * signed in through that seat, before and after its update: the status call names the address
 * and this device's id, and is answered (legacyView) only when the device already holds a live
 * seat. It never takes a new seat.
 */
function seatRefreshOpen({ appVersion, register, now }) {
  // Only the registering call: any other reads the status cache, which holds full answers.
  return register === '1' && now < LEGACY_EMAIL_SIGNIN_UNTIL && !!parseVersion(appVersion);
}

const SEAT_SQL = 'SELECT c.* FROM billing_customers c JOIN billing_clients k ON k.billing_customer_id = c.id '
  + 'WHERE c.email = ? AND k.client_id = ? AND k.revoked_at IS NULL LIMIT 1';

/** The customer whose live seat this device holds, found by address + device id, or undefined. */
async function findSeatHolder(db, email, clientId) {
  if (typeof email !== 'string' || !email.trim() || typeof clientId !== 'string' || !clientId) return undefined;
  const [rows] = await db.execute(SEAT_SQL, [email.trim().toLowerCase(), clientId]);
  return rows[0];
}

const APP_UPDATE_REQUIRED = {
  error: 'app_update_required',
  message: `This version of MailVault can no longer sign in to Premium. Update MailVault to a version newer than ${LAST_EMAIL_SIGNIN_VERSION}, then sign in with the code we email you.`,
};

/**
 * A status answer for a seat refresh: no Stripe id (it opens the billing portal and
 * removes devices) and nobody's device list. 2.25.0 keeps Premium on clientAccessGranted.
 */
function legacyView(body) {
  const { replacedClient: _replaced, ...rest } = body;
  return { ...rest, customerId: null, activeClients: [] };
}

/** Admin routes: closed while ADMIN_KEY is unset or short; a constant-time compare otherwise. */
function adminAuthorized(provided, expected) {
  if (typeof expected !== 'string' || expected.length < 16) return false;
  if (typeof provided !== 'string') return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  findCustomer, signinKey, findSeatHolder, seatRefreshOpen, signsInByAddressOnly, legacyView, LAST_EMAIL_SIGNIN_VERSION, LEGACY_EMAIL_SIGNIN_UNTIL,
  adminAuthorized, CUSTOMER_ID_REQUIRED, APP_UPDATE_REQUIRED,
};
