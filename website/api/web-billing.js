// The web-first purchase path: checkout without a pre-entered email, the
// customer row made from the webhook, and the one-time token that activates a
// fresh install. Kept free of server.js so it can be tested with a fake Stripe
// client and a fake database (server.js cannot boot under vitest).
//
// Trial rule: one free yearly trial per customer. The app's checkout knows the
// email before Stripe does, so it decides up front. The web checkout does not,
// so the rule is enforced after payment: a web buyer whose email already had a
// subscription has the trial ended on the spot (trial_end: 'now').

const { checkoutTag } = require('./home-test');
const crypto = require('crypto');

const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{8,}$/;
const TOKEN_TTL_MS = 15 * 60_000;       // long enough to click through to the app, short enough to be worthless later
const SESSION_MAX_AGE_MS = 24 * 3600_000; // a Stripe session id is a bearer credential: stop minting after a day
const SWEEP_AFTER_MS = 24 * 3600_000;
const ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'landing', 'first_landing', 'first_touch'];
const ATTRIBUTION_COLUMN_MAX = 255;
const METADATA_VALUE_MAX = 500;         // Stripe's limit per metadata value

class ActivationError extends Error {
  constructor(code, status, message) {
    super(message || code);
    this.name = 'ActivationError';
    this.code = code;
    this.status = status;
  }
}

// Whether a Stripe status grants premium access.
function computePremiumAccess(status, cancelAtPeriodEnd, currentPeriodEnd) {
  if (['trialing', 'active', 'past_due'].includes(status)) return true;
  if (status === 'canceled' && currentPeriodEnd && new Date(currentPeriodEnd) > new Date()) return true;
  return false;
}

// Statuses Stripe goes on charging for.
const LIVE = new Set(['trialing', 'active', 'past_due']);

// A stored subscription whose current period was refunded in full (endRefundedPeriod). The next paid
// period ends later and counts again.
const isRefunded = (row) => !!row.refunded_until && !!row.current_period_end
  && new Date(row.current_period_end) <= new Date(row.refunded_until);

/** Whether a stored subscription grants Premium now. */
const subscriptionGrants = (row) => !isRefunded(row) && computePremiumAccess(row.status, row.cancel_at_period_end, row.current_period_end);

/**
 * The subscription that speaks for a customer: one that grants Premium before any that does not (a dead
 * yearly one can end later than the paid monthly one), then the one that ends last. Undefined for none.
 */
async function currentSubscription(db, billingCustomerId) {
  const [rows] = await db.execute('SELECT * FROM billing_subscriptions WHERE billing_customer_id = ? ORDER BY current_period_end DESC', [billingCustomerId]);
  const sub = rows.find(subscriptionGrants) || rows[0];
  // Refunded in full reads as ended, whatever Stripe still calls it.
  return sub && { ...sub, status: isRefunded(sub) ? 'canceled' : sub.status, premiumAccess: subscriptionGrants(sub) };
}

function attributionMetadata(attribution) {
  const out = {};
  for (const key of ATTRIBUTION_KEYS) {
    const value = attribution && attribution[key];
    if (typeof value === 'string' && value) out[key] = value.slice(0, METADATA_VALUE_MAX);
  }
  return out;
}

/**
 * Stripe Checkout params for a buyer who has not given us an email. Stripe asks
 * for it and creates the customer (subscription mode always does; customer_creation
 * is payment-mode only, so it must not be sent).
 */
function webSessionParams({ priceId, interval, trialDays, successUrl, cancelUrl, attribution, checkoutFields }) {
  const joiner = successUrl.includes('?') ? '&' : '?';
  const params = {
    mode: 'subscription',
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: `${successUrl}${joiner}session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: cancelUrl,
    // Monthly only; the yearly invoice covers 12 months, so a repeating coupon would be a free year.
    allow_promotion_codes: interval === 'monthly',
    metadata: { source: 'web', ...attributionMetadata(attribution) },
  };
  if (interval === 'yearly') params.subscription_data = { trial_period_days: trialDays };
  const tag = checkoutTag(attribution?.home_test);
  if (tag) {
    params.metadata.home_test = tag;
    params.subscription_data = { ...params.subscription_data, metadata: { home_test: tag } };
  }
  // Only accept the reference from the server. An unavailable analytics
  // store must never prevent checkout or change the subscription trial.
  let reference;
  try { reference = checkoutFields?.().metadata?.meatlytics_id; } catch { /* optional */ }
  if (reference) {
    params.metadata.meatlytics_id = reference;
    params.subscription_data ??= {};
    params.subscription_data.metadata ??= {};
    params.subscription_data.metadata.meatlytics_id = reference;
  }
  return params;
}

const emailOf = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');

// The row a Stripe customer belongs to: its own, or the one it is an alias of.
async function findBillingCustomer(db, stripeCustomerId) {
  const [own] = await db.execute('SELECT * FROM billing_customers WHERE stripe_customer_id = ?', [stripeCustomerId]);
  if (own.length > 0) return own[0];
  const [aliased] = await db.execute(
    `SELECT bc.* FROM billing_customer_aliases a
     JOIN billing_customers bc ON bc.id = a.billing_customer_id WHERE a.stripe_customer_id = ?`,
    [stripeCustomerId]
  );
  return aliased[0] || null;
}

/**
 * The billing_customers row for a Stripe customer, made when it does not exist
 * yet. The email comes from the event, else from Stripe. Returns null while the
 * customer has no email: nothing is written (an empty email would collide on
 * the UNIQUE key), and the next event carries it.
 *
 * The email typed at Stripe Checkout is unverified, so an existing row is never
 * handed to another Stripe customer: that would let anyone who knows an address
 * take over its portal and its webhook updates. A second Stripe customer with
 * the same email becomes an alias of the existing row instead (its
 * subscriptions attach to that row; the row keeps its owner).
 *
 * The one exception is the customer an app checkout was opened on (app_customer_id): the address moves
 * to it, but only once `subscriptionId` runs. Stripe makes the subscription before the first payment, so
 * until then the answer is null, and the event of the payment moves it.
 */
async function ensureBillingCustomer(db, stripe, stripeCustomerId, emailHint, subscriptionId) {
  if (!stripeCustomerId) return null;
  const known = await findBillingCustomer(db, stripeCustomerId);
  if (known) return known;

  let email = emailOf(emailHint);
  if (!email) email = emailOf((await stripe.customers.retrieve(stripeCustomerId)).email);
  if (!email) return null;

  const [sameEmail] = await db.execute('SELECT * FROM billing_customers WHERE email = ?', [email]);
  if (sameEmail.length > 0) {
    if (sameEmail[0].app_customer_id === stripeCustomerId) {
      if (!await isRunning(stripe, subscriptionId)) return null;
      await moveAddress(db, sameEmail[0], stripeCustomerId);
      return findBillingCustomer(db, stripeCustomerId);
    }
    await db.execute('INSERT IGNORE INTO billing_customer_aliases (stripe_customer_id, billing_customer_id) VALUES (?, ?)', [stripeCustomerId, sameEmail[0].id]);
    return sameEmail[0];
  }
  try {
    await db.execute('INSERT INTO billing_customers (email, stripe_customer_id) VALUES (?, ?)', [email, stripeCustomerId]);
  } catch (err) {
    // A concurrent event made the row first; read it instead of failing the webhook.
    if (err.code !== 'ER_DUP_ENTRY') throw err;
  }
  return (await findBillingCustomer(db, stripeCustomerId))
    || (await db.execute('SELECT * FROM billing_customers WHERE email = ?', [email]))[0][0] || null;
}

/** Whether Stripe has this subscription on trial or paid for, now: an event tells only of its own moment. */
async function isRunning(stripe, subscriptionId) {
  try {
    return LIVE.has((await stripe.subscriptions.retrieve(subscriptionId)).status);
  } catch (err) {
    if (err.code !== 'resource_missing') throw err;
    return false;
  }
}

/**
 * An app checkout was paid on a new customer (appCheckoutCustomer): that one takes the address over, and
 * the old row keeps its subscriptions and devices under its own id. Two events can come at once: the
 * second finds the move made.
 */
async function moveAddress(pool, { id, email }, stripeCustomerId) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [moved] = await conn.execute('UPDATE billing_customers SET email = ?, app_customer_id = NULL WHERE id = ? AND app_customer_id = ?', [`${DETACHED}${id}`, id, stripeCustomerId]);
    if (moved.affectedRows) await conn.execute('INSERT INTO billing_customers (email, stripe_customer_id, trial_used) VALUES (?, ?, 1)', [email, stripeCustomerId]);
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

// Upsert a subscription from a Stripe object into the database.
async function upsertSubscription(db, stripeCustomerId, sub) {
  const customer = await findBillingCustomer(db, stripeCustomerId);
  if (!customer) return;

  const billingCustomerId = customer.id;
  const priceItem = sub.items?.data?.[0];
  const priceId = priceItem?.price?.id || null;
  const interval = priceItem?.price?.recurring?.interval || null;
  // 2025-03-31.basil moved the billing period off the subscription onto its items. The SDK is
  // pinned to acacia so its own calls still return the old shape; webhooks follow the account's
  // default version, which can be either. Read both.
  const periodStartTs = sub.current_period_start ?? priceItem?.current_period_start;
  // Stripe moves the period on before it charges for it. Canceled over a failed or disputed
  // payment, the rest of that period was never paid: it ended when the subscription did.
  const unpaid = sub.status === 'canceled' && ['payment_failed', 'payment_disputed'].includes(sub.cancellation_details?.reason);
  const periodEndTs = (unpaid && sub.ended_at) || (sub.current_period_end ?? priceItem?.current_period_end);
  const periodStart = periodStartTs ? new Date(periodStartTs * 1000) : null;
  const periodEnd = periodEndTs ? new Date(periodEndTs * 1000) : null;
  const canceledAt = sub.canceled_at ? new Date(sub.canceled_at * 1000) : null;
  const premiumAccess = computePremiumAccess(sub.status, sub.cancel_at_period_end, periodEnd);

  await db.execute(
    `INSERT INTO billing_subscriptions
       (billing_customer_id, stripe_subscription_id, stripe_price_id, price_interval, status, premium_access,
        current_period_start, current_period_end, cancel_at_period_end, canceled_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       stripe_price_id = VALUES(stripe_price_id), price_interval = VALUES(price_interval),
       status = VALUES(status), premium_access = VALUES(premium_access),
       current_period_start = VALUES(current_period_start), current_period_end = VALUES(current_period_end),
       cancel_at_period_end = VALUES(cancel_at_period_end), canceled_at = VALUES(canceled_at), updated_at = NOW()`,
    [billingCustomerId, sub.id, priceId, interval, sub.status, premiumAccess, periodStart, periodEnd, !!sub.cancel_at_period_end, canceledAt]
  );
}

const chains = new Map();
// Runs `fn` after the calls already waiting under `key`: one at a time, in this one server process.
function inTurn(key, fn) {
  const run = (chains.get(key) || Promise.resolve()).then(fn);
  const settled = run.catch(() => {});
  chains.set(key, settled);
  settled.then(() => { if (chains.get(key) === settled) chains.delete(key); });
  return run;
}

/**
 * Stores a subscription as Stripe has it NOW. An event carries the state of its own moment, and Stripe
 * neither keeps the order of events nor drops late ones, so a payload is never stored: an old one would
 * end a paid plan or bring an ended one back. Reading and writing run in turn per subscription, so an
 * older answer cannot be written last. `event`: what to store when Stripe no longer has it.
 */
function syncSubscription({ db, stripe, id, event = null }) {
  return inTurn(id, async () => {
    let sub;
    try {
      sub = await stripe.subscriptions.retrieve(id);
    } catch (err) {
      if (err.code !== 'resource_missing' || !event) throw err;
      sub = event;
    }
    await upsertSubscription(db, customerIdOf(sub.customer), sub);
    return sub;
  });
}
const customerIdOf = (c) => (typeof c === 'string' ? c : c?.id);

/**
 * charge.refunded: a full refund of the period that is running ends Premium now. A partial refund, or
 * one for an earlier period, changes nothing. The subscription itself is left to the owner: Stripe goes
 * on renewing it until it is canceled there.
 */
async function endRefundedPeriod({ db, stripe, charge }) {
  // The webhook's own shape follows the account's API version, and newer ones left the invoice out.
  const { refunded, invoice } = await stripe.charges.retrieve(charge.id, { expand: ['invoice'] });
  const id = invoice?.subscription?.id ?? invoice?.subscription;
  if (!refunded || !id) return false;
  const sub = await syncSubscription({ db, stripe, id });
  const end = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end;
  if (!end || !(invoice.lines?.data || []).some((line) => line.period?.end === end)) return false;
  await db.execute('UPDATE billing_subscriptions SET refunded_until = ? WHERE stripe_subscription_id = ?', [new Date(end * 1000), id]);
  return true;
}

/**
 * The Stripe customer an app checkout for a typed address sells to, and whether the yearly trial is
 * still theirs: `{customerId, applyTrial, moves?}`, or `{alreadySubscribed: true}`.
 *
 * A row whose key (its Stripe customer id) went to whoever paid on the website (`key_from_checkout`) was
 * never proven to be this address's: a stranger may hold it, and with it the billing portal. A purchase
 * in the app is then made on a new customer (`moves`), which takes the address over once it is paid
 * (moveAddress): a checkout only opened changes nothing.
 */
async function appCheckoutCustomer({ pool, stripe, email }) {
  const [[row]] = await pool.execute('SELECT * FROM billing_customers WHERE email = ?', [email]);
  if (!row) {
    const customer = await stripe.customers.create({ email });
    await pool.execute('INSERT INTO billing_customers (email, stripe_customer_id) VALUES (?, ?)', [email, customer.id]);
    return { customerId: customer.id, applyTrial: true };
  }
  const read = async () => (await pool.execute('SELECT * FROM billing_subscriptions WHERE billing_customer_id = ?', [row.id]))[0];
  // Asked again before a buyer is turned away: a missed event must not block a sale for good.
  const gone = new Set();
  for (const sub of (await read()).filter((s) => LIVE.has(s.status))) {
    try {
      await syncSubscription({ db: pool, stripe, id: sub.stripe_subscription_id });
    } catch (err) {
      if (err.code !== 'resource_missing') throw err;
      gone.add(sub.stripe_subscription_id);
    }
  }
  const subs = await read();
  const runs = (s) => !gone.has(s.stripe_subscription_id) && !isRefunded(s)
    && (LIVE.has(s.status) || (row.key_from_checkout && subscriptionGrants(s)));
  if (subs.some(runs)) return { alreadySubscribed: true };
  const applyTrial = !row.trial_used && subs.length === 0;
  if (!row.key_from_checkout) return { customerId: row.stripe_customer_id, applyTrial };

  let customerId = row.app_customer_id;
  if (!customerId) {
    await pool.execute('UPDATE billing_customers SET app_customer_id = ? WHERE id = ? AND app_customer_id IS NULL', [(await stripe.customers.create({ email })).id, row.id]);
    // Two checkouts opened at once share the one that was noted first.
    customerId = (await pool.execute('SELECT app_customer_id FROM billing_customers WHERE id = ?', [row.id]))[0][0].app_customer_id;
  }
  return { customerId, applyTrial, moves: true };
}

// The address of a row that lost it (moveAddress): no address, and never answered as one.
const DETACHED = 'detached:';
const addressOf = (row) => (row.email.startsWith(DETACHED) ? null : row.email);

/**
 * The Stripe customer whose portal to open. A second purchase on the website sits on a customer of its
 * own (an alias), so the first that still renews is opened; once that one is canceled, the next. Where a
 * website buyer holds the row's Stripe id, only a proven key (signinKey) reaches the aliases, which are
 * someone else's invoices for all we know; any other is asked to sign in when the plan is there.
 */
async function portalCustomer({ db, stripe, customer }) {
  const own = customer.stripe_customer_id;
  const [aliases] = await db.execute('SELECT stripe_customer_id FROM billing_customer_aliases WHERE billing_customer_id = ?', [customer.id]);
  if (!aliases.length) return own;
  for (const id of [own, ...aliases.map((a) => a.stripe_customer_id)]) {
    try {
      const { data } = await stripe.subscriptions.list({ customer: id, limit: 10 });
      if (!data.some((s) => LIVE.has(s.status) && !s.cancel_at_period_end && !s.cancel_at)) continue;
    } catch (err) {
      if (err.code !== 'resource_missing') throw err;
      continue;
    }
    if (id !== own && customer.key_from_checkout && !customer.proven) {
      throw new ActivationError('verification_required', 409, 'To manage this subscription, sign out of Premium and sign in again with the code we email you.');
    }
    return id;
  }
  return own;
}

async function hadAnotherSubscription(db, { id: billingCustomerId, trial_used: trialUsed }, stripeSubscriptionId) {
  if (trialUsed) return true;
  const [rows] = await db.execute(
    'SELECT id FROM billing_subscriptions WHERE billing_customer_id = ? AND stripe_subscription_id != ? LIMIT 1',
    [billingCustomerId, stripeSubscriptionId]
  );
  return rows.length > 0;
}

// Ends the trial now. A concurrent run (webhook and activation mint) may get there
// first; a subscription that is no longer trialing is the outcome we wanted.
async function endTrial(stripe, sub) {
  try {
    return await stripe.subscriptions.update(sub.id, { trial_end: 'now' });
  } catch (err) {
    const fresh = await stripe.subscriptions.retrieve(sub.id);
    if (fresh.status !== 'trialing') return fresh;
    throw err;
  }
}

/**
 * checkout.session.completed: make the customer row, store the subscription, and
 * hold a web buyer to one trial. Idempotent, so the webhook and the activation
 * mint can both run it. Returns null for a session that is not a subscription.
 */
async function applyCheckoutCompleted({ db, stripe, session, log = console }) {
  if (session.mode !== 'subscription' || !session.subscription) return null;
  const hint = session.customer_email || session.customer_details?.email;
  const customer = await ensureBillingCustomer(db, stripe, session.customer, hint, session.subscription);
  // An app checkout whose first payment is still open: the event of the payment goes on from here.
  if (!customer && session.metadata?.source !== 'web') return null;
  if (!customer) throw new Error(`checkout session ${session.id} has no email for customer ${session.customer}`);

  let sub = await syncSubscription({ db, stripe, id: session.subscription });
  let trialEnded = false;
  if (session.metadata?.source === 'web' && sub.status === 'trialing' && await hadAnotherSubscription(db, customer, sub.id)) {
    await endTrial(stripe, sub);
    sub = await syncSubscription({ db, stripe, id: sub.id });
    trialEnded = true;
    log.warn(`[billing] web checkout ${session.id}: ${customer.email} already had a subscription, trial ended`);
  }
  // Tags that rode in on the pricing form. Never worth failing a paid checkout over.
  try { await recordAttribution({ db, stripe, session, attribution: session.metadata, log }); }
  catch (err) { log.warn(`[billing] attribution for ${session.id} not recorded: ${err.message}`); }
  return { customer, sub, trialEnded };
}

/** The customer's other subscriptions that Stripe goes on charging for, by id. */
async function otherLiveSubscriptions(db, billingCustomerId, stripeSubscriptionId) {
  const [rows] = await db.execute('SELECT * FROM billing_subscriptions WHERE billing_customer_id = ? ORDER BY current_period_end DESC', [billingCustomerId]);
  return rows.filter((s) => s.stripe_subscription_id !== stripeSubscriptionId && LIVE.has(s.status)).map((s) => s.stripe_subscription_id);
}

/**
 * Files where a subscription came from: one row per subscription, first writer
 * wins, and the same tags on the Stripe subscription so the dashboard shows them.
 * The source is an ad's campaign tags, or for an unpaid visit the linking site
 * (utm_medium organic, referral or direct). Returns true only for the call that
 * wrote the row. With no utm_source nothing is filed: a browser that remembered
 * nothing leaves no row.
 */
async function recordAttribution({ db, stripe, session, attribution, log = console }) {
  const tags = attributionMetadata(attribution);
  if (!tags.utm_source || !session.subscription) return false;
  const column = (key) => (tags[key] || '').slice(0, ATTRIBUTION_COLUMN_MAX) || null;
  const [result] = await db.execute(
    `INSERT IGNORE INTO billing_attribution
       (stripe_subscription_id, stripe_session_id, utm_source, utm_medium, utm_campaign, utm_content, utm_term, landing, first_landing, first_touch)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [session.subscription, session.id, column('utm_source'), column('utm_medium'), column('utm_campaign'),
      column('utm_content'), column('utm_term'), column('landing'), column('first_landing'), column('first_touch')]
  );
  if (!result || result.affectedRows !== 1) return false;
  try { await stripe.subscriptions.update(session.subscription, { metadata: tags }); }
  catch (err) { log.warn(`[billing] attribution metadata for ${session.subscription} not set: ${err.message}`); }
  return true;
}

/**
 * The page Stripe returns to hands over the source this browser remembered,
 * with the checkout session id as its authority. Same bounds as the activation
 * mint: a completed subscription checkout under a day old. It can only add a
 * source to a subscription that has none, so a replayed or forged call changes nothing.
 */
async function attributeCheckout({ db, stripe, sessionId, attribution, now = Date.now, log = console }) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    throw new ActivationError('invalid_session', 400, 'Not a checkout session id.');
  }
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (err) {
    if (err.code === 'resource_missing') throw new ActivationError('session_not_found', 404, 'No such checkout session.');
    throw err;
  }
  if (session.mode !== 'subscription' || session.status !== 'complete' || !session.subscription) {
    throw new ActivationError('session_incomplete', 409, 'Checkout is not complete.');
  }
  if (now() - session.created * 1000 > SESSION_MAX_AGE_MS) {
    throw new ActivationError('session_expired', 410, 'This checkout is too old to attribute.');
  }
  return recordAttribution({ db, stripe, session, attribution, log });
}

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * Mints the one-time token the welcome page turns into a mailvault:// link.
 * Authority is the Stripe session id from success_url; it must be a completed,
 * paid (or trialing) subscription checkout under a day old. Safe to run before
 * the webhook: it makes the customer and subscription itself. One live token per
 * session; a new mint voids the previous unused one.
 */
async function mintActivationToken({ db, stripe, sessionId, now = Date.now, log = console }) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    throw new ActivationError('invalid_session', 400, 'Not a checkout session id.');
  }
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId);
  } catch (err) {
    if (err.code === 'resource_missing') throw new ActivationError('session_not_found', 404, 'No such checkout session.');
    throw err;
  }
  const paid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
  if (session.mode !== 'subscription' || session.status !== 'complete' || !paid) {
    throw new ActivationError('session_incomplete', 409, 'Checkout is not complete.');
  }
  const t = now();
  if (t - session.created * 1000 > SESSION_MAX_AGE_MS) {
    throw new ActivationError('session_expired', 410, 'This checkout is too old to activate from.');
  }

  const applied = await applyCheckoutCompleted({ db, stripe, session, log });
  if (!applied) throw new ActivationError('session_incomplete', 409, 'Checkout is not a subscription.');
  // The email typed at Checkout is unverified. A token for an existing row hands
  // its Stripe customer id (and billing portal) to whoever paid, so only a web
  // checkout, where Stripe made the customer, whose row is the payer's own gets
  // one. The email checkout presets `customer:` from an unverified email, and an
  // alias payer is not the row's owner: both sign in with the email instead.
  if (session.metadata?.source !== 'web' || applied.customer.stripe_customer_id !== session.customer) {
    throw new ActivationError('verification_required', 409, 'Sign in with the email you already use.');
  }

  // From here on someone holds this customer's id who never proved the address (appCheckoutCustomer).
  await db.execute('UPDATE billing_customers SET key_from_checkout = 1 WHERE id = ?', [applied.customer.id]);
  const token = crypto.randomBytes(32).toString('base64url');
  await db.execute('DELETE FROM billing_activation_tokens WHERE expires_at < ?', [new Date(t - SWEEP_AFTER_MS)]);
  await db.execute('DELETE FROM billing_activation_tokens WHERE stripe_session_id = ? AND used_at IS NULL', [sessionId]);
  const expiresAt = t + TOKEN_TTL_MS;
  await db.execute(
    'INSERT INTO billing_activation_tokens (token_hash, stripe_session_id, billing_customer_id, expires_at) VALUES (?, ?, ?, ?)',
    [hashToken(token), sessionId, applied.customer.id, new Date(expiresAt)]
  );
  return { token, expiresAt };
}

/**
 * The token of the link in the sign-in code mail (signin-code.js), for the customer with this
 * address: null when there is none. It proves what the code proves (the mail reached its reader),
 * lives as long, and is spent like the welcome page's. Letters only: apps look for the code in
 * this mail's text, and a run of digits in the link could pass for it. `request`: the id of the
 * sign-in request (its billing_signin_codes row) the mail answers, for `redeemRequestToken`.
 */
async function mintSigninToken({ db, email, request, ttlMs, now = Date.now }) {
  const token = crypto.randomBytes(32).toString('hex').replace(/\d/g, (d) => 'ghijklmnop'[d]);
  const t = now();
  await db.execute('DELETE FROM billing_activation_tokens WHERE expires_at < ?', [new Date(t - SWEEP_AFTER_MS)]);
  const [made] = await db.execute(
    `INSERT INTO billing_activation_tokens (token_hash, stripe_session_id, billing_customer_id, expires_at)
     SELECT ?, ?, id, ? FROM billing_customers WHERE email = ?`,
    [hashToken(token), `signin:${request}`, new Date(t + ttlMs), email]
  );
  return made.affectedRows ? token : null;
}

/**
 * Spends a token. Returns who paid, or null when the token is unknown, expired
 * or already used. `byMail`: the token came in a sign-in mail, which proves the address. The single UPDATE is the lock: only one caller sees
 * affectedRows 1.
 */
async function redeemActivationToken({ db, token, now = Date.now }) {
  const hash = await spendToken({ db, token, now });
  if (!hash) return null;
  const [rows] = await db.execute(
    `SELECT bc.stripe_customer_id, bc.email, t.stripe_session_id FROM billing_activation_tokens t
     JOIN billing_customers bc ON bc.id = t.billing_customer_id WHERE t.token_hash = ?`,
    [hash]
  );
  if (rows.length === 0) return null;
  return { customerId: rows[0].stripe_customer_id, customerEmail: addressOf(rows[0]), byMail: rows[0].stripe_session_id.startsWith('signin:') };
}

async function spendToken({ db, token, now }) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(token)) return null;
  const hash = hashToken(token);
  const t = now();
  const [result] = await db.execute(
    'UPDATE billing_activation_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?',
    [new Date(t), hash, new Date(t)]
  );
  return result && result.affectedRows === 1 ? hash : null;
}

/** Spends the token of a sign-in mail for the device that asked: its request's id, or null. */
async function redeemRequestToken({ db, token, now = Date.now }) {
  const hash = await spendToken({ db, token, now });
  if (!hash) return null;
  const [rows] = await db.execute('SELECT stripe_session_id FROM billing_activation_tokens WHERE token_hash = ?', [hash]);
  const id = /^signin:(\d+)$/.exec(rows[0]?.stripe_session_id || '');
  return id ? Number(id[1]) : null;
}

module.exports = {
  ActivationError,
  TOKEN_TTL_MS,
  computePremiumAccess,
  currentSubscription,
  syncSubscription,
  endRefundedPeriod,
  appCheckoutCustomer,
  addressOf,
  portalCustomer,
  otherLiveSubscriptions,
  webSessionParams,
  ensureBillingCustomer,
  upsertSubscription,
  applyCheckoutCompleted,
  hashToken,
  mintActivationToken,
  mintSigninToken,
  redeemActivationToken,
  redeemRequestToken,
  recordAttribution,
  attributeCheckout,
};
