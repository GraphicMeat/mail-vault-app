import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Tracing a trial to where its buyer came from. A first visit leaves its source in
// the browser (the campaign tags of a paid ad, or the site that linked here); the
// pricing form and the page Stripe returns to hand it to the server, which files it
// once per subscription. A purchase started inside the app comes back through the
// same page, so it is traced too.
const require = createRequire(import.meta.url);
const web = require('../api/web-billing.js');

const root = resolve('website');
const read = (file) => readFileSync(resolve(root, file), 'utf8');
const KEY = 'mv-ad-source';
const SESSION = 'cs_test_a1B2c3D4e5F6g7H8i9J0';
const DAY = 864e5;
const doms = [];
afterEach(() => { doms.splice(0).forEach((d) => d.window.close()); });

function page(file, search = '', { seed, gpc = false, referrer, extra = [], fetch = vi.fn().mockRejectedValue(new Error('offline')) } = {}) {
  const dom = new JSDOM(read(file), { url: `https://mailvaultapp.com/${file}${search}`, referrer, runScripts: 'outside-only' });
  doms.push(dom);
  const w = dom.window;
  w.matchMedia = () => ({ matches: false });
  w.fetch = fetch;
  w.AbortSignal.timeout = () => undefined;
  w.navigator.sendBeacon = vi.fn();
  if (gpc) Object.defineProperty(w.navigator, 'globalPrivacyControl', { configurable: true, value: true });
  if (seed) w.localStorage.setItem(KEY, typeof seed === 'string' ? seed : JSON.stringify(seed));
  for (const script of ['assets/english-site.js', ...extra]) w.eval(read(script));
  return { w, doc: w.document, fetch, raw: () => w.localStorage.getItem(KEY), stored: () => JSON.parse(w.localStorage.getItem(KEY) || 'null') };
}
const remembered = (over = {}) => ({
  utm_source: 'reddit', utm_medium: 'paid', utm_campaign: 'de-mailstore', utm_content: '', utm_term: '',
  first_landing: '/de/guides/mailstore-alternative-mac.html', first_touch: '2026-12-01', at: Date.now() - DAY, ...over,
});

describe('remembering the ad a visit came from', () => {
  it('keeps the campaign tags, the landing page and the day of a paid visit', () => {
    const { stored } = page('index.html', '?utm_source=reddit&utm_medium=paid&utm_campaign=de');
    expect(stored()).toMatchObject({ utm_source: 'reddit', utm_medium: 'paid', utm_campaign: 'de', first_landing: '/index.html' });
    expect(stored().first_touch).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof stored().at).toBe('number');
  });

  it('keeps the site an unpaid visit came from, and never the page on it', () => {
    const search = page('guides/mailstore-alternatives-compared.html', '', { referrer: 'https://www.google.com/search?q=private+words' });
    expect(search.stored()).toMatchObject({
      utm_source: 'google.com', utm_medium: 'organic', utm_campaign: '', first_landing: '/guides/mailstore-alternatives-compared.html',
    });
    expect(search.stored().first_touch).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(search.raw()).not.toMatch(/private/);
    const post = page('index.html', '', { referrer: 'https://www.reddit.com/r/selfhosted/comments/abc/thread/' });
    expect(post.stored()).toMatchObject({ utm_source: 'reddit.com', utm_medium: 'referral' });
    expect(post.raw()).not.toMatch(/selfhosted/);
    expect(page('index.html', '', { referrer: 'https://search.brave.com/' }).stored()).toMatchObject({ utm_source: 'search.brave.com', utm_medium: 'organic' });
  });

  it('calls a visit with no outside referrer direct', () => {
    expect(page('index.html').stored()).toMatchObject({ utm_source: 'direct', utm_medium: 'direct', first_landing: '/index.html' });
    expect(page('index.html', '', { referrer: 'https://mailvaultapp.com/pricing.html' }).stored()).toMatchObject({ utm_source: 'direct', utm_medium: 'direct' });
  });

  it('takes the tags of an unpaid link over its referrer', () => {
    expect(page('index.html', '?utm_source=chatgpt.com', { referrer: 'https://chatgpt.com/' }).stored()).toMatchObject({ utm_source: 'chatgpt.com', utm_medium: 'referral' });
    expect(page('index.html', '?utm_source=newsletter&utm_medium=email&utm_campaign=dec').stored()).toMatchObject({ utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'dec' });
    expect(page('pricing.html', '?utm_source=app&utm_medium=upgrade_button').stored()).toMatchObject({ utm_source: 'app', utm_medium: 'upgrade_button' });
  });

  it('lets the first unpaid source win, but a paid ad replaces it', () => {
    const first = remembered({ utm_source: 'google.com', utm_medium: 'organic', utm_campaign: '', first_landing: '/' });
    expect(page('index.html', '', { seed: first, referrer: 'https://www.reddit.com/' }).stored().utm_source).toBe('google.com');
    const ad = page('de/index.html', '?utm_source=reddit&utm_medium=paid&utm_campaign=de', { seed: first });
    expect(ad.stored()).toMatchObject({ utm_source: 'reddit', utm_medium: 'paid', utm_campaign: 'de', first_landing: '/de/index.html' });
    // And an ad is never replaced by a later unpaid visit.
    expect(page('index.html', '', { seed: remembered(), referrer: 'https://www.google.com/' }).stored().utm_source).toBe('reddit');
  });

  it('does not start remembering on the way back from a checkout', () => {
    expect(page('billing-success.html', `?cs=${SESSION}`).raw()).toBeNull();
    expect(page('billing-success.html', `?session_id=${SESSION}`).raw()).toBeNull();
    expect(page('billing-success.html', '', { referrer: 'https://checkout.stripe.com/c/pay/x' }).raw()).toBeNull();
  });

  it('counts an ad click id with no utm tags as a paid Reddit visit', () => {
    expect(page('index.html', '?rdt_cid=abc123').stored()).toMatchObject({ utm_source: 'reddit', utm_medium: 'paid' });
  });

  it('lets the first ad win for 90 days, then takes the next one', () => {
    const fresh = page('index.html', '?utm_source=google&utm_medium=cpc&utm_campaign=later', { seed: remembered() });
    expect(fresh.stored().utm_campaign).toBe('de-mailstore');
    const stale = page('index.html', '?utm_source=google&utm_medium=cpc&utm_campaign=later', { seed: remembered({ at: Date.now() - 91 * DAY }) });
    expect(stale.stored()).toMatchObject({ utm_source: 'google', utm_campaign: 'later' });
  });

  it('never remembers a browser that sends Global Privacy Control, and forgets what it held', () => {
    expect(page('index.html', '?utm_source=reddit&utm_medium=paid', { gpc: true }).raw()).toBeNull();
    expect(page('index.html', '', { gpc: true, seed: remembered() }).raw()).toBeNull();
    expect(page('index.html', '', { gpc: true, referrer: 'https://www.google.com/' }).raw()).toBeNull();
  });

  it('forgets on request from the privacy page, and stays forgetful', () => {
    const { doc, raw } = page('privacy.html', '', { seed: remembered() });
    doc.querySelector('[data-ad-source-forget]').click();
    expect(raw()).toBe('off');
    expect(doc.querySelector('[data-ad-source-status]').textContent).toMatch(/no longer remembers/);
    // A later visit in a browser that objected stores nothing, and nothing is reported.
    expect(page('index.html', '', { seed: 'off', referrer: 'https://www.google.com/' }).raw()).toBe('off');
    const later = page('billing-success.html', `?utm_source=reddit&utm_medium=paid&cs=${SESSION}`, { seed: 'off' });
    expect(later.raw()).toBe('off');
    expect(later.fetch.mock.calls.filter(([url]) => url === '/api/billing/attribution')).toHaveLength(0);
  });

  it('says so in the privacy policy', () => {
    const html = read('privacy.html');
    expect(html).toMatch(/Where a subscription came from/);
    expect(html).toMatch(/local storage for up to 90 days/);
    expect(html).toMatch(/only its name, never the page you were on/);
    expect(html).not.toMatch(/did not begin on a paid ad store nothing/);
    expect(html).toMatch(/never sent to Reddit or any other advertiser/);
    expect(html).toContain('data-ad-source-forget');
  });

  it('bounds what it keeps', () => {
    const { stored } = page('index.html', `?utm_source=reddit&utm_medium=paid&utm_campaign=${'x'.repeat(900)}`);
    expect(stored().utm_campaign).toHaveLength(200);
  });
});

describe('pricing form', () => {
  const form = (doc) => doc.querySelector('form[data-web-checkout]');
  const field = (doc, name) => form(doc).querySelectorAll(`[name="${name}"]`);

  it('sends the remembered ad when the address carries no tags', () => {
    const { doc } = page('pricing.html', '', { seed: remembered(), extra: ['assets/web-checkout.js'] });
    expect(field(doc, 'utm_source')[0].value).toBe('reddit');
    expect(field(doc, 'utm_campaign')[0].value).toBe('de-mailstore');
    expect(field(doc, 'first_touch')[0].value).toBe('2026-12-01');
    // `landing` stays the page the form is on; the page the ad led to rides beside it.
    expect(field(doc, 'landing')).toHaveLength(1);
    expect(field(doc, 'landing')[0].value).toBe('pricing');
    expect(field(doc, 'first_landing')[0].value).toBe('/de/guides/mailstore-alternative-mac.html');
    expect(field(doc, 'at')).toHaveLength(0);
  });

  it('credits the remembered ad over tags in the address, such as the app\'s upgrade link', () => {
    const { doc } = page('pricing.html', '?utm_source=app&utm_medium=upgrade_button', { seed: remembered(), extra: ['assets/web-checkout.js'] });
    expect(field(doc, 'utm_source')).toHaveLength(1);
    expect(field(doc, 'utm_source')[0].value).toBe('reddit');
    expect(field(doc, 'utm_medium')[0].value).toBe('paid');
  });

  it('sends a first visit that lands on the form with the tags in its address', () => {
    const { doc } = page('pricing.html', '?utm_source=newsletter', { extra: ['assets/web-checkout.js'] });
    expect(field(doc, 'utm_source')).toHaveLength(1);
    expect(field(doc, 'utm_source')[0].value).toBe('newsletter');
    expect(field(doc, 'first_landing')[0].value).toBe('/pricing.html');
    expect(field(doc, 'landing')[0].value).toBe('pricing');
  });

  it('sends an unpaid source the same way', () => {
    const seed = remembered({ utm_source: 'google.com', utm_medium: 'organic', utm_campaign: '', first_landing: '/guides/x.html' });
    const { doc } = page('pricing.html', '?utm_source=app&utm_medium=upgrade_button', { seed, extra: ['assets/web-checkout.js'] });
    expect(field(doc, 'utm_source')[0].value).toBe('google.com');
    expect(field(doc, 'utm_medium')[0].value).toBe('organic');
    expect(field(doc, 'first_landing')[0].value).toBe('/guides/x.html');
  });

  it('forgets a source older than 90 days and starts again from this visit', () => {
    const { doc } = page('pricing.html', '', { seed: remembered({ at: Date.now() - 91 * DAY }), extra: ['assets/web-checkout.js'] });
    expect(field(doc, 'utm_source')[0].value).toBe('direct');
    expect(field(doc, 'utm_campaign')).toHaveLength(0);
    expect(field(doc, 'landing')[0].value).toBe('pricing');
  });

  it('adds nothing but the page for a browser that objected', () => {
    const { doc } = page('pricing.html', '', { seed: 'off', extra: ['assets/web-checkout.js'] });
    expect(field(doc, 'utm_source')).toHaveLength(0);
    expect(field(doc, 'landing')[0].value).toBe('pricing');
  });
});

describe('the page Stripe returns to', () => {
  const welcome = (search, opts) => page('billing-success.html', search, { extra: ['assets/welcome.js'], ...opts });
  const sent = (fetch) => fetch.mock.calls.filter(([url]) => url === '/api/billing/attribution');

  it('reports the remembered ad for a purchase started in the app, and keeps the app view', () => {
    const { w, doc, fetch } = welcome(`?cs=${SESSION}`, { seed: remembered() });
    expect(sent(fetch)).toHaveLength(1);
    const [, init] = sent(fetch)[0];
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      sessionId: SESSION, utm_source: 'reddit', utm_medium: 'paid', utm_campaign: 'de-mailstore', utm_content: '', utm_term: '',
      first_landing: '/de/guides/mailstore-alternative-mac.html', first_touch: '2026-12-01',
    });
    // The id is a credential: gone from the address bar, and the page stays the app variant.
    expect(w.location.search).toBe('');
    expect(doc.querySelector('[data-welcome-activate]').hidden).toBe(true);
    expect([...doc.querySelectorAll('[data-welcome-app]')].every((el) => !el.hidden)).toBe(true);
  });

  it('reports it after a web checkout too', () => {
    const { fetch } = welcome(`?session_id=${SESSION}`, { seed: remembered() });
    expect(JSON.parse(sent(fetch)[0][1].body).sessionId).toBe(SESSION);
  });

  it('reports an unpaid source for a purchase started in the app', () => {
    const seed = remembered({ utm_source: 'google.com', utm_medium: 'organic', utm_campaign: '', first_landing: '/guides/x.html' });
    const { fetch } = welcome(`?cs=${SESSION}`, { seed });
    expect(JSON.parse(sent(fetch)[0][1].body)).toMatchObject({ sessionId: SESSION, utm_source: 'google.com', utm_medium: 'organic', first_landing: '/guides/x.html' });
  });

  it('sends nothing when no source is remembered, or the id is not a checkout session', () => {
    expect(sent(welcome(`?cs=${SESSION}`).fetch)).toHaveLength(0);
    expect(sent(welcome('?cs=not-a-session', { seed: remembered() }).fetch)).toHaveLength(0);
    expect(sent(welcome('', { seed: remembered() }).fetch)).toHaveLength(0);
  });

  it('keeps the checkout id away from the Reddit pixel', () => {
    expect(read('assets/reddit-pixel.js')).toMatch(/\(session_id\|cs\|token\)/);
  });
});

// ── server ──────────────────────────────────────────────────────────────────
const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const quiet = { warn() {}, error() {} };
function fakeDb() {
  const rows = [];
  return {
    rows,
    execute: async (sql, params = []) => {
      if (/INSERT IGNORE INTO billing_attribution/.test(sql)) {
        if (rows.some((r) => r.stripe_subscription_id === params[0])) return [{ affectedRows: 0 }, undefined];
        const [stripe_subscription_id, stripe_session_id, utm_source, utm_medium, utm_campaign, utm_content, utm_term, landing, first_landing, first_touch] = params;
        rows.push({ stripe_subscription_id, stripe_session_id, utm_source, utm_medium, utm_campaign, utm_content, utm_term, landing, first_landing, first_touch });
        return [{ affectedRows: 1 }, undefined];
      }
      throw new Error('fakeDb: unhandled SQL: ' + sql);
    },
  };
}
const session = (over = {}) => ({
  id: SESSION, mode: 'subscription', status: 'complete', payment_status: 'no_payment_required',
  created: Math.floor((NOW - 60_000) / 1000), customer: 'cus_new', subscription: 'sub_new', metadata: {}, ...over,
});
function fakeStripe({ found = session(), missing = false, updateFails = false } = {}) {
  const updates = [];
  return {
    updates,
    checkout: { sessions: { retrieve: async () => {
      if (missing) throw Object.assign(new Error('No such checkout.session'), { code: 'resource_missing' });
      return found;
    } } },
    subscriptions: { update: async (id, params) => {
      if (updateFails) throw new Error('stripe down');
      updates.push([id, params]);
    } },
  };
}
const tags = { utm_source: 'reddit', utm_medium: 'paid', utm_campaign: 'de-mailstore', first_landing: '/de/', first_touch: '2026-12-01' };
const attribute = (over = {}) => web.attributeCheckout({ db: fakeDb(), stripe: fakeStripe(), sessionId: SESSION, attribution: tags, now: () => NOW, log: quiet, ...over });

describe('filing the source of a subscription', () => {
  it('writes one row and puts the same tags on the Stripe subscription', async () => {
    const db = fakeDb();
    const stripe = fakeStripe();
    expect(await attribute({ db, stripe })).toBe(true);
    expect(db.rows).toEqual([{
      stripe_subscription_id: 'sub_new', stripe_session_id: SESSION, utm_source: 'reddit', utm_medium: 'paid',
      utm_campaign: 'de-mailstore', utm_content: null, utm_term: null, landing: null, first_landing: '/de/', first_touch: '2026-12-01',
    }]);
    expect(stripe.updates).toEqual([['sub_new', { metadata: tags }]]);
  });

  it('never changes a source once filed', async () => {
    const db = fakeDb();
    const stripe = fakeStripe();
    await attribute({ db, stripe });
    expect(await attribute({ db, stripe, attribution: { utm_source: 'forged', utm_campaign: 'other' } })).toBe(false);
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].utm_source).toBe('reddit');
    expect(stripe.updates).toHaveLength(1);
  });

  it('files nothing without a source, and drops fields it does not know', async () => {
    const db = fakeDb();
    const stripe = fakeStripe();
    expect(await attribute({ db, stripe, attribution: { utm_campaign: 'orphan', evil: 'x' } })).toBe(false);
    expect(db.rows).toHaveLength(0);
    await attribute({ db, stripe, attribution: { ...tags, evil: 'x', at: 123, utm_campaign: 'y'.repeat(900) } });
    expect(stripe.updates[0][1].metadata).not.toHaveProperty('evil');
    expect(stripe.updates[0][1].metadata).not.toHaveProperty('at');
    expect(stripe.updates[0][1].metadata.utm_campaign).toHaveLength(500);
    expect(db.rows[0].utm_campaign).toHaveLength(255);
  });

  it('keeps the row when Stripe will not take the metadata', async () => {
    const db = fakeDb();
    expect(await attribute({ db, stripe: fakeStripe({ updateFails: true }) })).toBe(true);
    expect(db.rows).toHaveLength(1);
  });

  it('refuses junk ids, unknown, unfinished and day-old checkouts', async () => {
    await expect(attribute({ sessionId: 'nope' })).rejects.toMatchObject({ code: 'invalid_session', status: 400 });
    await expect(attribute({ sessionId: undefined })).rejects.toMatchObject({ code: 'invalid_session' });
    await expect(attribute({ stripe: fakeStripe({ missing: true }) })).rejects.toMatchObject({ code: 'session_not_found', status: 404 });
    await expect(attribute({ stripe: fakeStripe({ found: session({ status: 'open' }) }) })).rejects.toMatchObject({ code: 'session_incomplete', status: 409 });
    await expect(attribute({ stripe: fakeStripe({ found: session({ mode: 'payment' }) }) })).rejects.toMatchObject({ code: 'session_incomplete' });
    await expect(attribute({ stripe: fakeStripe({ found: session({ created: Math.floor((NOW - 25 * 3600_000) / 1000) }) }) })).rejects.toMatchObject({ code: 'session_expired', status: 410 });
  });

  it('files the tags a web checkout carried in its own metadata', async () => {
    const db = fakeDb();
    const stripe = fakeStripe();
    const carried = session({ metadata: { source: 'web', utm_source: 'meta', utm_medium: 'cpc', landing: 'start' } });
    expect(await web.recordAttribution({ db, stripe, session: carried, attribution: carried.metadata, log: quiet })).toBe(true);
    expect(db.rows[0]).toMatchObject({ utm_source: 'meta', utm_medium: 'cpc', landing: 'start' });
    // `source: 'web'` is the checkout kind, not an ad tag.
    expect(stripe.updates[0][1].metadata).toEqual({ utm_source: 'meta', utm_medium: 'cpc', landing: 'start' });
  });
});

describe('server wiring', () => {
  const server = read('api/server.js');
  const billing = read('api/web-billing.js');

  it('serves the report on a rate-limited route', () => {
    expect(server).toMatch(/app\.post\('\/api\/billing\/attribution', mutationLimiter, requireBilling/);
    expect(server).toMatch(/attributeCheckout\(\{ db: getPool\(\), stripe, sessionId, attribution \}\)/);
  });

  it('returns an in-app checkout to the welcome page with its session id under `cs`', () => {
    expect(server).toMatch(/success_url: `\$\{appSuccessUrl\}\$\{appSuccessUrl\.includes\('\?'\) \? '&' : '\?'\}cs=\{CHECKOUT_SESSION_ID\}`/);
  });

  it('files web checkout tags when the checkout completes, without risking the checkout', () => {
    expect(billing).toMatch(/try \{ await recordAttribution\(\{ db, stripe, session, attribution: session\.metadata, log \}\); \}\s*catch/);
  });

  it('creates the table at startup', () => {
    expect(read('api/database.js')).toMatch(/CREATE TABLE IF NOT EXISTS billing_attribution/);
  });
});
