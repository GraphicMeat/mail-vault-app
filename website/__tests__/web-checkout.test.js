import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

// The web-first purchase path: checkout without an email, the customer row made
// from the webhook, and the one-time token that activates a fresh install.
// The logic lives in website/api/web-billing.js so it runs here without booting
// server.js. The fakes mirror the calls the module makes: mysql2's execute and
// the handful of Stripe SDK calls.
const require = createRequire(import.meta.url);
const web = require('../api/web-billing.js');

const quiet = { warn() {}, error() {} };
const NOW = Date.UTC(2026, 9, 26, 12, 0, 0);
const SESSION = 'cs_test_a1B2c3D4e5F6g7H8i9J0';

// ── fake MySQL ──────────────────────────────────────────────────────────────
function fakeDb({ customers = [], subs = [], aliases = [] } = {}) {
  const state = { customers: [...customers], subs: [...subs], tokens: [], aliases: [...aliases], nextId: 100 };
  const lower = (s) => s.replace(/\s+/g, ' ').trim();
  return {
    state,
    async getConnection() {
      return { execute: this.execute, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
    },
    execute: async (rawSql, params = []) => {
      const sql = lower(rawSql);
      if (/^SELECT \* FROM billing_customers WHERE stripe_customer_id = \?/.test(sql)) {
        return [state.customers.filter((c) => c.stripe_customer_id === params[0]), []];
      }
      if (/^SELECT \* FROM billing_customers WHERE email = \?/.test(sql)) {
        return [state.customers.filter((c) => c.email === params[0]), []];
      }
      if (/^SELECT bc\.\* FROM billing_customer_aliases a JOIN billing_customers bc ON bc\.id = a\.billing_customer_id WHERE a\.stripe_customer_id = \?/.test(sql)) {
        const a = state.aliases.find((x) => x.stripe_customer_id === params[0]);
        return [a ? state.customers.filter((c) => c.id === a.billing_customer_id) : [], []];
      }
      if (/^INSERT INTO billing_customers \(email, stripe_customer_id\) VALUES \(\?, \?\)$/.test(sql)) {
        const [email, stripeId] = params;
        if (!email) throw new Error('empty email would collide on the UNIQUE key');
        if (state.customers.some((c) => c.email === email || c.stripe_customer_id === stripeId)) {
          throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
        }
        state.customers.push({ id: state.nextId++, email, stripe_customer_id: stripeId });
        return [{ affectedRows: 1 }, undefined];
      }
      if (/^INSERT IGNORE INTO billing_customer_aliases/.test(sql)) {
        if (!state.aliases.some((x) => x.stripe_customer_id === params[0])) state.aliases.push({ stripe_customer_id: params[0], billing_customer_id: params[1] });
        return [{ affectedRows: 1 }, undefined];
      }
      if (/^SELECT id FROM billing_subscriptions WHERE billing_customer_id = \? AND stripe_subscription_id != \?/.test(sql)) {
        return [state.subs.filter((s) => s.billing_customer_id === params[0] && s.stripe_subscription_id !== params[1]).map((s) => ({ id: s.id })), []];
      }
      if (/^INSERT INTO billing_subscriptions/.test(sql)) {
        const [billingCustomerId, subId, priceId, interval, status, premium, , periodEnd] = params;
        const prev = state.subs.find((s) => s.stripe_subscription_id === subId);
        const row = { id: prev?.id ?? state.nextId++, billing_customer_id: billingCustomerId, stripe_subscription_id: subId, stripe_price_id: priceId, price_interval: interval, status, premium_access: premium, current_period_end: periodEnd };
        if (prev) Object.assign(prev, row); else state.subs.push(row);
        return [{ affectedRows: 1 }, undefined];
      }
      if (/^DELETE FROM billing_activation_tokens WHERE stripe_session_id = \? AND used_at IS NULL/.test(sql)) {
        const before = state.tokens.length;
        state.tokens = state.tokens.filter((t) => !(t.stripe_session_id === params[0] && t.used_at === null));
        return [{ affectedRows: before - state.tokens.length }, undefined];
      }
      if (/^DELETE FROM billing_activation_tokens WHERE expires_at < \?/.test(sql)) {
        const before = state.tokens.length;
        state.tokens = state.tokens.filter((t) => !(t.expires_at < params[0]));
        return [{ affectedRows: before - state.tokens.length }, undefined];
      }
      if (/^INSERT INTO billing_activation_tokens .* SELECT \?, \?, id, \? FROM billing_customers WHERE email = \?$/.test(sql)) {
        const [hash, request, expiresAt, email] = params;
        const found = state.customers.filter((c) => c.email === email);
        for (const c of found) state.tokens.push({ token_hash: hash, stripe_session_id: request, billing_customer_id: c.id, expires_at: expiresAt, used_at: null });
        return [{ affectedRows: found.length }, undefined];
      }
      if (/^INSERT INTO billing_activation_tokens/.test(sql)) {
        const [hash, session, customerId, expiresAt] = params;
        state.tokens.push({ token_hash: hash, stripe_session_id: session, billing_customer_id: customerId, expires_at: expiresAt, used_at: null });
        return [{ affectedRows: 1 }, undefined];
      }
      if (/^UPDATE billing_activation_tokens SET used_at = \? WHERE token_hash = \? AND used_at IS NULL AND expires_at > \?/.test(sql)) {
        const [usedAt, hash, now] = params;
        const t = state.tokens.find((x) => x.token_hash === hash && x.used_at === null && x.expires_at > now);
        if (t) t.used_at = usedAt;
        return [{ affectedRows: t ? 1 : 0 }, undefined];
      }
      if (/^SELECT bc\.stripe_customer_id, bc\.email, t\.stripe_session_id FROM billing_activation_tokens t JOIN billing_customers bc ON bc\.id = t\.billing_customer_id WHERE t\.token_hash = \?/.test(sql)) {
        const t = state.tokens.find((x) => x.token_hash === params[0]);
        const c = t && state.customers.find((x) => x.id === t.billing_customer_id);
        return [c ? [{ stripe_customer_id: c.stripe_customer_id, email: c.email, stripe_session_id: t.stripe_session_id }] : [], []];
      }
      if (/^SELECT stripe_session_id FROM billing_activation_tokens WHERE token_hash = \?/.test(sql)) {
        return [state.tokens.filter((x) => x.token_hash === params[0]), []];
      }
      if (/^SELECT \* FROM billing_subscriptions WHERE billing_customer_id = \?/.test(sql)) {
        return [state.subs.filter((s) => s.billing_customer_id === params[0]).sort((a, b) => b.current_period_end - a.current_period_end), []];
      }
      if (/^SELECT stripe_customer_id FROM billing_customer_aliases WHERE billing_customer_id = \?/.test(sql)) {
        return [state.aliases.filter((a) => a.billing_customer_id === params[0]), []];
      }
      if (sql === 'INSERT INTO billing_customers (email, stripe_customer_id, trial_used) VALUES (?, ?, 1)') {
        if (state.customers.some((c) => c.email === params[0])) throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
        state.customers.push({ id: state.nextId++, email: params[0], stripe_customer_id: params[1], trial_used: 1 });
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql === 'UPDATE billing_customers SET email = ?, app_customer_id = NULL WHERE id = ? AND app_customer_id = ?') {
        const c = state.customers.find((x) => x.id === params[1] && x.app_customer_id === params[2]);
        if (c) Object.assign(c, { email: params[0], app_customer_id: null });
        return [{ affectedRows: c ? 1 : 0 }, undefined];
      }
      if (sql === 'UPDATE billing_customers SET app_customer_id = ? WHERE id = ? AND app_customer_id IS NULL') {
        const c = state.customers.find((x) => x.id === params[1] && !x.app_customer_id);
        if (c) c.app_customer_id = params[0];
        return [{ affectedRows: c ? 1 : 0 }, undefined];
      }
      if (sql === 'SELECT app_customer_id FROM billing_customers WHERE id = ?') return [state.customers.filter((c) => c.id === params[0]), []];
      if (/^SELECT id, proven_key FROM billing_customers c WHERE stripe_customer_id = \? AND key_from_checkout = 1 AND EXISTS/.test(sql)) {
        return [state.customers.filter((c) => c.stripe_customer_id === params[0] && c.key_from_checkout && state.aliases.some((a) => a.billing_customer_id === c.id)).map((c) => ({ ...c })), []];
      }
      if (sql === 'UPDATE billing_customers SET proven_key = ? WHERE id = ? AND proven_key IS NULL') {
        const c = state.customers.find((x) => x.id === params[1] && !x.proven_key);
        if (c) c.proven_key = params[0];
        return [{ affectedRows: c ? 1 : 0 }, undefined];
      }
      if (sql === 'SELECT * FROM billing_customers WHERE proven_key = ?') return [state.customers.filter((c) => c.proven_key === params[0]), []];
      if (sql === 'UPDATE billing_customers SET key_from_checkout = 1 WHERE id = ?') {
        state.customers.find((c) => c.id === params[0]).key_from_checkout = 1;
        return [{ affectedRows: 1 }, undefined];
      }
      if (sql === 'UPDATE billing_subscriptions SET refunded_until = ? WHERE stripe_subscription_id = ?') {
        state.subs.find((s) => s.stripe_subscription_id === params[1]).refunded_until = params[0];
        return [{ affectedRows: 1 }, undefined];
      }
      throw new Error('fakeDb: unhandled SQL: ' + sql);
    },
  };
}

// ── fake Stripe ─────────────────────────────────────────────────────────────
const sec = (ms) => Math.floor(ms / 1000);
function subscription(over = {}) {
  return {
    id: 'sub_new', customer: 'cus_new', status: 'trialing', cancel_at_period_end: false, canceled_at: null,
    items: { data: [{ price: { id: 'price_y', recurring: { interval: 'year' } }, current_period_start: sec(NOW), current_period_end: sec(NOW + 14 * 864e5) }] },
    ...over,
  };
}
function checkoutSession(over = {}) {
  return {
    id: SESSION, mode: 'subscription', status: 'complete', payment_status: 'no_payment_required',
    created: sec(NOW - 60_000), customer: 'cus_new', subscription: 'sub_new',
    customer_email: null, customer_details: { email: 'Buyer@Example.com' }, metadata: { source: 'web' },
    ...over,
  };
}
function fakeStripe({ session = checkoutSession(), sub = subscription(), customerEmail = 'buyer@example.com', missingSession = false } = {}) {
  const calls = { update: [], customersRetrieve: [], sessionsRetrieve: [] };
  let current = sub;
  return {
    calls,
    checkout: {
      sessions: {
        retrieve: async (id) => {
          calls.sessionsRetrieve.push(id);
          if (missingSession) throw Object.assign(new Error('No such checkout.session'), { code: 'resource_missing' });
          return session;
        },
      },
    },
    subscriptions: {
      retrieve: async () => current,
      update: async (id, params) => {
        calls.update.push([id, params]);
        current = { ...current, status: 'active' };
        return current;
      },
    },
    customers: { retrieve: async (id) => { calls.customersRetrieve.push(id); return { id, email: customerEmail }; } },
  };
}
const priorSub = (customerRowId) => ({ id: 7, billing_customer_id: customerRowId, stripe_subscription_id: 'sub_old', status: 'canceled' });

// ── checkout params ─────────────────────────────────────────────────────────
describe('web checkout session params', () => {
  const base = { priceId: 'price_y', interval: 'yearly', trialDays: 14, successUrl: 'https://mailvaultapp.com/billing-success.html', cancelUrl: 'https://mailvaultapp.com/billing-cancel.html' };

  it('asks Stripe for the email: no customer, no customer_email', () => {
    const p = web.webSessionParams(base);
    expect(p).not.toHaveProperty('customer');
    expect(p).not.toHaveProperty('customer_email');
    // customer_creation is payment-mode only; subscription mode always makes the customer.
    expect(p).not.toHaveProperty('customer_creation');
    expect(p.mode).toBe('subscription');
    expect(p.line_items).toEqual([{ price: 'price_y', quantity: 1 }]);
  });

  it('gives the yearly plan the trial and the monthly plan neither trial nor a missing promo field', () => {
    expect(web.webSessionParams(base).subscription_data).toEqual({ trial_period_days: 14 });
    expect(web.webSessionParams(base).allow_promotion_codes).toBe(false);
    const monthly = web.webSessionParams({ ...base, interval: 'monthly', priceId: 'price_m' });
    expect(monthly).not.toHaveProperty('subscription_data');
    expect(monthly.allow_promotion_codes).toBe(true);
  });

  it('returns the buyer to the welcome page with the session id Stripe fills in', () => {
    expect(web.webSessionParams(base).success_url).toBe('https://mailvaultapp.com/billing-success.html?session_id={CHECKOUT_SESSION_ID}');
    expect(web.webSessionParams({ ...base, successUrl: 'https://x.test/w?a=1' }).success_url).toBe('https://x.test/w?a=1&session_id={CHECKOUT_SESSION_ID}');
    expect(web.webSessionParams(base).cancel_url).toBe(base.cancelUrl);
  });

  it('credits the web visit on the session and subscription without changing the trial or campaign', () => {
    const experiment = require('../api/home-test.js');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(experiment.start);
    try {
      const home_test = experiment.tags[0];
      const p = web.webSessionParams({ ...base,
        attribution: { home_test, utm_source: 'search', meatlytics_id: 'forged' },
        checkoutFields: () => ({ metadata: { meatlytics_id: 'visit' } }),
      });
      expect(p.metadata).toEqual({ source: 'web', home_test, utm_source: 'search', meatlytics_id: 'visit' });
      expect(p.subscription_data).toEqual({ trial_period_days: 14, metadata: { home_test, meatlytics_id: 'visit' } });
    } finally { clock.mockRestore(); }
  });

  it('preserves checkout when analytics is off or unavailable', () => {
    const options = { ...base, interval: 'monthly', attribution: { meatlytics_id: 'forged' } };
    for (const checkoutFields of [() => ({}), () => { throw new Error('offline'); }]) {
      const p = web.webSessionParams({ ...options, checkoutFields });
      expect(p.metadata).toEqual({ source: 'web' });
      expect(p).not.toHaveProperty('subscription_data');
    }
  });

  it('marks the session as web and keeps only the whitelisted, bounded utm tags', () => {
    const p = web.webSessionParams({ ...base, attribution: { utm_source: 'ads', utm_campaign: 'x'.repeat(900), evil: 'nope', utm_medium: '' } });
    expect(p.metadata.source).toBe('web');
    expect(p.metadata.utm_source).toBe('ads');
    expect(p.metadata.utm_campaign).toHaveLength(500);
    expect(p.metadata).not.toHaveProperty('evil');
    expect(p.metadata).not.toHaveProperty('utm_medium');
  });
});

// ── customer row ────────────────────────────────────────────────────────────
describe('ensureBillingCustomer', () => {
  it('creates the row from the checkout email, lowercased', async () => {
    const db = fakeDb();
    const row = await web.ensureBillingCustomer(db, fakeStripe(), 'cus_new', 'Buyer@Example.com');
    expect(row).toMatchObject({ email: 'buyer@example.com', stripe_customer_id: 'cus_new' });
    expect(db.state.customers).toHaveLength(1);
  });

  it('asks Stripe for the email when the event carries none (subscription event first)', async () => {
    const db = fakeDb();
    const stripe = fakeStripe({ customerEmail: 'later@example.com' });
    const row = await web.ensureBillingCustomer(db, stripe, 'cus_new', '');
    expect(row.email).toBe('later@example.com');
    expect(stripe.calls.customersRetrieve).toEqual(['cus_new']);
  });

  it('writes nothing while the customer has no email yet', async () => {
    const db = fakeDb();
    expect(await web.ensureBillingCustomer(db, fakeStripe({ customerEmail: null }), 'cus_new', '')).toBeNull();
    expect(db.state.customers).toEqual([]);
  });

  it('leaves a known customer alone and never calls Stripe for it', async () => {
    const db = fakeDb({ customers: [{ id: 1, email: 'a@b.c', stripe_customer_id: 'cus_new' }] });
    const stripe = fakeStripe();
    expect((await web.ensureBillingCustomer(db, stripe, 'cus_new', '')).id).toBe(1);
    expect(stripe.calls.customersRetrieve).toEqual([]);
  });

  it('never hands an existing row to another Stripe customer: the email at checkout is unverified', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_old' }], subs: [priorSub(5)] });
    const row = await web.ensureBillingCustomer(db, fakeStripe(), 'cus_new', 'buyer@example.com');
    // The row keeps its owner; the new Stripe customer is only an alias for it.
    expect(row).toMatchObject({ id: 5, stripe_customer_id: 'cus_old' });
    expect(db.state.customers).toMatchObject([{ id: 5, stripe_customer_id: 'cus_old' }]);
    expect(db.state.aliases).toEqual([{ stripe_customer_id: 'cus_new', billing_customer_id: 5 }]);
    expect(db.state.subs[0].billing_customer_id).toBe(5);
  });

  it('finds the same row again through the alias, without asking Stripe or writing twice', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_old' }] });
    const stripe = fakeStripe();
    await web.ensureBillingCustomer(db, stripe, 'cus_new', 'buyer@example.com');
    const again = await web.ensureBillingCustomer(db, stripe, 'cus_new', '');
    expect(again.id).toBe(5);
    expect(db.state.aliases).toHaveLength(1);
    expect(stripe.calls.customersRetrieve).toEqual([]);
  });

  it('survives two events creating the same new customer at once', async () => {
    const db = fakeDb();
    const [a, b] = await Promise.all([
      web.ensureBillingCustomer(db, fakeStripe(), 'cus_new', 'buyer@example.com'),
      web.ensureBillingCustomer(db, fakeStripe(), 'cus_new', 'buyer@example.com'),
    ]);
    expect(a.id).toBe(b.id);
    expect(db.state.customers).toHaveLength(1);
  });
});

// ── checkout.session.completed ──────────────────────────────────────────────
describe('applyCheckoutCompleted', () => {
  it('creates the customer and the subscription for a buyer with no earlier row', async () => {
    const db = fakeDb();
    const stripe = fakeStripe();
    const out = await web.applyCheckoutCompleted({ db, stripe, session: checkoutSession(), log: quiet });
    expect(db.state.customers).toMatchObject([{ email: 'buyer@example.com', stripe_customer_id: 'cus_new' }]);
    expect(db.state.subs).toMatchObject([{ stripe_subscription_id: 'sub_new', status: 'trialing', premium_access: true }]);
    expect(stripe.calls.update).toEqual([]);
    expect(out.trialEnded).toBe(false);
  });

  it('ends the trial of a web buyer whose email already had a subscription', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_old' }], subs: [priorSub(5)] });
    const stripe = fakeStripe();
    const out = await web.applyCheckoutCompleted({ db, stripe, session: checkoutSession(), log: quiet });
    expect(stripe.calls.update).toEqual([['sub_new', { trial_end: 'now' }]]);
    expect(out.trialEnded).toBe(true);
    expect(db.state.subs.find((s) => s.stripe_subscription_id === 'sub_new').status).toBe('active');
  });

  it('attaches a returning buyer\'s new subscription to the existing row, owner unchanged', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_old' }], subs: [priorSub(5)] });
    await web.applyCheckoutCompleted({ db, stripe: fakeStripe(), session: checkoutSession(), log: quiet });
    expect(db.state.customers[0].stripe_customer_id).toBe('cus_old');
    expect(db.state.subs.find((s) => s.stripe_subscription_id === 'sub_new').billing_customer_id).toBe(5);
  });

  it('leaves the trial of the app checkout (email entered first) to the code that decided it', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_new' }], subs: [priorSub(5)] });
    const stripe = fakeStripe();
    await web.applyCheckoutCompleted({ db, stripe, session: checkoutSession({ metadata: {} }), log: quiet });
    expect(stripe.calls.update).toEqual([]);
  });

  it('does nothing on a replay: no second trial_end, no duplicate rows', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_old' }], subs: [priorSub(5)] });
    const stripe = fakeStripe();
    await web.applyCheckoutCompleted({ db, stripe, session: checkoutSession(), log: quiet });
    await web.applyCheckoutCompleted({ db, stripe, session: checkoutSession(), log: quiet });
    expect(stripe.calls.update).toHaveLength(1);
    expect(db.state.subs.filter((s) => s.stripe_subscription_id === 'sub_new')).toHaveLength(1);
    expect(db.state.customers).toHaveLength(1);
  });

  it('keeps the trial when the only other subscription is this one (webhook retry after a partial write)', async () => {
    const db = fakeDb();
    const stripe = fakeStripe();
    await web.applyCheckoutCompleted({ db, stripe, session: checkoutSession(), log: quiet });
    await web.applyCheckoutCompleted({ db, stripe, session: checkoutSession(), log: quiet });
    expect(stripe.calls.update).toEqual([]);
  });

  it('fails loudly, so Stripe retries, when the session has no email anywhere', async () => {
    const db = fakeDb();
    const stripe = fakeStripe({ customerEmail: null });
    await expect(web.applyCheckoutCompleted({ db, stripe, session: checkoutSession({ customer_details: { email: null } }), log: quiet })).rejects.toThrow(/email/i);
    expect(db.state.customers).toEqual([]);
  });

  it('skips anything that is not a subscription checkout', async () => {
    const db = fakeDb();
    expect(await web.applyCheckoutCompleted({ db, stripe: fakeStripe(), session: checkoutSession({ mode: 'payment', subscription: null }), log: quiet })).toBeNull();
    expect(db.state.customers).toEqual([]);
  });
});

// ── activation tokens ───────────────────────────────────────────────────────
describe('mintActivationToken', () => {
  const mint = (db, stripe, sessionId = SESSION, now = NOW) => web.mintActivationToken({ db, stripe, sessionId, now: () => now, log: quiet });

  it('hands out an unguessable token, stores only its hash, and expires it in 15 minutes', async () => {
    const db = fakeDb();
    const out = await mint(db, fakeStripe());
    expect(out.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(out.expiresAt).toBe(NOW + 15 * 60_000);
    expect(db.state.tokens).toHaveLength(1);
    expect(JSON.stringify(db.state)).not.toContain(out.token);
    expect(db.state.tokens[0].token_hash).toBe(web.hashToken(out.token));
  });

  it('works before the webhook ran: it makes the customer and the subscription itself', async () => {
    const db = fakeDb();
    await mint(db, fakeStripe());
    expect(db.state.customers).toHaveLength(1);
    expect(db.state.subs).toMatchObject([{ stripe_subscription_id: 'sub_new', premium_access: true }]);
  });

  // The link in the sign-in mail (signin-code.js).
  it('a sign-in token is letters only, signs its customer in once, and ends in its time', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_5' }] });
    const mintSignin = (email) => web.mintSigninToken({ db, email, request: 41, ttlMs: 600_000, now: () => NOW });
    const [first, second] = [await mintSignin('buyer@example.com'), await mintSignin('buyer@example.com')];
    expect(first).toMatch(/^[a-p]{64}$/);
    expect(JSON.stringify(db.state.tokens)).not.toContain(first);
    // A resend leaves the first mail's link working: it may be the only mail that arrives.
    const spend = (token, now) => web.redeemActivationToken({ db, token, now: () => now });
    expect(await spend(first, NOW)).toEqual({ customerId: 'cus_5', customerEmail: 'buyer@example.com', byMail: true });
    expect(await spend(first, NOW)).toBeNull();
    expect(await spend(second, NOW + 600_001)).toBeNull();
    expect(await mintSignin('nobody@example.com')).toBeNull();
    // Spent for the device that asked instead: which request it was, once, and no one's name.
    const third = await mintSignin('buyer@example.com');
    const forRequest = () => web.redeemRequestToken({ db, token: third, now: () => NOW });
    expect(await forRequest()).toBe(41);
    expect(await forRequest()).toBeNull();
    expect(await spend(third, NOW)).toBeNull();
  });

  it('keeps one live token per session: a fresh mint voids the unused one', async () => {
    const db = fakeDb();
    const first = await mint(db, fakeStripe());
    const second = await mint(db, fakeStripe());
    expect(second.token).not.toBe(first.token);
    expect(db.state.tokens).toHaveLength(1);
    expect(await web.redeemActivationToken({ db, token: first.token, now: () => NOW })).toBeNull();
    expect(await web.redeemActivationToken({ db, token: second.token, now: () => NOW })).not.toBeNull();
  });

  it.each([
    ['not a session id', 'nope', 'invalid_session', 400],
    ['a payment intent id', 'pi_test_123', 'invalid_session', 400],
  ])('refuses %s without asking Stripe', async (_n, id, code, status) => {
    const stripe = fakeStripe();
    await expect(mint(fakeDb(), stripe, id)).rejects.toMatchObject({ code, status });
    expect(stripe.calls.sessionsRetrieve).toEqual([]);
  });

  it('answers 404 for a session Stripe does not know', async () => {
    await expect(mint(fakeDb(), fakeStripe({ missingSession: true }))).rejects.toMatchObject({ code: 'session_not_found', status: 404 });
  });

  it('refuses a checkout that was not completed and paid for', async () => {
    await expect(mint(fakeDb(), fakeStripe({ session: checkoutSession({ status: 'open' }) }))).rejects.toMatchObject({ code: 'session_incomplete', status: 409 });
    await expect(mint(fakeDb(), fakeStripe({ session: checkoutSession({ payment_status: 'unpaid' }) }))).rejects.toMatchObject({ code: 'session_incomplete', status: 409 });
  });

  it('stops minting once the checkout is a day old', async () => {
    const old = checkoutSession({ created: sec(NOW - 25 * 3600_000) });
    await expect(mint(fakeDb(), fakeStripe({ session: old }))).rejects.toMatchObject({ code: 'session_expired', status: 410 });
  });

  it('sweeps expired tokens', async () => {
    const db = fakeDb();
    db.state.tokens.push({ token_hash: 'old', stripe_session_id: 'cs_test_zzz', billing_customer_id: 1, expires_at: NOW - 2 * 864e5, used_at: null });
    await mint(db, fakeStripe());
    expect(db.state.tokens.find((t) => t.token_hash === 'old')).toBeUndefined();
  });
});

describe('mintActivationToken for an email that already has a billing row', () => {
  const mint = (db) => web.mintActivationToken({ db, stripe: fakeStripe(), sessionId: SESSION, now: () => NOW, log: quiet });

  // The email typed at Stripe Checkout is unverified. A token for the existing
  // row would hand the payer that row's Stripe customer id, which opens its
  // billing portal, so a payer who is only an alias gets no token.
  it('refuses to mint when the payer is only an alias of the row', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_old' }], subs: [priorSub(5)] });
    await expect(mint(db)).rejects.toMatchObject({ code: 'verification_required', status: 409 });
    expect(db.state.tokens).toEqual([]);
  });

  it('keeps refusing once the webhook already made the alias', async () => {
    const db = fakeDb({
      customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_old' }],
      aliases: [{ stripe_customer_id: 'cus_new', billing_customer_id: 5 }],
      subs: [priorSub(5)],
    });
    await expect(mint(db)).rejects.toMatchObject({ code: 'verification_required', status: 409 });
    expect(db.state.tokens).toEqual([]);
  });

  // The email checkout presets `customer:` from an unverified email, so the payer
  // can be the row's own Stripe customer without owning the email.
  it('refuses a session from the email checkout, even when its customer is the row\'s own', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_old' }], subs: [priorSub(5)] });
    const session = checkoutSession({ customer: 'cus_old', metadata: {} });
    await expect(web.mintActivationToken({ db, stripe: fakeStripe({ session }), sessionId: SESSION, now: () => NOW, log: quiet }))
      .rejects.toMatchObject({ code: 'verification_required', status: 409 });
    expect(db.state.tokens).toEqual([]);
  });

  it('still mints for the payer who owns the row', async () => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_new' }] });
    const { token } = await mint(db);
    expect(await web.redeemActivationToken({ db, token, now: () => NOW })).toEqual({ customerId: 'cus_new', customerEmail: 'buyer@example.com', byMail: false });
  });
});

describe('redeemActivationToken', () => {
  async function minted() {
    const db = fakeDb();
    const { token } = await web.mintActivationToken({ db, stripe: fakeStripe(), sessionId: SESSION, now: () => NOW, log: quiet });
    return { db, token };
  }

  it('returns who paid, once', async () => {
    const { db, token } = await minted();
    expect(await web.redeemActivationToken({ db, token, now: () => NOW + 1000 })).toEqual({ customerId: 'cus_new', customerEmail: 'buyer@example.com', byMail: false });
    expect(await web.redeemActivationToken({ db, token, now: () => NOW + 2000 })).toBeNull();
  });

  it('lets exactly one of two simultaneous redeems win', async () => {
    const { db, token } = await minted();
    const [a, b] = await Promise.all([
      web.redeemActivationToken({ db, token, now: () => NOW + 1000 }),
      web.redeemActivationToken({ db, token, now: () => NOW + 1000 }),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it('refuses an expired token, an unknown token and junk', async () => {
    const { db, token } = await minted();
    expect(await web.redeemActivationToken({ db, token, now: () => NOW + 16 * 60_000 })).toBeNull();
    expect(await web.redeemActivationToken({ db, token: 'A'.repeat(43), now: () => NOW })).toBeNull();
    expect(await web.redeemActivationToken({ db, token: '', now: () => NOW })).toBeNull();
    expect(await web.redeemActivationToken({ db, token: undefined, now: () => NOW })).toBeNull();
    expect(await web.redeemActivationToken({ db, token: { $ne: 1 }, now: () => NOW })).toBeNull();
  });
});

describe('a subscription Stripe canceled', () => {
  const store = async (over) => {
    const db = fakeDb({ customers: [{ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_new' }] });
    const now = Date.now();
    const sub = subscription({ status: 'canceled', canceled_at: sec(now - 1000), ended_at: sec(now - 1000), ...over });
    sub.items.data[0].current_period_end = sec(now + 340 * 864e5);
    await web.upsertSubscription(db, 'cus_new', sub);
    const row = db.state.subs[0];
    // the status route computes it again from the stored row
    return [row.premium_access, web.computePremiumAccess(row.status, false, row.current_period_end)];
  };

  it.each(['payment_failed', 'payment_disputed'])('ends Premium at once after %s: the new period was never paid', async (reason) => {
    expect(await store({ cancellation_details: { reason } })).toEqual([false, false]);
  });

  it('keeps Premium until the period end when the customer asked', async () => {
    expect(await store({ cancellation_details: { reason: 'cancellation_requested' } })).toEqual([true, true]);
    expect(await store({})).toEqual([true, true]);
  });
});

describe('computePremiumAccess', () => {
  it('grants trialing, active and past_due, and a canceled plan until its period ends', () => {
    expect(web.computePremiumAccess('trialing')).toBe(true);
    expect(web.computePremiumAccess('active')).toBe(true);
    expect(web.computePremiumAccess('past_due')).toBe(true);
    expect(web.computePremiumAccess('canceled', false, new Date(Date.now() + 864e5))).toBe(true);
    expect(web.computePremiumAccess('canceled', false, new Date(Date.now() - 864e5))).toBe(false);
    expect(web.computePremiumAccess('incomplete')).toBe(false);
  });
});

// ── what Stripe says now ────────────────────────────────────────────────────
const DAY = 864e5;
const plan = (id, customer, status, days, over = {}) => ({
  id, customer, status, cancel_at_period_end: false, current_period_start: sec(Date.now()), current_period_end: sec(Date.now() + days * DAY),
  items: { data: [{ price: { id: 'price_m', recurring: { interval: 'month' } } }] }, ...over,
});
function stripeWith({ subs = [], charges = [] } = {}) {
  const all = new Map(subs.map((s) => [s.id, s]));
  const missing = () => Object.assign(new Error('No such object'), { code: 'resource_missing' });
  const made = [];
  return {
    all, made,
    subscriptions: {
      retrieve: async (id) => { if (!all.has(id)) throw missing(); return structuredClone(all.get(id)); },
      list: async ({ customer }) => ({ data: [...all.values()].filter((s) => s.customer === customer) }),
    },
    customers: {
      create: async ({ email }) => { const c = { id: `cus_made${made.length + 1}`, email }; made.push(c); return c; },
      retrieve: async (id) => ({ id }),
    },
    charges: { retrieve: async (id) => { const c = charges.find((x) => x.id === id); if (!c) throw missing(); return c; } },
  };
}
const row = (over = {}) => ({ id: 5, email: 'buyer@example.com', stripe_customer_id: 'cus_1', ...over });

describe('subscription events out of order', () => {
  const after = async (now, ...events) => {
    const db = fakeDb({ customers: [row()] });
    const stripe = stripeWith({ subs: [now] });
    for (const event of events) await web.syncSubscription({ db, stripe, id: now.id, event });
    return web.currentSubscription(db, 5);
  };

  it('a late "created" does not take a paid plan away', async () => {
    const paid = plan('sub_1', 'cus_1', 'active', 30);
    expect(await after(paid, paid, { ...paid, status: 'incomplete' })).toMatchObject({ status: 'active', premiumAccess: true });
  });

  it('a late "updated" does not bring an ended plan back', async () => {
    const ended = plan('sub_1', 'cus_1', 'canceled', -1);
    expect(await after(ended, ended, { ...ended, status: 'active' })).toMatchObject({ status: 'canceled', premiumAccess: false });
  });

  it('takes the event when Stripe no longer has the subscription, and fails when Stripe cannot be asked', async () => {
    const db = fakeDb({ customers: [row()] });
    const event = plan('sub_gone', 'cus_1', 'canceled', -1);
    await web.syncSubscription({ db, stripe: stripeWith(), id: 'sub_gone', event });
    expect(db.state.subs).toMatchObject([{ status: 'canceled' }]);
    const down = { subscriptions: { retrieve: async () => { throw new Error('timeout'); } } };
    await expect(web.syncSubscription({ db, stripe: down, id: 'sub_gone', event })).rejects.toThrow('timeout');
  });

  it('reads and stores one at a time, so an older answer is never stored last', async () => {
    const db = fakeDb({ customers: [row()] });
    const stripe = stripeWith({ subs: [plan('sub_1', 'cus_1', 'active', 30)] });
    const ask = stripe.subscriptions.retrieve;
    let slow = true;
    stripe.subscriptions.retrieve = async (id) => {
      const answer = await ask(id);
      if (slow) { slow = false; await new Promise((r) => { setTimeout(r, 20); }); }
      return answer;
    };
    const first = web.syncSubscription({ db, stripe, id: 'sub_1' });
    await new Promise((r) => { setTimeout(r, 5); });
    stripe.all.set('sub_1', plan('sub_1', 'cus_1', 'canceled', -1));
    await Promise.all([first, web.syncSubscription({ db, stripe, id: 'sub_1' })]);
    expect(db.state.subs).toMatchObject([{ status: 'canceled' }]);
  });
});

describe('a customer with several subscriptions', () => {
  it.each(['unpaid', 'incomplete_expired', 'paused'])('a paid monthly plan counts beside a yearly one that is %s', async (status) => {
    const db = fakeDb({ customers: [row()] });
    const stripe = stripeWith({ subs: [plan('sub_y', 'cus_1', status, 360), plan('sub_m', 'cus_1', 'active', 30)] });
    for (const id of ['sub_y', 'sub_m']) await web.syncSubscription({ db, stripe, id });
    expect(await web.currentSubscription(db, 5)).toMatchObject({ stripe_subscription_id: 'sub_m', premiumAccess: true });
  });

  it('names the others that go on charging, for the alert after a second purchase', async () => {
    const db = fakeDb({ customers: [row()] });
    const stripe = stripeWith({ subs: [plan('sub_1', 'cus_1', 'active', 30), plan('sub_old', 'cus_1', 'canceled', 5), plan('sub_2', 'cus_1', 'active', 30)] });
    for (const id of ['sub_1', 'sub_old', 'sub_2']) await web.syncSubscription({ db, stripe, id });
    expect(await web.otherLiveSubscriptions(db, 5, 'sub_2')).toEqual(['sub_1']);
  });

  it('opens the billing portal where a subscription still renews, the second purchase included', async () => {
    const db = fakeDb({ customers: [row()], aliases: [{ stripe_customer_id: 'cus_2', billing_customer_id: 5 }] });
    const first = plan('sub_1', 'cus_1', 'active', 30);
    const stripe = stripeWith({ subs: [first, plan('sub_2', 'cus_2', 'active', 30)] });
    const open = (customer = row()) => web.portalCustomer({ db, stripe, customer });
    expect(await open()).toBe('cus_1');
    first.cancel_at_period_end = true;
    expect(await open()).toBe('cus_2');
    // a stranger who paid on the website for this address must not see what others bought for it
    await expect(open(row({ key_from_checkout: 1 }))).rejects.toMatchObject({ code: 'verification_required', status: 409 });
  });

  it('a website buyer who came back manages the new plan after a sign-in by mail, and nobody else does', async () => {
    const identity = require('../api/billing-identity.js');
    const db = fakeDb({ customers: [row({ key_from_checkout: 1 })], aliases: [] });
    const stripe = stripeWith({ subs: [plan('sub_1', 'cus_1', 'canceled', -1), plan('sub_2', 'cus_2', 'active', 30)] });
    expect(await identity.signinKey(db, 'cus_1')).toBe('cus_1'); // nothing to keep apart yet
    db.state.aliases.push({ stripe_customer_id: 'cus_2', billing_customer_id: 5 });
    const key = await identity.signinKey(db, 'cus_1');
    expect(key).toMatch(/^cus_key_[a-f0-9]{48}$/);
    expect(await identity.signinKey(db, 'cus_1')).toBe(key);
    const open = async (id) => web.portalCustomer({ db, stripe, customer: await identity.findCustomer(db, id) });
    expect(await open(key)).toBe('cus_2');
    await expect(open('cus_1')).rejects.toMatchObject({ code: 'verification_required' });
    expect(await identity.findCustomer(db, `cus_key_${'0'.repeat(48)}`)).toBeUndefined();
  });
});

describe('a refund', () => {
  const refund = async (charge, { days = 360 } = {}) => {
    const db = fakeDb({ customers: [row()] });
    const sub = plan('sub_1', 'cus_1', 'active', days);
    const stripe = stripeWith({ subs: [sub], charges: [{ id: 'ch_1', refunded: true, invoice: { subscription: 'sub_1', lines: { data: [{ period: { end: sub.current_period_end } }] } }, ...charge }] });
    await web.syncSubscription({ db, stripe, id: 'sub_1' });
    const ended = await web.endRefundedPeriod({ db, stripe, charge: { id: 'ch_1' } });
    return { db, stripe, sub, ended, now: () => web.currentSubscription(db, 5) };
  };

  it('of the whole current period ends Premium now, and later events do not bring it back', async () => {
    const r = await refund({});
    expect(await r.now()).toMatchObject({ status: 'canceled', premiumAccess: false });
    r.stripe.all.set('sub_1', { ...r.sub, status: 'canceled' });
    await web.syncSubscription({ db: r.db, stripe: r.stripe, id: 'sub_1' });
    expect(await r.now()).toMatchObject({ premiumAccess: false });
  });

  it('does not take the next paid period', async () => {
    const r = await refund({});
    r.stripe.all.set('sub_1', { ...r.sub, current_period_end: r.sub.current_period_end + 30 * 86_400 });
    await web.syncSubscription({ db: r.db, stripe: r.stripe, id: 'sub_1' });
    expect(await r.now()).toMatchObject({ status: 'active', premiumAccess: true });
  });

  it.each([
    ['in part', { refunded: false }],
    ['of an earlier period', { invoice: { subscription: 'sub_1', lines: { data: [{ period: { end: sec(Date.now() - DAY) } }] } } }],
    ['of a longer plan the customer has since left', { invoice: { subscription: 'sub_1', lines: { data: [{ period: { end: sec(Date.now() + 700 * DAY) } }] } } }],
    ['of something that is no subscription', { invoice: null }],
  ])('%s changes nothing', async (_, charge) => {
    const r = await refund(charge);
    expect(r.ended).toBe(false);
    expect(await r.now()).toMatchObject({ status: 'active', premiumAccess: true });
  });
});

describe('a checkout in the app, for a typed address', () => {
  const buy = (db, stripe) => web.appCheckoutCustomer({ pool: db, stripe, email: 'buyer@example.com' });
  const withSub = async (sub, customer = row()) => {
    const db = fakeDb({ customers: [customer] });
    const stripe = stripeWith({ subs: [sub] });
    await web.syncSubscription({ db, stripe, id: sub.id });
    return { db, stripe };
  };

  it('sells to a new address, with the trial', async () => {
    const db = fakeDb();
    expect(await buy(db, stripeWith())).toEqual({ customerId: 'cus_made1', applyTrial: true });
    expect(db.state.customers).toMatchObject([{ email: 'buyer@example.com', stripe_customer_id: 'cus_made1' }]);
  });

  it.each(['active', 'trialing', 'past_due'])('does not sell a second subscription beside one that is %s', async (status) => {
    const { db, stripe } = await withSub(plan('sub_1', 'cus_1', status, 30));
    expect(await buy(db, stripe)).toEqual({ alreadySubscribed: true });
  });

  it('asks Stripe before it turns a buyer away: the stored plan may have ended', async () => {
    const { db, stripe } = await withSub(plan('sub_1', 'cus_1', 'active', 30));
    stripe.all.set('sub_1', plan('sub_1', 'cus_1', 'canceled', -1));
    expect(await buy(db, stripe)).toEqual({ customerId: 'cus_1', applyTrial: false });
    const gone = await withSub(plan('sub_1', 'cus_1', 'active', 30));
    gone.stripe.all.clear();
    expect(await buy(gone.db, gone.stripe)).toEqual({ customerId: 'cus_1', applyTrial: false });
  });

  it('never sells on a customer whose key a website buyer holds: once paid, the address moves to a new one', async () => {
    const db = fakeDb();
    const stranger = subscription({ customer: 'cus_new' });
    const token = await web.mintActivationToken({ db, stripe: fakeStripe({ sub: stranger }), sessionId: SESSION, now: () => NOW, log: quiet });
    const held = await web.redeemActivationToken({ db, token: token.token, now: () => NOW });
    const stripe = stripeWith({ subs: [plan('sub_new', 'cus_new', 'canceled', -1)] });
    const sold = await buy(db, stripe);
    expect(sold).toEqual({ customerId: 'cus_made1', applyTrial: false, moves: true });
    expect(sold.customerId).not.toBe(held.customerId);
    // Only looked at, twice: the address stays where its plan may come back.
    expect(await buy(db, stripe)).toEqual(sold);
    expect(db.state.customers).toMatchObject([{ email: 'buyer@example.com', stripe_customer_id: 'cus_new' }]);
    // Paid. Its events can come in any order, and at once.
    stripe.all.set('sub_app', plan('sub_app', 'cus_made1', 'active', 30));
    await Promise.all([1, 2].map(() => web.ensureBillingCustomer(db, stripe, 'cus_made1', 'buyer@example.com', 'sub_app')));
    expect(db.state.customers).toHaveLength(2);
    expect(db.state.aliases).toEqual([]);
    const [old, mine] = db.state.customers;
    expect(mine).toMatchObject({ email: 'buyer@example.com', stripe_customer_id: 'cus_made1', trial_used: 1 });
    expect(old.stripe_customer_id).toBe('cus_new');
    expect(web.addressOf(old)).toBeNull();
  });

  it('the address stays while the first payment has not gone through, and moves when it has', async () => {
    const before = row({ key_from_checkout: 1, app_customer_id: 'cus_made1' });
    const db = fakeDb({ customers: [{ ...before }] });
    const stripe = stripeWith();
    stripe.customers.retrieve = async (id) => ({ id, email: before.email });
    const event = async (status) => {
      const sub = plan('sub_app', 'cus_made1', status, 30);
      if (status) stripe.all.set(sub.id, sub); else stripe.all.clear();
      await web.ensureBillingCustomer(db, stripe, 'cus_made1', '', sub.id);
      await web.syncSubscription({ db, stripe, id: sub.id, event: sub });
    };
    for (const status of ['incomplete', 'incomplete_expired', null]) {
      await event(status);
      expect(db.state).toMatchObject({ customers: [before], aliases: [], subs: [] });
    }
    await event('incomplete');
    const session = checkoutSession({ customer: 'cus_made1', subscription: 'sub_app', customer_details: { email: before.email }, metadata: {} });
    expect(await web.applyCheckoutCompleted({ db, stripe, session, log: quiet })).toBeNull();
    expect(db.state.customers).toEqual([before]);
    await event('active');
    expect(db.state.customers).toMatchObject([{ id: 5, stripe_customer_id: 'cus_1' }, { email: before.email, stripe_customer_id: 'cus_made1' }]);
    expect(db.state.subs).toMatchObject([{ stripe_subscription_id: 'sub_app', billing_customer_id: db.state.customers[1].id }]);
  });
});

// ── server wiring (server.js cannot boot under vitest) ──────────────────────
describe('server wiring', () => {
  const server = readFileSync('website/api/server.js', 'utf8');

  it('takes a checkout with no email and lets Stripe collect it', () => {
    expect(server).toMatch(/const webCheckout = !email;/);
    expect(server).toMatch(/if \(!webCheckout && !isValidEmail\(email\)\)/);
    expect(server).toMatch(/webSessionParams\(/);
  });

  it('answers a plain form post with a redirect to Stripe', () => {
    expect(server).toMatch(/isFormPost\(req\)[\s\S]{0,200}res\.redirect\(303, session\.url\)/);
  });

  it('builds the customer from the webhook, subscription events included', () => {
    expect(server).toMatch(/applyCheckoutCompleted\(\{ db, stripe, session/);
    expect(server).toMatch(/ensureBillingCustomer\(db, stripe, sub\.customer, '', sub\.id\)/);
  });

  it('serves the mint and the redeem on rate-limited routes', () => {
    expect(server).toMatch(/app\.post\('\/api\/billing\/activation-token', mutationLimiter, requireBilling/);
    expect(server).toMatch(/app\.post\('\/api\/billing\/activate', mutationLimiter, requireBilling/);
    expect(server).toMatch(/mintActivationToken\(/);
    expect(server).toMatch(/redeemActivationToken\(/);
  });

  it('turns a second app purchase away with a reason old apps can show', () => {
    expect(server).toMatch(/status\(409\)\.json\(\{\s*error: 'already_subscribed',\s*message: '/);
  });

  it('pricing does not read the typed address, and checkout says trial only where Stripe gives one', () => {
    const start = server.indexOf("app.get('/api/billing/pricing'");
    expect(server.slice(start, server.indexOf('\napp.', start + 1))).not.toMatch(/email/);
    expect(server).toMatch(/const trialApplied = buyer\.applyTrial && interval === 'yearly';\s*if \(trialApplied\) \{\s*sessionParams\.subscription_data/);
    expect(server).toMatch(/res\.json\(\{ url: session\.url, trialApplied \}\)/);
  });

  it('counts every rate limit per visitor, and never limits Stripe', () => {
    const limiters = [...server.matchAll(/const (\w+) = rateLimit\(\{([\s\S]*?)\n\}\);/g)];
    expect(limiters.length).toBeGreaterThan(8);
    expect(limiters.filter(([, , body]) => !/keyGenerator: /.test(body)).map(([, name]) => name)).toEqual([]);
    expect(server).toMatch(/const STORE_WEBHOOKS = new Set\(\['\/api\/billing\/webhook'/);
  });

  it('a full refund reaches the refund code, and a second purchase the owner', () => {
    expect(server).toMatch(/case 'charge\.refunded':\s*await endRefundedPeriod\(/);
    expect(server).toMatch(/if \(others\.length\) alertDoubleSubscription\(/);
  });

  it('creates the token table at startup', () => {
    expect(readFileSync('website/api/database.js', 'utf8')).toMatch(/CREATE TABLE IF NOT EXISTS billing_activation_tokens/);
    expect(readFileSync('website/api/database.js', 'utf8')).toMatch(/CREATE TABLE IF NOT EXISTS billing_customer_aliases/);
  });
});

void vi;
