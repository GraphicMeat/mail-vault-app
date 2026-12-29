// Email-code sign-in for the phone app: an existing web Premium subscriber
// proves they own the billing address before the app gets their customer id.
//
//   POST /api/billing/signin/start   {email, lang?, requestId?, wait?, platform?} -> 200 {ok:true} (always)
//   POST /api/billing/signin/verify  {email, code, requestIds?}     -> 200 {customerId}
//   POST /api/billing/signin/approve {token}                        -> 200 {ok:true}
//   POST /api/billing/signin/wait    {waits}                        -> 200 {customerId} | {waiting:true}
//
// Security shape:
//   - codes are 6 digits from crypto.randomInt, valid for 10 minutes, usable
//     once, and locked after 5 guesses; only SHA-256(email:code) is stored;
//   - the hash is compared in constant time;
//   - no account enumeration: `start` answers the same for every address and
//     writes a row for unknown ones too (a decoy nobody can guess), so `verify`
//     behaves identically whether or not a customer exists. The mail itself is
//     sent after the answer is ready, so timing does not leak it either. An unknown
//     address is mailed too: that it has no subscription (only its owner reads it), as
//     silence there read as a broken mail;
//   - a new code leaves the older live ones working (each within its own 10 minutes): the
//     partner mailer drops a repeat of one subject to one address within 10 minutes and still
//     answers ok, so after a resend without a ref the first mail may be the only one that
//     arrives. A guess costs every live code an attempt; spending a code spends the same
//     requester's other live codes;
//   - several devices can wait for a code for one address at once (desktop and phone, two
//     phones). Each start names its request with a ref the device made (`requestId`, 4 chars,
//     REQUEST_REF), stored with the code and shown in the mail's subject: each device's watcher
//     reads only the mail naming its own refs, and the subjects differ, so the partner mailer's
//     repeat filter no longer drops the second device's mail. A verify that names refs
//     (`requestIds`, at most 3, or one `requestId`) compares only those requests' codes and spends
//     only them; another device's code stays live. A verify without refs (an older app) compares
//     and spends only codes asked for without one. A guess still costs every live code an attempt;
//   - the mail to a customer also carries a link that signs in with nothing to type: a one-time
//     token of the activation kind (web-billing.js mintSigninToken), as short-lived as the code. It
//     sits behind the # of a page of ours (signin-open.js), so no server or mail scanner that
//     fetches the link sees or spends it; only the app does (POST /api/billing/activate). Minted
//     after the answer, like the mail, and a mail goes out without it when that fails;
//   - the mail may be opened on another device than the one that waits (the computer, for the
//     phone). The page then spends the token for the waiting device (`approve`), which asks with a
//     secret only it has (`wait`, sent with its start, kept here as a hash) and is answered once.
//     Someone else's request must not get in by a careless click, so the page asks first and shows
//     the request's ref, which the waiting device shows too;
//   - per address, 3 codes an hour (counted whether or not the address is a
//     customer, in memory like send-link's counters: a restart resets them and
//     the per-IP limits in server.js still apply).
// The address is never logged.
const crypto = require('crypto');
const { buildSigninCodeEmail, buildNoSubscriptionEmail } = require('./signin-code-email');

const MAX_EMAIL = 254;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const EMAIL_WINDOW_MS = 60 * 60 * 1000;
const EMAIL_MAX_STARTS = 3;
const KEEP_ROWS_MS = 24 * 60 * 60 * 1000;
// More live codes than the starts an hour allows, so a verify sees every one.
const LIVE_ROWS = 10;
// A request ref: 4 chars without look-alikes (no I, L, O, 0, 1), at least one a letter so it can
// never read as a number (the code detectors look for digit runs).
const REQUEST_REF = /^(?=.*[A-Z])[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
const MAX_REFS = 3;
const isRef = (r) => typeof r === 'string' && REQUEST_REF.test(r);

// The waiting device's secret, and what it runs on (the page says "open here" on its own kind only).
const WAIT = /^[a-z0-9]{32,64}$/;
const PLATFORMS = new Set(['ios', 'android', 'macos', 'windows', 'linux']);
const hashWait = (wait) => crypto.createHash('sha256').update(`wait:${wait}`).digest('hex');

// The refs a verify names: a list of 1 to MAX_REFS valid refs, or one string. Anything else
// names none, so only codes asked for without a ref can match.
function refsOf(requestIds, requestId) {
  const list = Array.isArray(requestIds) ? requestIds : (requestId !== undefined ? [requestId] : []);
  if (!list.length || list.length > MAX_REFS || !list.every(isRef)) return null;
  return new Set(list);
}

// billing_customers stores addresses lowercased and trimmed (server.js lowercases on insert).
const normalizeEmail = (email) => String(email).trim().toLowerCase();
const hashCode = (email, code) => crypto.createHash('sha256').update(`${email}:${code}`).digest('hex');
const safeEqualHex = (a, b) => {
  const x = Buffer.from(String(a), 'hex');
  const y = Buffer.from(String(b), 'hex');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
};

/**
 * @param {object} deps
 * @param {() => {execute: Function}} deps.getDb           mysql2 pool (lazy)
 * @param {(endpoint: string, payload: object) => Promise<any>} deps.send   sendViaGraphicMeat
 * @param {() => boolean} deps.configured                  partner mail configured
 * @param {(email: string, request: number, ttlMs: number) => Promise<string|null>} [deps.mintToken]   the link's token
 * @param {(token: string) => Promise<number|null>} [deps.redeemToken]   spends it: the request it was for
 * @param {() => number} [deps.now]
 * @param {(min: number, max: number) => number} [deps.randomInt]
 * @param {(msg: string) => void} [deps.logError]
 */
function createSigninCode({
  getDb, send, configured, mintToken = async () => null, redeemToken = async () => null, now = Date.now, randomInt = crypto.randomInt,
  logError = (m) => console.error(m),
}) {
  const starts = new Map();       // sha256(email) -> [timestamps within the window]
  const pending = new Set();      // in-flight mail sends
  let toldUnconfigured = false;   // the missing mail sender is logged once per process

  function limited(address, at) {
    const key = crypto.createHash('sha256').update(address).digest('hex');
    if (starts.size > 1000) {
      for (const [k, list] of starts) if (!list.some((t) => t > at - EMAIL_WINDOW_MS)) starts.delete(k);
    }
    const recent = (starts.get(key) || []).filter((t) => t > at - EMAIL_WINDOW_MS);
    if (recent.length >= EMAIL_MAX_STARTS) { starts.set(key, recent); return true; }
    recent.push(at);
    starts.set(key, recent);
    return false;
  }

  // Resolves to 'ok' | 'limited' | 'invalid' (a malformed request ref: a client bug, which says
  // nothing about the address). Anything that goes wrong inside is logged and still answers
  // 'ok': the caller must not learn anything from a failure.
  async function start({ email, lang, requestId, wait, platform } = {}) {
    if (requestId !== undefined && requestId !== null && !isRef(requestId)) return 'invalid';
    if (wait !== undefined && wait !== null && !(typeof wait === 'string' && WAIT.test(wait))) return 'invalid';
    const ref = requestId || null;
    if (typeof email !== 'string' || email.length > MAX_EMAIL * 2) return 'ok';
    const address = normalizeEmail(email);
    if (!address || address.length > MAX_EMAIL || !EMAIL_RE.test(address)) return 'ok';
    const at = now();
    if (limited(address, at)) return 'limited';

    try {
      const db = getDb();
      const [customers] = await db.execute('SELECT stripe_customer_id FROM billing_customers WHERE email = ?', [address]);
      const known = customers.length > 0;
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');

      await purgeWith(db, at);
      const [row] = await db.execute(
        'INSERT INTO billing_signin_codes (email, code_hash, expires_at, attempts, created_at, request_id, wait_hash) VALUES (?, ?, ?, 0, ?, ?, ?)',
        [address, hashCode(address, code), at + CODE_TTL_MS, at, ref, wait ? hashWait(wait) : null],
      );

      if (known && !configured() && !toldUnconfigured) {
        // A production box without the mail sender locks every web subscriber out of phone
        // sign-in: say so once (never the address).
        toldUnconfigured = true;
        logError('[signin] mail sender not configured: a sign-in code for a customer was not mailed');
      }
      if (configured()) {
        const asker = wait && ref && PLATFORMS.has(platform) ? platform : null;
        const link = () => Promise.resolve()
          .then(() => mintToken(address, row.insertId, CODE_TTL_MS))
          .catch((err) => { logError(`[signin] no link: ${err && err.code || err && err.message}`); return null; });
        const job = Promise.resolve()
          .then(async () => (known ? buildSigninCodeEmail(lang, code, ref, await link(), asker) : buildNoSubscriptionEmail(lang)))
          .then((mail) => send('send', { to: address, fromName: 'MailVault', ...mail }))
          .catch((err) => logError(`[signin] send failed: ${err && err.message}`))
          .finally(() => pending.delete(job));
        pending.add(job);
      }
    } catch (err) {
      logError(`[signin] start failed: ${err && err.code || err && err.message}`);
    }
    return 'ok';
  }

  // Deletes the rows that expired more than a day ago (address and code hash). Run by every
  // start and by server.js on a timer, so a record goes even when nobody asks again.
  async function purgeWith(db, at) {
    await db.execute('DELETE FROM billing_signin_codes WHERE expires_at < ?', [at - KEEP_ROWS_MS]);
  }
  async function purge() {
    try {
      await purgeWith(getDb(), now());
    } catch (err) {
      logError(`[signin] purge failed: ${err && err.code || err && err.message}`);
    }
  }

  // Resolves once every mail send started so far has settled (tests, shutdown).
  const drain = () => Promise.all([...pending]).then(() => {});

  // Resolves to { customerId } or { error: 'code_wrong' | 'code_expired' }.
  // The decision depends only on the stored row, so a known and an unknown
  // address cannot be told apart. 'code_expired' also covers a spent code, a
  // locked one and an address that never asked.
  async function verify({ email, code, requestIds, requestId } = {}) {
    const refs = refsOf(requestIds, requestId);
    // Which live codes this verify may match and spend: its own requests', or (no refs) the ones
    // asked for without a ref.
    const mine = (row) => (refs ? refs.has(row.request_id) : row.request_id == null);
    if (typeof email !== 'string' || email.length > MAX_EMAIL * 2) return { error: 'code_wrong' };
    const address = normalizeEmail(email);
    if (!address || address.length > MAX_EMAIL) return { error: 'code_wrong' };
    const db = getDb();
    const at = now();

    const [rows] = await db.execute(
      `SELECT id, code_hash, request_id FROM billing_signin_codes WHERE email = ? AND used_at IS NULL AND expires_at > ? ORDER BY id DESC LIMIT ${LIVE_ROWS}`,
      [address, at],
    );
    if (!rows.length) return { error: 'code_expired' };

    // Spend an attempt on every live code before looking at the guess, atomically, so
    // parallel guesses cannot get more than MAX_ATTEMPTS tries between them, and several
    // live codes buy no extra guesses. Only codes that still had an attempt are compared.
    const open = [];
    for (const row of rows) {
      const [claim] = await db.execute(
        'UPDATE billing_signin_codes SET attempts = attempts + 1 WHERE id = ? AND used_at IS NULL AND attempts < ? AND expires_at > ?',
        [row.id, MAX_ATTEMPTS, at],
      );
      if (claim.affectedRows) open.push(row);
    }
    if (!open.length) return { error: 'code_expired' };
    // None of the open codes is this verify's (its own are spent or expired; another device's
    // are live): it cannot sign in with any code it has, so it asks for a new one.
    if (!open.some(mine)) return { error: 'code_expired' };

    const guess = typeof code === 'string' ? code.trim() : '';
    if (!/^\d{6}$/.test(guess)) return { error: 'code_wrong' };
    const hash = hashCode(address, guess);
    // Every open code is compared, so the time taken does not say which one matched; only this
    // verify's own can be the match.
    const match = open.reduce((hit, r) => (safeEqualHex(hash, r.code_hash) && mine(r) && !hit ? r : hit), null);
    if (!match) return { error: 'code_wrong' };

    const spend = 'UPDATE billing_signin_codes SET used_at = ? WHERE id = ? AND used_at IS NULL';
    const [used] = await db.execute(spend, [at, match.id]);
    if (!used.affectedRows) return { error: 'code_expired' };
    // The same requester's other live codes go too (a resend's); another device's stay live.
    for (const row of rows) if (row.id !== match.id && mine(row)) await db.execute(spend, [at, row.id]);

    const [customers] = await db.execute('SELECT stripe_customer_id FROM billing_customers WHERE email = ?', [address]);
    if (!customers.length) return { error: 'code_wrong' };
    return { customerId: customers[0].stripe_customer_id };
  }

  // The mail's link, pressed for the device that asked. Resolves to 'ok' or 'code_expired' (used,
  // too old, or that device is in already).
  async function approve({ token } = {}) {
    const request = await redeemToken(token);
    if (!request) return 'code_expired';
    const at = now();
    const [done] = await getDb().execute(
      'UPDATE billing_signin_codes SET approved_at = ? WHERE id = ? AND used_at IS NULL AND wait_hash IS NOT NULL', [at, request]);
    return done.affectedRows ? 'ok' : 'code_expired';
  }

  // The waiting device asks whether its request was approved. Resolves to { customerId }, once, or
  // { waiting: true }, which also covers secrets nobody ever sent.
  async function wait({ waits } = {}) {
    const list = Array.isArray(waits) ? waits.slice(-MAX_REFS).filter((w) => typeof w === 'string' && WAIT.test(w)) : [];
    const db = getDb();
    const at = now();
    for (const secret of list) {
      const [rows] = await db.execute(
        'SELECT id, email FROM billing_signin_codes WHERE wait_hash = ? AND used_at IS NULL AND approved_at > ?', [hashWait(secret), at - CODE_TTL_MS]);
      if (!rows.length) continue;
      const [used] = await db.execute('UPDATE billing_signin_codes SET used_at = ? WHERE id = ? AND used_at IS NULL', [at, rows[0].id]);
      if (!used.affectedRows) continue;
      const [customers] = await db.execute('SELECT stripe_customer_id FROM billing_customers WHERE email = ?', [rows[0].email]);
      if (customers.length) return { customerId: customers[0].stripe_customer_id };
    }
    return { waiting: true };
  }

  return { start, verify, approve, wait, drain, purge };
}

// HTTP status and JSON body for each non-success outcome.
const RESPONSES = {
  ok: [200, { ok: true }],
  limited: [429, { error: 'rate_limited' }],
  invalid: [400, { error: 'invalid_request' }],
  rate_limited: [429, { error: 'rate_limited' }],
  code_wrong: [401, { error: 'code_wrong' }],
  code_expired: [410, { error: 'code_expired' }],
};

module.exports = { createSigninCode, normalizeEmail, RESPONSES, REQUEST_REF, CODE_TTL_MS, MAX_ATTEMPTS, KEEP_ROWS_MS, EMAIL_WINDOW_MS };
