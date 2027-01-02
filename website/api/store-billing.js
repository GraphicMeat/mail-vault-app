// App Store and Google Play receipt verification for the phone app, plus the two
// store webhooks that keep `store_subscriptions` current.
//
//   POST /api/billing/store/apple/verify    {signedTransaction, installId, restore?, signedAppTransaction?}
//   POST /api/billing/store/google/verify   {purchaseToken, productId, installId, restore?}
//   POST /api/billing/store/account         {installId} -> {purchaseId}
//   POST /api/billing/store/apple/notifications  {signedPayload}   (ASSN v2)
//   POST /api/billing/store/google/rtdn          Pub/Sub push, OIDC bearer
//
// Phone contract (src-mobile-engine billing_client.rs):
//   200 {entitled, source, expiresMs, productId, trial, autoRenew}
//                                       valid receipt, entitled or not (expired and on hold answer
//                                       200 entitled:false; a payment that failed keeps Premium
//                                       through the store's grace period, whose end is expiresMs).
//                                       autoRenew null: the store has not said
//   4xx {error}                         receipt refused: the phone drops it and Premium
//   429                                 rate limited (server.js limiter): cache kept
//   5xx {error}                         our side or the store failed: cache kept
// A misconfigured server must answer 5xx, never 4xx, or every phone loses Premium.
//
// Who bought: nobody knows. Before the store sheet opens the phone asks `store/account` for its
// purchase id, a random UUID of its anonymous account (`store_accounts`: an id, the install that
// asked, no name, no address). The purchase carries it (Apple appAccountToken, Google
// obfuscatedExternalAccountId), so a receipt or a store notice names the account by itself. Anyone
// holding a receipt can read the purchase id: it only names the account, the install id posted
// beside it is the proof. Purchases made before that carry a one-way hash of the install id
// (appleAccountToken, obfuscatedAccountId). The install that bought always passes. A different install passes when
// it is a live member of the purchase's install set (seen within INSTALL_IDLE_MS). Otherwise
// it is refused 403 wrong_account unless the call says `restore: true` (the user tapped
// Restore) AND, for Apple, proves the account (ruling P9):
//   - Apple, the transaction carries appTransactionId (purchases from iOS 18.4 on): the call
//     must carry `signedAppTransaction`, the StoreKit 2 AppTransaction JWS of the same Apple
//     account, verified like a transaction, with the same appTransactionId. Missing or
//     different: 403 wrong_account.
//   - Apple without appTransactionId, and Google: the cap below is the only limit.
// A restore that passes joins the set, unless the set already holds
// MAX_INSTALLS_PER_PURCHASE live installs: 409 install_limit. Nobody is evicted. An install
// unseen for INSTALL_IDLE_MS stops counting toward the cap but stays in the set: once admitted,
// an install is never answered wrong_account. Its next call (with or without the flag) is
// answered with the current state and counts again, unless the live installs fill the set
// meanwhile: then 409 install_limit, and the phone keeps its receipt and cache.
// Joining is INSERT-then-count: a join that finds the set over the cap afterwards (two
// restores raced) takes itself back out and answers 409.
//
// Environments: APPLE_IAP_ENV (Production, the default, or Sandbox) is the main one; a
// Production server also accepts Sandbox receipts unless APPLE_IAP_ALLOW_SANDBOX=0 (App
// Review, TestFlight and sandbox testers buy in Sandbox against the shipped server), and Play
// license-tester purchases unless GOOGLE_PLAY_ALLOW_TEST=0. The row records the environment.
// Any other APPLE_IAP_ENV answers 503 not_configured.
//
// Replay protection is the store's signature plus the claims (bundle, product, install
// id, environment), not one-time use: the phone re-posts its last accepted receipt on
// every refresh, and gets the CURRENT state of that subscription back.
//
// Apple: the JWS is verified by its x5c chain up to the bundled Apple Root CA G3
// (fingerprint pinned), with the Apple marker OIDs on leaf and intermediate, ES256 with
// raw r||s signatures. Certificate validity is checked at the payload's signedDate, as
// Apple's own library does without online checks, so an older stored receipt stays
// verifiable after its leaf certificate expires.
// Google: subscriptionsv2 is fetched on every verify and RTDN; it is the current state of
// the token fetched, taken wholesale for the chain's current token (a refund shows only as
// EXPIRED with the expiry moved back).
// No secret is logged. Only node crypto, no dependencies.
const crypto = require('crypto');
const fs = require('fs');
const pathMod = require('path');

const BUNDLE_ID = 'com.mailvault.app';
// Console layout (ruling P6), the same two ids on both platforms: App Store Connect has
// one subscription group with two subscriptions (monthly, yearly); Google Play has TWO
// subscriptions (not one subscription with two base plans) with these product ids, one
// base plan each. Play's subscriptionId is therefore the product id.
const PRODUCT_IDS = new Set(['com.mailvault.app.premium.monthly', 'com.mailvault.app.premium.yearly']);
const APPLE_ROOT_G3_SHA256 = '63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79';
const APPLE_ROOT_PATH = pathMod.join(__dirname, 'apple-root-ca-g3.pem');
const OID_APPLE_LEAF = '1.2.840.113635.100.6.11.1';
const OID_APPLE_INTERMEDIATE = '1.2.840.113635.100.6.2.1';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const GOOGLE_API = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${BUNDLE_ID}/purchases`;
const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

const MAX_SIGNED_TRANSACTION = 16 * 1024;
const MAX_SIGNED_PAYLOAD = 60 * 1024;
// store_subscriptions.original_id / latest_token are VARCHAR(512).
const MAX_PURCHASE_TOKEN = 512;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[A-Za-z0-9._-]+$/;
const B64URL_RE = /^[A-Za-z0-9_-]*$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_MIN_REFETCH_MS = 5 * 60 * 1000;
const TOKEN_EARLY_MS = 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 10 * 1000;

// One purchase can serve this many installs (restore on a new phone); a restore beyond it is
// refused 409, nobody is evicted. Same limit as the web device limit. The purchasing install
// itself is never refused for the limit.
const MAX_INSTALLS_PER_PURCHASE = 5;
// An install not seen (no verify or refresh) for this long no longer counts.
const INSTALL_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

const TERMINAL = new Set(['revoked', 'refunded']);

// A refusal answers 4xx; Unavailable answers 5xx (the phone keeps its cache).
class Refusal extends Error {
  constructor(code, status = 403) { super(code); this.code = code; this.status = status; }
}
class Unavailable extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}
const refuse = (code) => new Refusal(code);
const installLimit = () => new Refusal('install_limit', 409);
const badRequest = () => new Refusal('invalid_request', 400);

// DER TLV of an OBJECT IDENTIFIER, e.g. 1.2.840.113635.100.6.11.1 -> 06 0a 2a 86 48 ...
function derOid(dotted) {
  const arcs = dotted.split('.').map(Number);
  const body = [40 * arcs[0] + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const bytes = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) bytes.unshift((v & 0x7f) | 0x80);
    body.push(...bytes);
  }
  return Buffer.from([0x06, body.length, ...body]);
}
const LEAF_MARKER = derOid(OID_APPLE_LEAF);
const INTERMEDIATE_MARKER = derOid(OID_APPLE_INTERMEDIATE);

// node's X509Certificate exposes no arbitrary extensions; the marker's DER encoding in the
// certificate is the check (the chain to the pinned root is what makes it trustworthy).
const hasMarker = (cert, marker) => cert.raw.indexOf(marker) !== -1;

/** Loads the bundled Apple Root CA G3 and refuses any file that is not it. */
function loadAppleRoot(file = APPLE_ROOT_PATH) {
  const cert = new crypto.X509Certificate(fs.readFileSync(file));
  if (cert.fingerprint256 !== APPLE_ROOT_G3_SHA256) {
    throw new Error('Apple root certificate fingerprint mismatch');
  }
  return cert;
}

/**
 * StoreKit's appAccountToken for an install: the first 16 bytes of
 * SHA-256("mailvault/appAccountToken/v1:" + lowercase UUID) as an RFC 9562 version 8 UUID,
 * lowercase. One way, so a receipt never gives away the install id (the engine's
 * premium::apple_account_token makes the same value; both pin a test vector).
 */
function appleAccountToken(installId) {
  const h = crypto.createHash('sha256').update(`mailvault/appAccountToken/v1:${String(installId).toLowerCase()}`).digest().subarray(0, 16);
  h[6] = (h[6] & 0x0f) | 0x80;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Play's obfuscatedAccountId for an install: lowercase hex SHA-256 of the lowercase UUID. */
const obfuscatedAccountId = (installId) => crypto.createHash('sha256').update(String(installId).toLowerCase()).digest('hex');

function b64urlJson(part) {
  if (typeof part !== 'string' || !part || !B64URL_RE.test(part)) throw refuse('invalid_signature');
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch {
    throw refuse('invalid_signature');
  }
}

const certTime = (cert, which) => {
  const d = cert[`${which}Date`];
  return d instanceof Date ? d.getTime() : Date.parse(cert[which]);
};
const validAt = (cert, at) => at >= certTime(cert, 'validFrom') && at <= certTime(cert, 'validTo');

/**
 * Verifies an App Store JWS (transaction, renewal info, notification or AppTransaction) and
 * returns its payload. Throws Refusal('invalid_signature') on anything wrong with it.
 * `signedAtOf(payload)` picks the signing time the certificates must be valid at; default
 * the payload's signedDate (an AppTransaction has receiptCreationDate instead).
 */
function verifyAppleJws(token, roots, now, signedAtOf = (p) => p.signedDate) {
  const fail = () => refuse('invalid_signature');
  if (typeof token !== 'string') throw fail();
  const parts = token.split('.');
  if (parts.length !== 3) throw fail();
  const header = b64urlJson(parts[0]);
  if (header.alg !== 'ES256') throw fail();
  const x5c = header.x5c;
  if (!Array.isArray(x5c) || x5c.length !== 3 || !x5c.every((c) => typeof c === 'string' && B64_RE.test(c))) throw fail();

  let leaf; let intermediate;
  try {
    leaf = new crypto.X509Certificate(Buffer.from(x5c[0], 'base64'));
    intermediate = new crypto.X509Certificate(Buffer.from(x5c[1], 'base64'));
  } catch {
    throw fail();
  }
  // The presented root (x5c[2]) is never trusted: the intermediate must be issued and
  // signed by one of OUR roots.
  const root = roots.find((r) => {
    try { return intermediate.checkIssued(r) && intermediate.verify(r.publicKey); } catch { return false; }
  });
  if (!root) throw fail();
  let leafOk = false;
  try { leafOk = leaf.checkIssued(intermediate) && leaf.verify(intermediate.publicKey); } catch { leafOk = false; }
  if (!leafOk) throw fail();
  if (intermediate.ca !== true || leaf.ca !== false) throw fail();
  if (!hasMarker(leaf, LEAF_MARKER) || !hasMarker(intermediate, INTERMEDIATE_MARKER)) throw fail();

  const key = leaf.publicKey;
  if (key.asymmetricKeyType !== 'ec' || !key.asymmetricKeyDetails || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw fail();
  if (!B64URL_RE.test(parts[2])) throw fail();
  const sig = Buffer.from(parts[2], 'base64url');
  if (sig.length !== 64) throw fail();
  let ok = false;
  try {
    ok = crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, sig);
  } catch { ok = false; }
  if (!ok) throw fail();

  const payload = b64urlJson(parts[1]);
  const signedAt = signedAtOf(payload);
  if (!Number.isFinite(signedAt) || signedAt > now + CLOCK_SKEW_MS) throw fail();
  if (![leaf, intermediate, root].every((c) => validAt(c, signedAt))) throw fail();
  return payload;
}

/**
 * Folds an incoming observation into the stored row. Authorities:
 *   'receipt'  a JWS the phone posted (may be old: it never lowers expiry or undoes a refund)
 *   'fetch'    Google's subscriptionsv2 answer for an older token of the chain
 *   'current'  Google's subscriptionsv2 answer for the chain's current token: taken as is,
 *              a lower expiry too (a refund or revocation shows only as EXPIRED with the
 *              expiry moved back); a recorded refund still stays unless the expiry rose
 *   'notice'   a store notification with an explicit status
 *   'reversal' Apple REFUND_REVERSED: the only thing that lifts a refund at the same expiry
 * The latest expiry wins. A refund or revocation always lands.
 *
 * After a refund the store may sell a shorter plan under the same id (Apple keeps
 * originalTransactionId): a purchase made later than the refunded one is taken whole, although it
 * ends sooner. From then on the refunded transaction's own receipts and notices are an older
 * purchase, and only a reversal of the refund counts.
 */
const olderPurchase = (at, row) => !!at && !!row.purchasedAt && at < row.purchasedAt;

function mergeState(row, inc, authority) {
  if (!row) return { ...inc };
  const next = { ...row, installId: row.installId || inc.installId || null, accountId: row.accountId || inc.accountId || null };
  const plan = () => ({
    expiresMs: inc.expiresMs, status: inc.status, productId: inc.productId, environment: inc.environment,
    trial: inc.trial ?? null, autoRenew: inc.autoRenew ?? null, graceUntil: inc.graceUntil ?? null,
    purchasedAt: inc.purchasedAt ?? null,
  });
  if (authority !== 'reversal' && olderPurchase(inc.purchasedAt, row)) return next;
  // A row from an older server does not say when its purchase was made: later than the refund was written.
  if (TERMINAL.has(row.status) && !TERMINAL.has(inc.status) && authority !== 'reversal'
    && inc.purchasedAt > (row.purchasedAt ?? row.updatedAt ?? Infinity)) {
    Object.assign(next, plan());
    if (inc.latestToken) next.latestToken = inc.latestToken;
    return next;
  }
  if (authority === 'current' && !(TERMINAL.has(row.status) && inc.expiresMs <= row.expiresMs)) {
    Object.assign(next, plan());
    if (inc.latestToken) next.latestToken = inc.latestToken;
    return next;
  }
  if (inc.expiresMs > row.expiresMs) {
    Object.assign(next, plan());
    if (inc.latestToken) next.latestToken = inc.latestToken;
    return next;
  }
  if (inc.expiresMs === row.expiresMs) next.purchasedAt = row.purchasedAt ?? inc.purchasedAt ?? null;
  if (TERMINAL.has(inc.status)) {
    next.status = inc.status;
  } else if (inc.expiresMs === row.expiresMs) {
    // A receipt says whether its period is a trial, never whether it renews: what a notice said stays.
    next.trial = inc.trial ?? row.trial ?? null;
    next.autoRenew = inc.autoRenew ?? row.autoRenew ?? null;
    if (authority === 'reversal' || (authority !== 'receipt' && !TERMINAL.has(row.status))) {
      next.status = inc.status;
      next.graceUntil = inc.graceUntil ?? null;
    }
  }
  return next;
}

// When Premium ends: the paid period, or the grace period after a payment that failed. Play moves
// the expiry itself through its grace period, Apple names the end beside it.
const endsAt = (state) => (state.status === 'grace' ? Math.max(state.expiresMs, state.graceUntil || 0) : state.expiresMs);
const entitledNow = (state, now) => (state.status === 'active' || state.status === 'grace') && endsAt(state) > now;

/**
 * @param {object} deps
 * @param {() => {execute: Function}} deps.getDb   mysql2 pool (lazy)
 * @param {typeof fetch} deps.fetch
 * @param {() => number} [deps.now]
 * @param {import('crypto').X509Certificate[] | null} deps.appleRoots  null: Apple answers 503
 * @param {object} [deps.env]   APPLE_IAP_ENV, APPLE_IAP_ALLOW_SANDBOX, GOOGLE_PLAY_ALLOW_TEST,
 *                              GOOGLE_PLAY_SA_JSON, GOOGLE_RTDN_AUDIENCE, GOOGLE_RTDN_SA_EMAIL
 * @param {(msg: string) => void} [deps.logError]
 */
function createStoreBilling({
  getDb, fetch, now = Date.now, appleRoots, env = process.env, logError = (m) => console.error(m),
}) {
  const roots = Array.isArray(appleRoots) && appleRoots.length ? appleRoots : null;
  let accessToken = null;    // { token, expiresAt, key }
  let jwks = null;           // { keys: Map<kid, KeyObject>, fetchedAt }
  let jwksPending = null;

  let saCache = null;         // { raw, sa } or { raw, bad: true }

  // On unless explicitly '0'.
  const sandboxAllowed = () => env.APPLE_IAP_ALLOW_SANDBOX !== '0';
  const playTestAllowed = () => env.GOOGLE_PLAY_ALLOW_TEST !== '0';
  // The environments Apple receipts may come from. A misconfiguration is our fault: 503.
  function appleEnvironments() {
    const main = env.APPLE_IAP_ENV || 'Production';
    if (main === 'Sandbox') return new Set(['Sandbox']);
    if (main !== 'Production') throw new Unavailable('not_configured', 503);
    return new Set(sandboxAllowed() ? ['Production', 'Sandbox'] : ['Production']);
  }

  // ------------------------------------------------------------------ storage
  // TINYINT NULL and back: null is "the store has not said".
  const flag = (v) => (v == null ? null : !!v);
  const bit = (v) => (v == null ? null : Number(!!v));
  const details = (st) => [st.accountId ?? null, bit(st.trial), bit(st.autoRenew), st.graceUntil ?? null, st.purchasedAt ?? null];

  async function accountBy(column, value) {
    const [rows] = await getDb().execute(`SELECT id, purchase_id, install_id FROM store_accounts WHERE ${column} = ?`, [value]);
    return rows[0] || null;
  }
  // The account a purchase names, or null (a purchase from before purchase ids).
  const accountOf = async (purchaseId) => (typeof purchaseId === 'string' && UUID_RE.test(purchaseId)
    ? accountBy('purchase_id', purchaseId.toLowerCase()) : null);

  /** The purchase id of an install's anonymous account, made on the first ask. */
  function storeAccount(body) {
    return answer('account', async () => {
      const { installId } = body || {};
      if (typeof installId !== 'string' || !UUID_RE.test(installId)) throw badRequest();
      const install = installId.toLowerCase();
      const known = await accountBy('install_id', install);
      if (known) return [200, { purchaseId: known.purchase_id }];
      await getDb().execute('INSERT IGNORE INTO store_accounts (purchase_id, install_id, created_at) VALUES (?, ?, ?)', [crypto.randomUUID(), install, now()]);
      return [200, { purchaseId: (await accountBy('install_id', install)).purchase_id }];
    });
  }

  async function findRow(platform, id) {
    const [rows] = await getDb().execute(
      'SELECT id, original_id, install_id, product_id, expires_at, status, environment, latest_token, account_id, trial, auto_renew, grace_until, purchased_at, updated_at FROM store_subscriptions WHERE platform = ? AND (original_id = ? OR latest_token = ?) ORDER BY expires_at DESC LIMIT 1',
      [platform, id, id],
    );
    if (!rows.length) return null;
    const r = rows[0];
    return {
      id: r.id, originalId: r.original_id, installId: r.install_id, productId: r.product_id,
      expiresMs: Number(r.expires_at), status: r.status, environment: r.environment, latestToken: r.latest_token,
      accountId: r.account_id ?? null, trial: flag(r.trial), autoRenew: flag(r.auto_renew),
      graceUntil: r.grace_until == null ? null : Number(r.grace_until),
      purchasedAt: r.purchased_at == null ? null : Number(r.purchased_at), updatedAt: Number(r.updated_at),
    };
  }

  // Reads, merges and writes one subscription. Returns the stored state.
  async function record(platform, originalId, lookupIds, inc, authority, attempt = 0) {
    let row = null;
    for (const id of lookupIds) {
      if (!id) continue;
      row = await findRow(platform, id);
      if (row) break;
    }
    const at = now();
    if (!row) {
      const s = { ...inc };
      const [res] = await getDb().execute(
        'INSERT IGNORE INTO store_subscriptions (platform, original_id, install_id, product_id, expires_at, status, environment, latest_token, account_id, trial, auto_renew, grace_until, purchased_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [platform, originalId, s.installId || null, s.productId, s.expiresMs, s.status, s.environment, s.latestToken || null, ...details(s), at],
      );
      if (res.affectedRows) return { ...s, id: res.insertId };
      if (attempt > 0) throw new Error('store_subscriptions insert raced twice');
      return record(platform, originalId, [originalId, ...lookupIds], inc, authority, attempt + 1);
    }
    const next = mergeState(row, inc, authority);
    const changed = ['installId', 'productId', 'expiresMs', 'status', 'environment', 'latestToken', 'accountId', 'trial', 'autoRenew', 'graceUntil', 'purchasedAt']
      .some((k) => (next[k] ?? null) !== (row[k] ?? null));
    if (changed) {
      await getDb().execute(
        'UPDATE store_subscriptions SET install_id = ?, product_id = ?, expires_at = ?, status = ?, environment = ?, latest_token = ?, account_id = ?, trial = ?, auto_renew = ?, grace_until = ?, purchased_at = ?, updated_at = ? WHERE id = ?',
        [next.installId || null, next.productId, next.expiresMs, next.status, next.environment, next.latestToken || null, ...details(next), at, row.id],
      );
    }
    return next;
  }

  // Every install of a purchase's set, idle ones included: [{installId, lastSeen}].
  async function installSet(subId) {
    const [rows] = await getDb().execute(
      'SELECT install_id, last_seen_at FROM store_subscription_installs WHERE subscription_id = ?',
      [subId],
    );
    return rows.map((r) => ({ installId: r.install_id, lastSeen: Number(r.last_seen_at) }));
  }
  const isLive = (m, at) => m.lastSeen > at - INSTALL_IDLE_MS;
  async function liveCount(subId) {
    const [rows] = await getDb().execute(
      'SELECT COUNT(*) AS n FROM store_subscription_installs WHERE subscription_id = ? AND last_seen_at > ?',
      [subId, now() - INSTALL_IDLE_MS],
    );
    return Number(rows[0].n);
  }
  // Adds an install to a purchase's set or refreshes its last_seen_at. Never evicts.
  async function touchInstall(subId, installId) {
    await getDb().execute(
      'INSERT INTO store_subscription_installs (subscription_id, install_id, last_seen_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE last_seen_at = VALUES(last_seen_at)',
      [subId, installId, now()],
    );
  }

  /**
   * Admits an install the receipt does not name (the purchasing install never comes here).
   * A live member passes, whatever the flag: the proof gates joining, not staying (a member
   * refused here would lose Premium on a plain Restore tap). An idle member (admitted once,
   * unseen for INSTALL_IDLE_MS) passes too, with or without the flag, when the live installs
   * leave it room; else 409 install_limit. Anyone else: restore must be `true`, then `prove()`
   * (Apple account proof) runs, then the cap: a full set refuses 409 install_limit and nobody
   * is evicted. Runs before anything is written. Returns what `settleJoin` needs after the
   * install is written: null for a live member (nothing to check), else `{previous}` (the idle
   * member's last_seen_at, or null for a new install).
   * @param {{id: number} | null} row  the purchase's row, null when not yet recorded
   */
  async function admitForeign(row, installId, restore, prove) {
    const set = row ? await installSet(row.id) : [];
    const at = now();
    const self = set.find((m) => m.installId === installId);
    if (self && isLive(self, at)) return null;
    const live = set.filter((m) => isLive(m, at)).length;
    if (!self) {
      if (restore !== true) throw refuse('wrong_account');
      if (prove) prove();
    }
    if (live >= MAX_INSTALLS_PER_PURCHASE) throw installLimit();
    return { previous: self ? self.lastSeen : null };
  }
  // After a join was written: a set over the cap means a concurrent join won the last place.
  // This one takes itself back out (a new install's row goes, an idle member's last_seen_at is
  // put back) and answers 409.
  async function settleJoin(subId, installId, join) {
    if (!join) return;
    if (await liveCount(subId) <= MAX_INSTALLS_PER_PURCHASE) return;
    if (join.previous === null) {
      await getDb().execute(
        'DELETE FROM store_subscription_installs WHERE subscription_id = ? AND install_id = ?',
        [subId, installId],
      );
    } else {
      await getDb().execute(
        'UPDATE store_subscription_installs SET last_seen_at = ? WHERE subscription_id = ? AND install_id = ?',
        [join.previous, subId, installId],
      );
    }
    throw installLimit();
  }

  async function seen(eventId) {
    const [rows] = await getDb().execute('SELECT event_id FROM processed_store_events WHERE event_id = ?', [eventId]);
    return rows.length > 0;
  }
  async function markSeen(eventId, platform) {
    await getDb().execute(
      'INSERT IGNORE INTO processed_store_events (event_id, platform, processed_at) VALUES (?, ?, ?)',
      [eventId, platform, now()],
    );
  }

  // Wraps a handler: Refusal -> its 4xx, Unavailable -> its 5xx, anything else -> 500.
  async function answer(tag, fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof Refusal) return [err.status, { error: err.code }];
      if (err instanceof Unavailable) {
        if (err.status >= 500 && err.code !== 'not_configured') logError(`[store/${tag}] ${err.code}`);
        return [err.status, { error: err.code }];
      }
      logError(`[store/${tag}] ${err && (err.code || err.message)}`);
      return [500, { error: 'server_error' }];
    }
  }
  const verdict = (source, state) => {
    if (TERMINAL.has(state.status)) throw refuse('revoked');
    return [200, {
      entitled: entitledNow(state, now()), source, expiresMs: endsAt(state), productId: state.productId, trial: !!state.trial, autoRenew: state.autoRenew ?? null,
    }];
  };

  // ------------------------------------------------------------------ Apple
  function appleTransaction(token) {
    const t = verifyAppleJws(token, roots, now());
    if (t.bundleId !== BUNDLE_ID) throw refuse('wrong_bundle');
    if (!PRODUCT_IDS.has(t.productId)) throw refuse('wrong_product');
    if (!appleEnvironments().has(t.environment)) throw refuse('wrong_environment');
    if (typeof t.originalTransactionId !== 'string' || !t.originalTransactionId
      || !Number.isFinite(t.expiresDate)) throw refuse('invalid_receipt');
    return t;
  }
  // The StoreKit 2 AppTransaction JWS (App Store Server Library AppTransaction model: its
  // environment field is `receiptType`, its signing time `receiptCreationDate`, the time
  // Apple's verifyAndDecodeAppTransaction checks the chain at; now when absent).
  function appleAppTransaction(token) {
    const a = verifyAppleJws(token, roots, now(), (p) => (p.receiptCreationDate === undefined ? now() : p.receiptCreationDate));
    // A transaction JWS is signed by the same kind of leaf and carries the same
    // appTransactionId: it must not pass as the account proof.
    if (a.transactionId !== undefined || a.originalTransactionId !== undefined || a.environment !== undefined) {
      throw refuse('wrong_account');
    }
    if (a.bundleId !== BUNDLE_ID) throw refuse('wrong_bundle');
    if (!appleEnvironments().has(a.receiptType)) throw refuse('wrong_environment');
    return a;
  }

  // `installId`: the purchasing install, known only once it posted its own receipt (the
  // receipt never carries it).
  const appleState = (t, status, { installId = null, account = null, renewal = null } = {}) => ({
    expiresMs: t.expiresDate,
    status: status || (t.revocationDate ? 'revoked' : 'active'),
    productId: t.productId,
    environment: t.environment,
    installId,
    latestToken: null,
    accountId: account ? account.id : null,
    trial: t.offerType === 1 && t.offerDiscountType === 'FREE_TRIAL',
    autoRenew: renewal && renewal.autoRenewStatus !== undefined ? renewal.autoRenewStatus === 1 : null,
    graceUntil: renewal && Number.isFinite(renewal.gracePeriodExpiresDate) ? renewal.gracePeriodExpiresDate : null,
    purchasedAt: Number.isFinite(t.purchaseDate) ? t.purchaseDate : null,
  });

  function appleVerify(body) {
    return answer('apple/verify', async () => {
      const { signedTransaction, installId, restore, signedAppTransaction } = body || {};
      if (typeof signedTransaction !== 'string' || !signedTransaction || signedTransaction.length > MAX_SIGNED_TRANSACTION
        || typeof installId !== 'string' || !UUID_RE.test(installId)
        || (signedAppTransaction !== undefined && signedAppTransaction !== null
          && (typeof signedAppTransaction !== 'string' || signedAppTransaction.length > MAX_SIGNED_TRANSACTION))) throw badRequest();
      if (!roots) throw new Unavailable('not_configured', 503);
      const t = appleTransaction(signedTransaction);
      // A revoked transaction is Apple's signed word: recorded whoever posts it, so the same
      // transaction's older JWS cannot answer entitled. Only for the row's latest period (an
      // expiry at or above the row's): the revocation of an earlier, refunded period is refused
      // without touching the row, so it never ends a later paid one (ruling R-A1). Unverified:
      // whether Apple sets revocationDate on the monthly transaction a yearly upgrade replaced.
      if (t.revocationDate) {
        const row = await findRow('apple', t.originalTransactionId);
        if (!row || (!olderPurchase(t.purchaseDate, row) && t.expiresDate >= row.expiresMs)) {
          await record('apple', t.originalTransactionId, [t.originalTransactionId], appleState(t), 'receipt');
        }
        throw refuse('revoked');
      }
      const install = installId.toLowerCase();
      const account = await accountOf(t.appAccountToken);
      const own = account ? account.install_id === install
        : typeof t.appAccountToken === 'string' && t.appAccountToken.toLowerCase() === appleAccountToken(install);
      let join = null;
      if (!own) {
        // Same Apple account: the AppTransaction's appTransactionId is the account's id for
        // this app. A transaction without one (bought before iOS 18.4) has only the cap.
        const accountId = typeof t.appTransactionId === 'string' && t.appTransactionId ? t.appTransactionId : null;
        const prove = accountId && (() => {
          if (typeof signedAppTransaction !== 'string' || !signedAppTransaction) throw refuse('wrong_account');
          const a = appleAppTransaction(signedAppTransaction);
          if (a.appTransactionId !== accountId) throw refuse('wrong_account');
        });
        join = await admitForeign(await findRow('apple', t.originalTransactionId), install, restore, prove);
      }
      // The row names the purchasing install only (a restoring install is in the set).
      const state = await record('apple', t.originalTransactionId, [t.originalTransactionId], appleState(t, null, { installId: own ? install : null, account }), 'receipt');
      await touchInstall(state.id, install);
      await settleJoin(state.id, install, join);
      return verdict('apple', state);
    });
  }

  // notificationType -> [status for the transaction, authority]
  function appleNoticeStatus(type, subtype, t, renewal) {
    switch (type) {
      case 'REFUND': return ['refunded', 'notice'];
      case 'REVOKE': return ['revoked', 'notice'];
      case 'REFUND_REVERSED': return ['active', 'reversal'];
      case 'EXPIRED':
      case 'GRACE_PERIOD_EXPIRED': return ['expired', 'notice'];
      case 'DID_FAIL_TO_RENEW': return [subtype === 'GRACE_PERIOD' ? 'grace' : 'on_hold', 'notice'];
      default:
        if (t.revocationDate) return ['revoked', 'notice'];
        // Something else said (auto-renewal turned off) while a failed payment is in its grace period.
        return [renewal && renewal.gracePeriodExpiresDate > now() && t.expiresDate <= now() ? 'grace' : 'active', 'notice'];
    }
  }

  function appleNotification(body) {
    return answer('apple/notifications', async () => {
      const signedPayload = body && body.signedPayload;
      if (typeof signedPayload !== 'string' || !signedPayload || signedPayload.length > MAX_SIGNED_PAYLOAD) throw badRequest();
      if (!roots) throw new Unavailable('not_configured', 503);
      let n;
      try {
        n = verifyAppleJws(signedPayload, roots, now());
      } catch (err) {
        if (err instanceof Refusal) throw new Refusal(err.code, 400);
        throw err;
      }
      if (typeof n.notificationUUID !== 'string' || !n.notificationUUID || n.notificationUUID.length > 200) throw badRequest();
      const data = n.data && typeof n.data === 'object' ? n.data : null;
      // Another app or an environment this server does not serve: acknowledge, record nothing.
      if (!data || data.bundleId !== BUNDLE_ID || !appleEnvironments().has(data.environment)) return [200, { ok: true }];
      const eventId = `apple:${n.notificationUUID}`;
      if (await seen(eventId)) return [200, { ok: true }];

      if (typeof data.signedTransactionInfo === 'string' && data.signedTransactionInfo) {
        let t;
        let renewal = null;
        try {
          t = verifyAppleJws(data.signedTransactionInfo, roots, now());
          if (typeof data.signedRenewalInfo === 'string' && data.signedRenewalInfo) renewal = verifyAppleJws(data.signedRenewalInfo, roots, now());
        } catch (err) {
          if (err instanceof Refusal) throw new Refusal(err.code, 400);
          throw err;
        }
        const usable = t.bundleId === BUNDLE_ID && PRODUCT_IDS.has(t.productId)
          && t.environment === data.environment && typeof t.originalTransactionId === 'string'
          && t.originalTransactionId && Number.isFinite(t.expiresDate);
        if (usable) {
          const [status, authority] = appleNoticeStatus(n.notificationType, n.subtype, t, renewal);
          // A refund of an earlier period never ends a later paid one (ruling R-A1, as in verify).
          const row = TERMINAL.has(status) ? await findRow('apple', t.originalTransactionId) : null;
          if (!row || (!olderPurchase(t.purchaseDate, row) && t.expiresDate >= row.expiresMs)) {
            await record('apple', t.originalTransactionId, [t.originalTransactionId], appleState(t, status, { account: await accountOf(t.appAccountToken), renewal }), authority);
          }
        }
      }
      await markSeen(eventId, 'apple');
      return [200, { ok: true }];
    });
  }

  // ------------------------------------------------------------------ Google
  // Parsed once per value of the env setting (a path is read once too).
  function serviceAccount() {
    const raw = env.GOOGLE_PLAY_SA_JSON;
    if (!raw || typeof raw !== 'string') throw new Unavailable('not_configured', 503);
    if (!saCache || saCache.raw !== raw) {
      let sa = null;
      try {
        sa = JSON.parse(raw.trim().startsWith('{') ? raw : fs.readFileSync(raw, 'utf8'));
      } catch {
        sa = null;
      }
      const ok = sa && typeof sa.client_email === 'string' && typeof sa.private_key === 'string';
      saCache = ok ? { raw, sa } : { raw, bad: true };
    }
    if (saCache.bad) throw new Unavailable('not_configured', 503);
    return saCache.sa;
  }

  async function upstream(url, opts) {
    try {
      return await fetch(url, { ...opts, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS), redirect: 'error' });
    } catch {
      throw new Unavailable('upstream_error', 502);
    }
  }

  async function googleAccessToken() {
    const sa = serviceAccount();
    const at = now();
    if (accessToken && accessToken.key === sa.client_email && at < accessToken.expiresAt - TOKEN_EARLY_MS) return accessToken.token;
    const iat = Math.floor(at / 1000);
    const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
      iss: sa.client_email, scope: GOOGLE_SCOPE, aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600,
    })).toString('base64url');
    let sig;
    try {
      sig = crypto.sign('sha256', Buffer.from(`${head}.${claims}`), sa.private_key).toString('base64url');
    } catch {
      throw new Unavailable('not_configured', 503);
    }
    const res = await upstream(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${sig}`,
      }).toString(),
    });
    if (!res.ok) throw new Unavailable('upstream_error', 502);
    let out;
    try { out = await res.json(); } catch { throw new Unavailable('upstream_error', 502); }
    if (!out || typeof out.access_token !== 'string') throw new Unavailable('upstream_error', 502);
    const ttl = Number.isFinite(out.expires_in) ? out.expires_in : 3600;
    accessToken = { token: out.access_token, expiresAt: at + ttl * 1000, key: sa.client_email };
    return accessToken.token;
  }

  // -> the SubscriptionPurchaseV2, or null when Google does not know the token under our package.
  async function fetchSubscription(token) {
    const bearer = await googleAccessToken();
    const res = await upstream(`${GOOGLE_API}/subscriptionsv2/tokens/${encodeURIComponent(token)}`, {
      headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
    });
    if (res.status === 400 || res.status === 404 || res.status === 410) return null;
    if (res.status === 401) accessToken = null;
    if (!res.ok) throw new Unavailable('upstream_error', 502);
    try {
      const sub = await res.json();
      if (!sub || typeof sub !== 'object') throw new Error('shape');
      return sub;
    } catch {
      throw new Unavailable('upstream_error', 502);
    }
  }

  // False only when Google names other orders as the token's current ones.
  async function isCurrentOrder(token, orderId) {
    serviceAccount();
    const sub = await fetchSubscription(token);
    const items = Array.isArray(sub?.lineItems) ? sub.lineItems : [];
    const orders = [sub?.latestOrderId, ...items.map((li) => li?.latestSuccessfulOrderId)].filter(Boolean);
    return !orderId || !orders.length || orders.includes(orderId);
  }

  async function acknowledge(productId, token) {
    try {
      const bearer = await googleAccessToken();
      const res = await upstream(
        `${GOOGLE_API}/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(token)}:acknowledge`,
        { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: '{}' },
      );
      if (!res.ok) logError(`[store/google] acknowledge failed: ${res.status}`);
    } catch (err) {
      logError(`[store/google] acknowledge failed: ${err && err.code}`);
    }
  }

  const GOOGLE_STATES = {
    SUBSCRIPTION_STATE_ACTIVE: 'active',
    // auto-renew off: paid until expiryTime (spec: entitlement ends at the store's expiry)
    SUBSCRIPTION_STATE_CANCELED: 'active',
    SUBSCRIPTION_STATE_IN_GRACE_PERIOD: 'grace',
    SUBSCRIPTION_STATE_ON_HOLD: 'on_hold',
    SUBSCRIPTION_STATE_PAUSED: 'on_hold',
    SUBSCRIPTION_STATE_PENDING: 'on_hold',
    SUBSCRIPTION_STATE_EXPIRED: 'expired',
    SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED: 'expired',
  };

  // The line item for productId that ends last, or null.
  function lineOf(sub, productId) {
    const items = (Array.isArray(sub.lineItems) ? sub.lineItems : [])
      .filter((li) => li && li.productId === productId && Number.isFinite(Date.parse(li.expiryTime)));
    return items.sort((a, b) => Date.parse(b.expiryTime) - Date.parse(a.expiryTime))[0] || null;
  }
  function lineExpiry(sub, productId) {
    const line = lineOf(sub, productId);
    return line && Date.parse(line.expiryTime);
  }
  const googleAccount = (sub) => accountOf((sub.externalAccountIdentifiers || {}).obfuscatedExternalAccountId);

  function googleState(sub, productId, expiresMs, installId, account) {
    const line = lineOf(sub, productId) || {};
    return {
      accountId: account ? account.id : null,
      trial: !!(line.offerPhase && line.offerPhase.freeTrial),
      autoRenew: line.autoRenewingPlan ? line.autoRenewingPlan.autoRenewEnabled === true : null,
      graceUntil: null,
      purchasedAt: Date.parse(sub.startTime) || null,
      expiresMs,
      status: GOOGLE_STATES[sub.subscriptionState] || 'expired',
      productId,
      environment: sub.testPurchase ? 'Test' : 'Production',
      installId: installId || null,
      latestToken: null,
    };
  }

  const linkedOf = (sub) => (typeof sub.linkedPurchaseToken === 'string' && sub.linkedPurchaseToken ? sub.linkedPurchaseToken : null);
  // The row a token, or the token it replaced, already belongs to.
  async function googleRow(token, sub) {
    for (const id of [token, linkedOf(sub)]) {
      if (!id) continue;
      const row = await findRow('google', id);
      if (row) return row;
    }
    return null;
  }

  // `authority` 'fetch': a fetched token that is the chain's current one (the row's latest,
  // or the token that replaced it) is taken as is ('current').
  async function recordGoogle(token, sub, inc, authority) {
    const linked = linkedOf(sub);
    const row = await googleRow(token, sub);
    const current = !row || !row.latestToken || row.latestToken === token || (linked !== null && linked === row.latestToken);
    const how = authority === 'fetch' && current ? 'current' : authority;
    // The chain root.
    const root = row?.originalId || null;
    return record('google', root || linked || token, [token, linked], { ...inc, latestToken: token }, how);
  }

  const ackPending = (sub) => sub.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING';

  function googleVerify(body) {
    return answer('google/verify', async () => {
      const { purchaseToken, productId, installId, restore } = body || {};
      if (typeof purchaseToken !== 'string' || !purchaseToken || purchaseToken.length > MAX_PURCHASE_TOKEN
        || !TOKEN_RE.test(purchaseToken) || typeof productId !== 'string'
        || typeof installId !== 'string' || !UUID_RE.test(installId)) throw badRequest();
      if (!PRODUCT_IDS.has(productId)) throw refuse('wrong_product');
      serviceAccount();
      const sub = await fetchSubscription(purchaseToken);
      if (!sub) throw refuse('unknown_purchase');
      const expiresMs = lineExpiry(sub, productId);
      if (expiresMs === null) throw refuse('wrong_product');
      const ids = sub.externalAccountIdentifiers || {};
      const install = installId.toLowerCase();
      const account = await googleAccount(sub);
      const own = account ? account.install_id === install : ids.obfuscatedExternalAccountId === obfuscatedAccountId(installId);
      let join = null;
      if (!own) {
        // Google: the cap is the only limit on a restore. Play has no signed proof of the
        // Google account behind a purchase token without Play Integrity, which the owner
        // decided against (ruling P9 c): a leaked token unlocks at most
        // MAX_INSTALLS_PER_PURCHASE installs until they idle out.
        join = await admitForeign(await googleRow(purchaseToken, sub), install, restore, null);
      }
      if (sub.testPurchase && !playTestAllowed()) throw refuse('wrong_environment');

      // The row names the purchasing install only (a restoring install is in the set).
      const state = await recordGoogle(purchaseToken, sub, googleState(sub, productId, expiresMs, own ? install : null, account), 'fetch');
      await touchInstall(state.id, install);
      await settleJoin(state.id, install, join);
      // Acknowledged only after the purchase is recorded; a failed acknowledge is retried
      // on the next verify or RTDN (Play refunds after 3 days without one).
      if (ackPending(sub) && entitledNow(state, now())) await acknowledge(productId, purchaseToken);
      return verdict('google', state);
    });
  }

  // ------------------------------------------------------------------ RTDN
  async function loadJwks(force) {
    const at = now();
    if (jwks && !force && at - jwks.fetchedAt < JWKS_TTL_MS) return jwks;
    if (jwks && force && at - jwks.fetchedAt < JWKS_MIN_REFETCH_MS) return jwks;
    if (!jwksPending) {
      jwksPending = (async () => {
        const res = await upstream(GOOGLE_JWKS_URL, { headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Unavailable('upstream_error', 502);
        let doc;
        try { doc = await res.json(); } catch { throw new Unavailable('upstream_error', 502); }
        const keys = new Map();
        for (const k of (doc && Array.isArray(doc.keys) ? doc.keys : [])) {
          if (!k || k.kty !== 'RSA' || typeof k.kid !== 'string') continue;
          try { keys.set(k.kid, crypto.createPublicKey({ key: { kty: k.kty, n: k.n, e: k.e }, format: 'jwk' })); } catch { /* skip */ }
        }
        jwks = { keys, fetchedAt: now() };
        return jwks;
      })().finally(() => { jwksPending = null; });
    }
    return jwksPending;
  }

  // Verifies the Pub/Sub push OIDC token. Throws Refusal('unauthorized', 401).
  async function verifyPushToken(authorization, audience, email) {
    const deny = () => new Refusal('unauthorized', 401);
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) throw deny();
    const token = authorization.slice(7).trim();
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every((p) => p && B64URL_RE.test(p))) throw deny();
    let header; let claims;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      throw deny();
    }
    if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !claims || typeof claims !== 'object') throw deny();
    let set = await loadJwks(false);
    if (!set.keys.has(header.kid)) set = await loadJwks(true);
    const key = set.keys.get(header.kid);
    if (!key) throw deny();
    let ok = false;
    try {
      ok = crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    } catch { ok = false; }
    if (!ok) throw deny();
    const at = now();
    if (!GOOGLE_ISSUERS.has(claims.iss)) throw deny();
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(audience)) throw deny();
    if (claims.email !== email || claims.email_verified !== true) throw deny();
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= at - 60_000) throw deny();
    if (Number.isFinite(claims.iat) && claims.iat * 1000 > at + CLOCK_SKEW_MS) throw deny();
  }

  function googleRtdn({ authorization, body } = {}) {
    return answer('google/rtdn', async () => {
      const audience = env.GOOGLE_RTDN_AUDIENCE;
      const email = env.GOOGLE_RTDN_SA_EMAIL;
      if (!audience || !email) throw new Unavailable('not_configured', 503);
      await verifyPushToken(authorization, audience, email);

      const message = body && body.message;
      const messageId = message && (message.messageId || message.message_id);
      if (typeof messageId !== 'string' || !messageId || messageId.length > 200) return [200, { ok: true }];
      let data;
      try {
        data = JSON.parse(Buffer.from(String(message.data || ''), 'base64').toString('utf8'));
      } catch {
        return [200, { ok: true }];
      }
      if (!data || data.packageName !== BUNDLE_ID) return [200, { ok: true }];
      const eventId = `google:${messageId}`;
      if (await seen(eventId)) return [200, { ok: true }];

      const sn = data.subscriptionNotification;
      const voided = data.voidedPurchaseNotification;
      if (sn && typeof sn.purchaseToken === 'string' && TOKEN_RE.test(sn.purchaseToken)
        && sn.purchaseToken.length <= MAX_PURCHASE_TOKEN && PRODUCT_IDS.has(sn.subscriptionId)) {
        serviceAccount();
        const sub = await fetchSubscription(sn.purchaseToken);
        const expiresMs = sub && lineExpiry(sub, sn.subscriptionId);
        if (sub && expiresMs !== null) {
          const inc = googleState(sub, sn.subscriptionId, expiresMs, null, await googleAccount(sub));
          // 12 = SUBSCRIPTION_REVOKED (refund or revocation before expiry)
          const revoked = Number(sn.notificationType) === 12;
          if (revoked) inc.status = 'revoked';
          const state = await recordGoogle(sn.purchaseToken, sub, inc, revoked ? 'notice' : 'fetch');
          if (ackPending(sub) && entitledNow(state, now())) await acknowledge(sn.subscriptionId, sn.purchaseToken);
        }
      } else if (voided && typeof voided.purchaseToken === 'string' && Number(voided.productType) === 1) {
        // PRODUCT_TYPE_SUBSCRIPTION voided (refunded): mark the row, if we know it. Each renewal
        // has its own order, and a plan change its own token: only the current one ends Premium.
        const row = await findRow('google', voided.purchaseToken);
        if (row && (!row.latestToken || row.latestToken === voided.purchaseToken)
          && await isCurrentOrder(voided.purchaseToken, voided.orderId)) {
          await record('google', row.originalId, [row.originalId], { ...row, status: 'refunded' }, 'notice');
        }
      }
      await markSeen(eventId, 'google');
      return [200, { ok: true }];
    });
  }

  return { storeAccount, appleVerify, appleNotification, googleVerify, googleRtdn };
}

module.exports = {
  createStoreBilling,
  loadAppleRoot,
  verifyAppleJws,
  mergeState,
  derOid,
  obfuscatedAccountId,
  appleAccountToken,
  APPLE_ROOT_G3_SHA256,
  BUNDLE_ID,
  PRODUCT_IDS,
};
