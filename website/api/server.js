// Load .env from multiple possible locations
const fs = require('fs');
const pathMod = require('path');
function loadEnvFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      const key = trimmed.substring(0, eqIdx).trim();
      const val = trimmed.substring(eqIdx + 1).trim();
      if (!process.env[key]) process.env[key] = val;
    }
    return true;
  } catch { return false; }
}
// Try: same dir as server.js, then project root
loadEnvFile(pathMod.join(__dirname, '.env')) ||
loadEnvFile(pathMod.join(process.cwd(), '.env')) ||
loadEnvFile('/home/u369747114/domains/mailvaultapp.com/.env');

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
let stripe;
try { stripe = process.env.STRIPE_SECRET_KEY ? require('stripe')(process.env.STRIPE_SECRET_KEY) : null; } catch { stripe = null; }
const path = require('path');
const analytics = require('meatlytics');
const { getPool, initDatabase } = require('./database');
const {
  findCustomer, findCustomerByLegacyEmail, findSeatHolder, seatRefreshOpen, legacyEmailSignInOpen, legacyEmailSignInExpired, legacyView,
  adminAuthorized, CUSTOMER_ID_REQUIRED, APP_UPDATE_REQUIRED,
} = require('./billing-identity');
const {
  ActivationError, computePremiumAccess, webSessionParams, ensureBillingCustomer, upsertSubscription,
  applyCheckoutCompleted, mintActivationToken, mintSigninToken, redeemActivationToken, redeemRequestToken, attributeCheckout,
} = require('./web-billing');

const app = express();
const PORT = process.env.PORT || 3001;
let dbError = null;

// Self-hosted analytics (meatlytics): /gm.js, /gm/e, /_analytics, /gm/api/*.
// Mounted first — it reads POST /gm/e's raw body itself, so it must run before
// the JSON body parser and rate limiter below would otherwise touch it.
const analyticsPeers = [];
if (process.env.GRAPHICMEAT_ANALYTICS_URL) {
  analyticsPeers.push({
    name: 'graphicmeat',
    url: process.env.GRAPHICMEAT_ANALYTICS_URL,
    apiKey: process.env.GRAPHICMEAT_ANALYTICS_KEY,
  });
}
const homeTest = require('./home-test');
const tracker = analytics({
  siteId: 'mailvault',
  // Caddy trusts Cloudflare origin pulls only. X-Forwarded-For identifies the edge.
  clientIP: req => req.headers['cf-connecting-ip'],
  dbPath: path.join(__dirname, 'analytics.db'),
  apiKey: process.env.ANALYTICS_API_KEY,
  peers: analyticsPeers,
  // New users vs updates: GitHub installer downloads against the installer-file
  // clicks the tracker records here (dmg / setup.exe / deb links).
  github: 'GraphicMeat/mail-vault-app',
});
const serveExperiment = require('./site-delivery').delivery(tracker);
app.use((req, res, next) => {
  if (req.headers['x-mailvault-page'] === '1' && !/^\/(api|gm|_analytics)(\/|$)/.test(req.path)) {
    return serveExperiment(req, res);
  }
  next();
});
app.use(tracker);
app.get('/_analytics/home-test', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!tracker.auth.isSession(req)) return res.status(401).send('<a href="/_analytics">Sign in to Meatlytics</a>, then reopen the comparison.');
  try {
    res.send(await homeTest.report(tracker.store.db, getPool()));
  } catch (error) {
    console.error('Homepage report failed', error.message);
    res.status(503).send('Report unavailable');
  }
});

// ---- GraphicMeat partner API ----
//
// This site used to build its own nodemailer transport here. It never worked:
// `nodemailer` was not installed in the deployed tree, the require threw, and
// every sendMail call sat behind a null check — no welcome mail ever went
// out. Rather than install the dependency and keep a
// second copy of the Purelymail credentials on this host, all mail now goes
// through graphicmeat.com, which already had a working sender.
//
// This site therefore needs NO SMTP_* variables at all.
//
// graphicmeat.com owns the Purelymail credentials and the shared subscriber
// table; this site holds neither. One mail path, one credential to rotate.
// Rows land there tagged source='mailvault' so they can never be swept into a
// GraphicMeat newsletter send — those addresses did not consent to that.
const GM_URL = (process.env.GRAPHICMEAT_PARTNER_URL || '').replace(/\/$/, '');
const GM_KEY = process.env.GRAPHICMEAT_PARTNER_KEY;
const gmConfigured = () => Boolean(GM_URL && GM_KEY);

if (!gmConfigured()) {
  console.warn('GRAPHICMEAT_PARTNER_URL/KEY not set — subscribe mail will not be sent.');
}

async function sendViaGraphicMeat(endpoint, payload) {
  if (!gmConfigured()) throw new Error('graphicmeat partner API not configured');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000); // never hang a form submit on it
  try {
    const res = await fetch(`${GM_URL}/api/partner/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-partner-key': GM_KEY },
      body: JSON.stringify({ source: 'mailvault', ...payload }),
      signal: ctrl.signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `partner ${endpoint} failed: ${res.status}`);
    return body;
  } finally {
    clearTimeout(timer);
  }
}

// ===========================================
// Middleware
// ===========================================

// Security headers
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false
}));

// CORS - allow requests from your website
app.use(cors({
  origin: (process.env.CORS_ORIGIN || '*').split(','),
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type']
}));

// Parse JSON bodies — skip for Stripe webhook (needs raw body for signature verification)
// urlencoded is here so the newsletter form keeps working with JavaScript
// switched off: a plain <form method="post"> posts form-encoded, and those
// requests get a redirect back to the page instead of a JSON body.
app.use((req, res, next) => {
  if (req.originalUrl === '/api/billing/webhook') return next();
  express.json({ limit: '64kb' })(req, res, (err) => {
    if (err) return next(err);
    express.urlencoded({ extended: false, limit: '64kb' })(req, res, next);
  });
});

// True when the request came from a plain form submit rather than fetch().
// Those senders cannot read a JSON reply, so they get a redirect they can follow.
const isFormPost = (req) => req.is('application/x-www-form-urlencoded');

// Redirect targets are fixed strings, never built from request input — a form
// field that reached the Location header would be an open redirect.
const FORM_RESULTS = {
  subscribe: { ok: '/?subscribed=1#newsletter', error: '/?subscribe_error=1#newsletter' },
};
const redirectForm = (res, kind, ok) => res.redirect(303, FORM_RESULTS[kind][ok ? 'ok' : 'error']);

// Email-me-the-link results: one fixed string per locale, placement and outcome,
// built here once. The posted lang and placement fields only pick a row.
const { LOCALES: SEND_LINK_LOCALES, resolveLocale, localePath, renderConfirmPage } = require('./send-link-email');
const SEND_LINK_ANCHORS = { hero: '#main', final: '#download' };
const SEND_LINK_RESULTS = {};
const CONFIRM_RESULTS = {};
for (const locale of Object.keys(SEND_LINK_LOCALES)) {
  const home = localePath(locale);
  SEND_LINK_RESULTS[locale] = {};
  for (const [placement, anchor] of Object.entries(SEND_LINK_ANCHORS)) {
    SEND_LINK_RESULTS[locale][placement] = {};
    for (const outcome of ['sent', 'invalid', 'limited', 'failed']) {
      SEND_LINK_RESULTS[locale][placement][outcome] = `${home}?send_link=${outcome}${anchor}`;
    }
  }
  // updates-confirm.html shows each state with :target, so it needs no script.
  CONFIRM_RESULTS[locale] = {};
  for (const outcome of ['subscribed', 'expired', 'failed']) {
    CONFIRM_RESULTS[locale][outcome] = `${home}updates-confirm.html#${outcome}`;
  }
}
const pickPlacement = (value) => (Object.prototype.hasOwnProperty.call(SEND_LINK_ANCHORS, value) ? value : 'hero');
const redirectSendLink = (res, body, outcome) => res.redirect(303,
  SEND_LINK_RESULTS[resolveLocale(body && body.lang)][pickPlacement(body && body.placement)][outcome === 'unavailable' ? 'failed' : outcome]);
const redirectConfirm = (res, lang, outcome) => res.redirect(303, CONFIRM_RESULTS[resolveLocale(lang)][outcome]);

// Field caps. The client sets maxlength; a POST does not have to honour it.
const LIMITS = { email: 254 };
const tooLong = (value, max) => typeof value === 'string' && value.length > max;

// Trust proxy (for rate limiting behind reverse proxy)
app.set('trust proxy', 1);

// Rate limiting. The store webhooks are exempt: they are signature-gated, and Apple and
// Google deliver bursts from shared addresses (a 429 would only make them retry). The store
// verify routes are exempt too: they have their own per-visitor and per-install limiters
// (this one counts per Cloudflare edge, and a purchase confirmation must not meet it), and so
// has the sign-in wait, asked every few seconds.
const STORE_WEBHOOKS = new Set(['/api/billing/store/apple/notifications', '/api/billing/store/google/rtdn']);
const STORE_VERIFY = new Set(['/api/billing/store/account', '/api/billing/store/apple/verify', '/api/billing/store/google/verify']);
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  skip: (req) => STORE_WEBHOOKS.has(req.path) || STORE_VERIFY.has(req.path) || req.path === '/api/billing/signin/wait',
  message: { error: 'Too many requests, please try again later.' }
});
app.use(limiter);

// Stricter rate limit for voting
const voteLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: { error: 'Too many votes, please try again later.' }
});

// ===========================================
// Helper: Get client IP
// ===========================================
function getClientIP(req) {
  return req.ip ||
         req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
         req.connection?.remoteAddress ||
         'unknown';
}

// ===========================================
// Serve Static Website
// ===========================================
// In a checkout only. On the server the parent of this folder is not the site (Caddy serves that):
// it holds the API's own source, database and key.
if (fs.existsSync(path.join(__dirname, '..', 'index.html'))) {
  app.use(express.static(path.join(__dirname, '..'), {
    index: 'index.html'
  }));
}

// ===========================================
// API Routes
// ===========================================

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), prices: pricesOk });
});

// -------------------------------------------
// "I Want This" Votes
// -------------------------------------------

// Get total vote count
app.get('/api/votes', async (req, res) => {
  try {
    const db = getPool();
    const [rows] = await db.execute('SELECT COUNT(*) as count FROM votes');
    res.json({ count: rows[0].count });
  } catch (error) {
    console.error('Error getting votes:', error);
    res.status(500).json({ error: 'Failed to get vote count' });
  }
});

// Submit a vote
app.post('/api/votes', voteLimiter, async (req, res) => {
  try {
    const db = getPool();
    const ip = getClientIP(req);
    const userAgent = req.headers['user-agent'] || '';
    const ipHash = hashIP(ip);

    // Check if already voted (by IP)
    const [existing] = await db.execute('SELECT id FROM votes WHERE ip_hash = ?', [ipHash]);

    if (existing.length > 0) {
      const [rows] = await db.execute('SELECT COUNT(*) as count FROM votes');
      return res.json({ count: rows[0].count, alreadyVoted: true });
    }

    // Insert new vote
    await db.execute(
      'INSERT INTO votes (ip_hash, user_agent) VALUES (?, ?)',
      [ipHash, userAgent]
    );

    const [rows] = await db.execute('SELECT COUNT(*) as count FROM votes');
    res.json({ count: rows[0].count, alreadyVoted: false });
  } catch (error) {
    console.error('Error submitting vote:', error);
    res.status(500).json({ error: 'Failed to submit vote' });
  }
});

// -------------------------------------------
// Feature Voting
// -------------------------------------------

// Get all features with vote counts
app.get('/api/features', async (req, res) => {
  try {
    const db = getPool();
    const [features] = await db.execute(`
      SELECT
        f.id,
        f.name,
        f.description,
        COUNT(fv.id) as votes
      FROM features f
      LEFT JOIN feature_votes fv ON f.id = fv.feature_id
      GROUP BY f.id, f.name, f.description
      ORDER BY votes DESC, f.id ASC
    `);
    res.json(features);
  } catch (error) {
    console.error('Error getting features:', error);
    res.status(500).json({ error: 'Failed to get features' });
  }
});

// Vote for a feature
app.post('/api/features/:id/vote', voteLimiter, async (req, res) => {
  try {
    const db = getPool();
    const featureId = parseInt(req.params.id);
    const ip = getClientIP(req);
    const ipHash = hashIP(ip);

    // Check if feature exists
    const [feature] = await db.execute('SELECT id FROM features WHERE id = ?', [featureId]);
    if (feature.length === 0) {
      return res.status(404).json({ error: 'Feature not found' });
    }

    // Check if already voted for this feature (by IP)
    const [existing] = await db.execute(
      'SELECT id FROM feature_votes WHERE feature_id = ? AND ip_hash = ?',
      [featureId, ipHash]
    );

    if (existing.length > 0) {
      return res.json({ success: true, alreadyVoted: true });
    }

    // Insert vote
    await db.execute(
      'INSERT INTO feature_votes (feature_id, ip_hash) VALUES (?, ?)',
      [featureId, ipHash]
    );

    res.json({ success: true, alreadyVoted: false });
  } catch (error) {
    console.error('Error voting for feature:', error);
    res.status(500).json({ error: 'Failed to vote for feature' });
  }
});

// -------------------------------------------
// Newsletter Subscription
// -------------------------------------------

// One subscribe path for the newsletter form and for the "Yes, send me updates"
// button behind the email-me-the-link mail and the newsletter confirm mail. Resolves to { created } and throws
// when the database does; each route decides how to answer.
async function addSubscriber(email, req) {
  const db = getPool();
  const address = email.toLowerCase();

  const [existing] = await db.execute('SELECT id FROM subscribers WHERE email = ?', [address]);
  if (existing.length > 0) return { created: false };

  await db.execute(
    'INSERT INTO subscribers (email, ip_hash) VALUES (?, ?)',
    [address, hashIP(getClientIP(req))]
  );

  // Mirror the subscriber into GraphicMeat's table (tagged source='mailvault')
  // and let it send the welcome mail: it holds the only SMTP credentials.
  // The local row above is this site's own record and stands on its own, so a
  // partner failure is logged, not surfaced: the visitor did subscribe here.
  sendViaGraphicMeat('subscribe', {
    email: address,
    fromName: 'MailVault',
    subject: 'Welcome to MailVault updates!',
    text: `Thanks for subscribing to MailVault updates!\n\nYou'll be the first to know about new releases, features, and tips.\n\nIn the meantime:\n- Download MailVault: https://mailvaultapp.com\n- Source code: https://github.com/GraphicMeat/mail-vault-app\n- Join the discussion: https://github.com/GraphicMeat/mail-vault-app/discussions\n\n- The MailVault Team`,
    html: `<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 500px; margin: 0 auto;">
  <h2 style="color: #6366f1;">Welcome to MailVault!</h2>
  <p>Thanks for subscribing. You'll be the first to know about new releases, features, and tips.</p>
  <p>In the meantime:</p>
  <ul>
    <li><a href="https://mailvaultapp.com" style="color: #6366f1;">Download MailVault</a></li>
    <li><a href="https://github.com/GraphicMeat/mail-vault-app" style="color: #6366f1;">Source code on GitHub</a></li>
    <li><a href="https://github.com/GraphicMeat/mail-vault-app/discussions" style="color: #6366f1;">Join the discussion</a></li>
  </ul>
  <p style="color: #94a3b8; font-size: 14px;">- The MailVault Team</p>
</div>`,
  }).catch(err => console.error('Failed to mirror subscriber to GraphicMeat:', err.message));

  return { created: true };
}

// -------------------------------------------
// Email me the download link (homepage, phones and tablets)
// -------------------------------------------
// 1. POST /api/send-link mails the visitor the download link (send-link.js).
// 2. The mail's "Yes, send me updates" button opens GET /api/send-link/confirm.
//    It shows a one-button form and never subscribes: mail scanners and link
//    prefetchers follow every GET.
// 3. That form POSTs to /api/send-link/subscribe, which subscribes through
//    addSubscriber() and sends the visitor to /<locale>/updates-confirm.html
//    #subscribed, #expired or #failed. That static page shows the state with
//    :target CSS, so the whole flow works with JavaScript off.
// Step 2 is rendered here rather than as a static page with a script because
// it has to work without JavaScript: a static page cannot move the token from
// its URL into a POST body by itself, Caddy hands only /api/* to this process,
// and the site sends no Referer header (Referrer-Policy: no-referrer).
const sendLinkToken = require('./send-link-token');
const { createSendLink, RESPONSES: SEND_LINK_RESPONSES } = require('./send-link');
const sendLinkKey = sendLinkToken.deriveKey(GM_KEY);
const sendLink = createSendLink({
  send: sendViaGraphicMeat,
  configured: gmConfigured,
  key: sendLinkKey,
  bumpMetric: (event) => bumpMetric(event),
  validEmail: (address) => isValidEmail(address) && !tooLong(address, LIMITS.email),
});

// Keyed on the visitor, not on the proxy in front. Caddy passes on Cloudflare's
// address (it does not trust Cloudflare as a proxy), so req.ip is a Cloudflare
// edge shared by many visitors, and 5 an hour per edge would lock real people
// out. Caddy only accepts Cloudflare origin-pull TLS clients, and Cloudflare
// overwrites CF-Connecting-IP on every request, so that header is the visitor.
const visitorIP = (req) => {
  const cf = req.headers['cf-connecting-ip'];
  return typeof cf === 'string' && cf.trim() ? cf.trim() : getClientIP(req);
};

const sendLinkLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: visitorIP,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => (isFormPost(req)
    ? redirectSendLink(res, req.body, 'limited')
    : res.status(429).json(SEND_LINK_RESPONSES.limited[1])),
});
const confirmLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited' },
});

// Newsletter sign-up: double opt-in. This mails a confirm link and stores
// nothing; the button in that mail lands on /api/send-link/confirm like the
// email-me-the-link mail's does, and only its POST subscribes (subscribe-confirm.js).
const { createSubscribeConfirm, RESPONSES: SUBSCRIBE_RESPONSES } = require('./subscribe-confirm');
const subscribeConfirm = createSubscribeConfirm({
  send: sendViaGraphicMeat,
  configured: gmConfigured,
  key: sendLinkKey,
  bumpMetric: (event) => bumpMetric(event),
  validEmail: (address) => isValidEmail(address) && !tooLong(address, LIMITS.email),
  isSubscribed: async (address) => {
    const [rows] = await getPool().execute('SELECT id FROM subscribers WHERE email = ?', [address.toLowerCase()]);
    return rows.length > 0;
  },
});
const subscribeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: visitorIP,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => (isFormPost(req)
    ? redirectForm(res, 'subscribe', false)
    : res.status(429).json(SUBSCRIBE_RESPONSES.limited[1])),
});

app.post('/api/subscribe', subscribeLimiter, async (req, res) => {
  let outcome;
  try {
    const { email, lang, website } = req.body || {};
    outcome = await subscribeConfirm.request({ email, lang, website });
  } catch (err) {
    console.error('[subscribe]', err.code || 'error');
    outcome = 'failed';
  }
  if (isFormPost(req)) return redirectForm(res, 'subscribe', outcome === 'sent');
  const [status, body] = SUBSCRIBE_RESPONSES[outcome];
  res.status(status).json(body);
});

app.post('/api/send-link', sendLinkLimiter, async (req, res) => {
  let outcome;
  try {
    const { email, lang, website } = req.body || {};
    outcome = await sendLink.request({ email, lang, website });
  } catch (err) {
    console.error('[send-link]', err.message);
    outcome = 'failed';
  }
  if (isFormPost(req)) return redirectSendLink(res, req.body, outcome);
  const [status, body] = SEND_LINK_RESPONSES[outcome];
  res.status(status).json(body);
});

app.get('/api/send-link/confirm', confirmLimiter, (req, res) => {
  const lang = resolveLocale(req.query.lang);
  const t = typeof req.query.t === 'string' ? req.query.t : '';
  if (!sendLinkToken.open(sendLinkKey, t).email) return redirectConfirm(res, lang, sendLinkKey ? 'expired' : 'failed');
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  res.type('html').send(renderConfirmPage(lang, t));
});

app.post('/api/send-link/subscribe', confirmLimiter, async (req, res) => {
  const { t, lang } = req.body || {};
  const { email } = sendLinkToken.open(sendLinkKey, typeof t === 'string' ? t : '');
  if (!email) {
    if (isFormPost(req)) return redirectConfirm(res, lang, 'expired');
    return res.status(400).json({ error: 'invalid_token' });
  }
  try {
    const { created } = await addSubscriber(email, req);
    if (created) bumpMetric('send_link_subscribed');
    if (isFormPost(req)) return redirectConfirm(res, lang, 'subscribed');
    res.json({ success: true });
  } catch (err) {
    // The code only: a duplicate-key message would carry the address.
    console.error('[send-link/subscribe] failed:', err.code || 'error');
    if (isFormPost(req)) return redirectConfirm(res, lang, 'failed');
    res.status(503).json({ error: 'unavailable' });
  }
});

// ===========================================
// Privacy-safe aggregate metrics
// Daily counters only — no IP, no UA, no cookies, no per-request rows.
// ===========================================

// Events accepted from the public POST endpoint
const PUBLIC_METRICS = new Set(['pricing_view', 'download_click']);
// All known events (public + server-side counters); guards the DB write against typos
// send_link_* are counted here only, never accepted from the browser, so a page cannot inflate them.
const ALL_METRICS = new Set([...PUBLIC_METRICS, 'checkout_created', 'sub_activated', 'subscribe_confirm_sent', 'send_link_sent', 'send_link_subscribed']);

// Increment today's counter for an event. Never throws — metrics must never break a caller.
async function bumpMetric(event) {
  try {
    if (!ALL_METRICS.has(event) || dbError) return;
    const db = getPool();
    await db.execute(
      `INSERT INTO metrics_daily (day, event, count) VALUES (CURDATE(), ?, 1)
       ON DUPLICATE KEY UPDATE count = count + 1`,
      [event]
    );
  } catch (err) {
    console.error('[metrics] bump failed:', err.message);
  }
}

// Light rate limit so the beacon can't be spammed into skewing counters
const metricsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {}, // silent
});

// POST /api/metrics/e — body is a plain-text event name. Always 204 (silent).
app.post('/api/metrics/e', metricsLimiter, express.text({ type: '*/*', limit: '128b' }), (req, res) => {
  const event = (typeof req.body === 'string' ? req.body : '').trim();
  if (PUBLIC_METRICS.has(event)) bumpMetric(event); // fire-and-forget
  res.status(204).end();
});

// GET /api/metrics/summary — daily counters for the last 60 days. Token-guarded.
// If METRICS_TOKEN is unset the endpoint does not exist (404).
app.get('/api/metrics/summary', metricsLimiter, async (req, res) => {
  if (!process.env.METRICS_TOKEN) return res.status(404).end();
  const token = req.headers['x-metrics-token'] || req.query.token;
  if (token !== process.env.METRICS_TOKEN) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const db = getPool();
    const [rows] = await db.execute(
      `SELECT DATE_FORMAT(day, '%Y-%m-%d') AS date, event, count
       FROM metrics_daily
       WHERE day >= CURDATE() - INTERVAL 60 DAY
       ORDER BY day DESC, event ASC`
    );
    res.json(rows);
  } catch (error) {
    console.error('Error getting metrics summary:', error);
    res.status(500).json({ error: 'Failed to get metrics summary' });
  }
});

// ===========================================
// Billing Routes (Stripe)
// ===========================================

// Route-specific rate limiters so status polling cannot block checkout/portal
const statusLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited', message: 'Too many status checks. Please try again shortly.' },
});
const mutationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited', message: 'Too many billing requests. Please try again later.' },
});
const checkoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited', message: 'Too many checkout requests. Please try again later.' },
});

// -------------------------------------------
// Phone sign-in by email code (signin-code.js)
// -------------------------------------------
// start mails a 6-digit code to a billing customer and always answers {ok:true};
// verify trades the code for the Stripe customer id, which the phone then hands
// to subscription-status with register=1. Per-address limits live in signin-code.js.
const { createSigninCode, RESPONSES: SIGNIN_RESPONSES, EMAIL_WINDOW_MS: SIGNIN_EMAIL_WINDOW_MS } = require('./signin-code');
const signinCode = createSigninCode({
  getDb: getPool,
  send: sendViaGraphicMeat,
  configured: gmConfigured,
  mintToken: (email, request, ttlMs) => mintSigninToken({ db: getPool(), email, request, ttlMs }),
  redeemToken: (token) => redeemRequestToken({ db: getPool(), token }),
});
// The page the mail's link opens: it hands the token behind its # to the app.
const { signinOpenPage, SIGNIN_OPEN_PATH } = require('./signin-open');
app.get(SIGNIN_OPEN_PATH, (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
  res.type('html').send(signinOpenPage(req.query.lang));
});
// Codes expired more than a day ago go every hour, even when nobody asks for a new one.
setInterval(() => { signinCode.purge(); }, 60 * 60 * 1000).unref();
const signinStartLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: visitorIP,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited' },
});
const signinVerifyLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  keyGenerator: visitorIP,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited' },
});

// A device waiting for its mail to be opened asks every few seconds for ten minutes.
const signinWaitLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 600,
  keyGenerator: visitorIP,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited' },
});

app.post('/api/billing/signin/start', signinStartLimiter, async (req, res) => {
  const { email, lang, requestId, wait, platform } = req.body || {};
  let outcome = 'ok';
  try {
    outcome = await signinCode.start({ email, lang, requestId, wait, platform });
  } catch (err) {
    console.error('[billing/signin/start]', err.message);
  }
  // The per-address window is an hour: say so, or the app retries a minute later, in a loop.
  if (outcome === 'limited') res.set('Retry-After', String(Math.ceil(SIGNIN_EMAIL_WINDOW_MS / 1000)));
  const [status, body] = SIGNIN_RESPONSES[outcome];
  res.status(status).json(body);
});

app.post('/api/billing/signin/verify', signinVerifyLimiter, async (req, res) => {
  const { email, code, requestIds, requestId } = req.body || {};
  try {
    const out = await signinCode.verify({ email, code, requestIds, requestId });
    if (out.customerId) return res.json({ customerId: out.customerId });
    const [status, body] = SIGNIN_RESPONSES[out.error];
    return res.status(status).json(body);
  } catch (err) {
    console.error('[billing/signin/verify]', err.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

// The link's page, for the device that asked when the mail is opened on another one.
app.post('/api/billing/signin/approve', signinVerifyLimiter, async (req, res) => {
  try {
    const [status, body] = SIGNIN_RESPONSES[await signinCode.approve(req.body || {})];
    return res.status(status).json(body);
  } catch (err) {
    console.error('[billing/signin/approve]', err.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/billing/signin/wait', signinWaitLimiter, async (req, res) => {
  try {
    return res.json(await signinCode.wait(req.body || {}));
  } catch (err) {
    console.error('[billing/signin/wait]', err.message);
    return res.status(500).json({ error: 'server_error' });
  }
});

// -------------------------------------------
// Phone store purchases (store-billing.js)
// -------------------------------------------
// verify answers 200 {entitled, source, expiresMs} for a valid receipt (entitled or not),
// 4xx {error} for a refused one (the phone drops Premium), 429 when limited and 5xx when
// we or the store failed (the phone keeps its cache). The webhooks are signature-gated
// and not rate limited; 5xx makes the store retry.
const { createStoreBilling, loadAppleRoot } = require('./store-billing');
let appleRoots = null;
try {
  appleRoots = [loadAppleRoot()];
} catch (err) {
  console.error('[store] Apple root certificate not loaded:', err.message);
}
const storeBilling = createStoreBilling({
  getDb: getPool,
  fetch: (url, opts) => fetch(url, opts),
  appleRoots,
});
// Verify: keyed on the visitor (CF-Connecting-IP, as the sign-in routes), 120 per 15 min,
// generous for a carrier NAT; and on the install id, 30 per 15 min. A phone posts a handful
// per purchase (the native hand-over, a refresh, a Restore tap), so a fresh purchase is never
// refused; a 429 keeps the phone's cache.
const storeVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  keyGenerator: visitorIP,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited' },
});
const storeInstallKey = (req) => {
  const id = req.body && req.body.installId;
  return typeof id === 'string' && id && id.length <= 64 ? `install:${id.toLowerCase()}` : `ip:${visitorIP(req)}`;
};
const storeInstallLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: storeInstallKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited' },
});
const storeRoute = (tag, run) => async (req, res) => {
  try {
    const [status, body] = await run(req);
    res.status(status).json(body);
  } catch (err) {
    console.error(`[billing/store/${tag}]`, err && err.message);
    res.status(500).json({ error: 'server_error' });
  }
};

app.post('/api/billing/store/account', storeVerifyLimiter, storeInstallLimiter,
  storeRoute('account', (req) => storeBilling.storeAccount(req.body)));
app.post('/api/billing/store/apple/verify', storeVerifyLimiter, storeInstallLimiter,
  storeRoute('apple/verify', (req) => storeBilling.appleVerify(req.body)));
app.post('/api/billing/store/google/verify', storeVerifyLimiter, storeInstallLimiter,
  storeRoute('google/verify', (req) => storeBilling.googleVerify(req.body)));
app.post('/api/billing/store/apple/notifications',
  storeRoute('apple/notifications', (req) => storeBilling.appleNotification(req.body)));
app.post('/api/billing/store/google/rtdn',
  storeRoute('google/rtdn', (req) => storeBilling.googleRtdn({ authorization: req.headers.authorization, body: req.body })));

// -------------------------------------------
// Latest released version
// -------------------------------------------
// The site ships every version's changelog entry and "What's New" copy at commit
// time — before the GitHub release leaves draft. This endpoint decides which of
// them a visitor actually sees: the last PUBLISHED release. Draft releases are
// invisible to an unauthenticated call, which is exactly the point. Publishing
// the release moves the site, with no deploy and no workflow in between.
const GITHUB_LATEST_RELEASE = 'https://api.github.com/repos/GraphicMeat/mail-vault-app/releases/latest';
const VERSION_CACHE_TTL = 10 * 60_000;   // 6 upstream calls/hour; GitHub allows 60 unauthenticated
let _versionCache = null;                // { version, tag, publishedAt, ts } — kept past its TTL to serve stale

async function fetchLatestVersion() {
  if (_versionCache && Date.now() - _versionCache.ts < VERSION_CACHE_TTL) return _versionCache;
  const r = await fetch(GITHUB_LATEST_RELEASE, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'mailvaultapp.com' },
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`github ${r.status}`);
  const body = await r.json();
  const tag = String(body.tag_name || '');
  const version = tag.replace(/^v/, '');
  // A tag that isn't a plain semver means the upstream shape changed: keep the
  // last known-good answer rather than feeding the page something it can't match.
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`unexpected tag ${tag}`);
  _versionCache = { version, tag, publishedAt: body.published_at, ts: Date.now() };
  return _versionCache;
}

app.get('/api/latest-version', statusLimiter, async (req, res) => {
  try {
    const { version, tag, publishedAt } = await fetchLatestVersion();
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ version, tag, publishedAt });
  } catch (err) {
    // Stale-if-error: a GitHub blip must never blank the homepage's copy. With no
    // cached answer at all we 503, and the page keeps the version it shipped with.
    if (_versionCache) {
      res.set('Cache-Control', 'public, max-age=60');
      return res.json({ version: _versionCache.version, tag: _versionCache.tag, publishedAt: _versionCache.publishedAt, stale: true });
    }
    console.error('latest-version:', err.message);
    res.status(503).json({ error: 'unavailable' });
  }
});

// -------------------------------------------
// Installer downloads (homepage proof line)
// -------------------------------------------
const { createDownloadCounter } = require('./downloads');
const downloadCount = createDownloadCounter();

app.get('/api/downloads', statusLimiter, async (req, res) => {
  try {
    const { installers, platforms, stale, breakdown, ts } = await downloadCount();
    res.set('Cache-Control', stale ? 'public, max-age=60' : 'public, max-age=600');
    res.json({ installers, platforms, ...(req.query.releases === '1' ? { releases: breakdown, updatedAt: ts } : {}), ...(stale ? { stale: true } : {}) });
  } catch (err) {
    // No count yet: the page keeps the line hidden.
    console.error('downloads:', err.message);
    res.status(503).json({ error: 'unavailable' });
  }
});

// In-memory billing status cache (key: customerId or email, TTL: 15s)
const _billingCache = new Map();
const BILLING_CACHE_TTL = 15_000;
function getCachedBilling(key) {
  const entry = _billingCache.get(key);
  if (entry && Date.now() - entry.ts < BILLING_CACHE_TTL) return entry.data;
  _billingCache.delete(key);
  return null;
}
function setCachedBilling(key, data) {
  _billingCache.set(key, { data, ts: Date.now() });
  // Evict old entries periodically
  if (_billingCache.size > 500) {
    const now = Date.now();
    for (const [k, v] of _billingCache) { if (now - v.ts > BILLING_CACHE_TTL) _billingCache.delete(k); }
  }
}

function requireBilling(req, res, next) {
  if (!stripe) return res.status(503).json({ error: 'billing_unavailable', message: 'Billing service is not configured.' });
  if (dbError) return res.status(503).json({ error: 'database_unavailable', message: 'Database is not available. Please try again later.' });
  next();
}

// ── Hybrid pricing: EUR base, manual USD/GBP, Adaptive for others ───────────
// Two EUR-based Stripe prices with currency_options for USD and GBP.
// Stripe Adaptive Pricing handles other eligible currencies from the EUR base.
// Amounts, currency resolution and the /pricing body live in ./pricing.js.
const { resolvePricing, pricingBody } = require('./pricing');
const PRICE_MONTHLY = process.env.STRIPE_PRICE_MONTHLY_EUR || process.env.STRIPE_PRICE_MONTHLY;
const PRICE_YEARLY = process.env.STRIPE_PRICE_YEARLY_EUR || process.env.STRIPE_PRICE_YEARLY;

// ── Early Bird spots: the first 100 subscribers (./early-bird.js) ──────────
// The count comes from Stripe (cached an hour, cleared by subscription webhooks), else from billing_subscriptions.
// Once every spot is taken, checkout sells the standard prices when
// STRIPE_PRICE_*_STANDARD(_EUR) are set and refuses early bird otherwise.
const {
  createEarlyBirdCounter, publicBody: earlyBirdBody, isEarlyBirdFull, checkoutPrice, pricingFor,
  earlyBirdPrices, standardPrices, parseIdList,
} = require('./early-bird');
const EARLY_BIRD_PRICES = earlyBirdPrices(process.env);
const STANDARD_PRICES = standardPrices(process.env);
const earlyBirdCounter = createEarlyBirdCounter({
  stripe,
  getDb: () => (dbError ? null : getPool()),
  priceIds: [EARLY_BIRD_PRICES.monthly, EARLY_BIRD_PRICES.yearly],
  excludeCustomers: parseIdList(process.env.EARLY_BIRD_EXCLUDE_CUSTOMERS),
});
// Its own counter with the status limits: the homepage already spends statusLimiter
// on latest-version, downloads and pricing.
const earlyBirdLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited', message: 'Too many status checks. Please try again shortly.' },
});

// GET /api/billing/early-bird → { cap, taken, remaining }. Counts only, never customer data.
app.get('/api/billing/early-bird', earlyBirdLimiter, async (req, res) => {
  try {
    const status = await earlyBirdCounter.status();
    res.set('Cache-Control', 'public, max-age=60');
    res.json(earlyBirdBody(status));
  } catch (err) {
    // No count: the pages keep their static "100 spots" line.
    console.error('early-bird:', err.message);
    res.status(503).json({ error: 'unavailable' });
  }
});

// Price IDs are only exercised at checkout, and /pricing serves MANUAL_AMOUNTS (./pricing.js) without
// asking Stripe — so a price belonging to another account ("No such price") advertises a
// plan nobody can buy, silently. Retrieve both once at boot and refuse to sell if they're
// unusable. null = not checked yet.
let pricesOk = null;
async function validatePrices() {
  if (!stripe || !PRICE_MONTHLY || !PRICE_YEARLY) { pricesOk = false; return; }
  try {
    await Promise.all([stripe.prices.retrieve(PRICE_MONTHLY), stripe.prices.retrieve(PRICE_YEARLY)]);
    pricesOk = true;
  } catch (error) {
    pricesOk = false;
    console.error('[billing] configured price IDs unusable — checkout will fail:', error.message);
  }
  // The standard prices are only sold once every early-bird spot is taken. A bad id is
  // logged, never folded into pricesOk: the deploy health check reads that flag.
  const standardIds = [STANDARD_PRICES.monthly, STANDARD_PRICES.yearly].filter(Boolean);
  if (stripe && standardIds.length) {
    try { await Promise.all(standardIds.map((id) => stripe.prices.retrieve(id))); } catch (error) {
      console.error('[billing] standard price IDs unusable: checkout will fail once the early-bird spots are taken:', error.message);
    }
  }
}

// Trial applies to the YEARLY plan only — monthly bills from day one.
// TRIAL_DAYS is the knob; YEARLY_TRIAL_DAYS honored for backward compat.
const TRIAL_DAYS = parseInt(process.env.TRIAL_DAYS) || parseInt(process.env.YEARLY_TRIAL_DAYS) || 14;

// Check if a customer has ever had a subscription (used trial or paid)
async function hasCustomerEverSubscribed(db, billingCustomerId) {
  if (!billingCustomerId) return false;
  const [rows] = await db.execute(
    'SELECT id FROM billing_subscriptions WHERE billing_customer_id = ? LIMIT 1',
    [billingCustomerId]
  );
  return rows.length > 0;
}

// GET /api/billing/pricing — returns plans for the customer's resolved currency
// Optional: ?email=...&customerId=... to check trial eligibility
app.get('/api/billing/pricing', statusLimiter, async (req, res) => {
  if (!PRICE_MONTHLY || !PRICE_YEARLY || pricesOk === false) return res.status(503).json({ error: 'pricing_unavailable' });

  const { currency: reqCurrency, country, email, customerId } = req.query;
  const cfCountry = req.headers['cf-ipcountry'];
  // Once checkout sells the standard prices, quote them. Only a count already cached
  // decides this: /pricing never waits on Stripe.
  const earlyBirdNow = earlyBirdCounter.peek();
  // Nothing cached (cold start, or a subscription webhook just cleared it): count in
  // the background so the next request knows, without delaying this one.
  if (!earlyBirdNow) earlyBirdCounter.status().catch(() => {});
  const resolved = pricingFor(resolvePricing(
    reqCurrency,
    country || cfCountry,
    req.headers['accept-language']
  ), { full: !!earlyBirdNow && earlyBirdNow.taken >= earlyBirdNow.cap, standard: STANDARD_PRICES });

  // Determine trial eligibility: one free yearly trial per customer, never used before
  let trialEligible = true; // default for unknown/new users
  try {
    if ((email || customerId) && getPool) {
      const db = getPool();
      let custId = null;
      if (customerId) {
        const [rows] = await db.execute('SELECT id FROM billing_customers WHERE stripe_customer_id = ?', [customerId]);
        custId = rows[0]?.id;
      }
      if (!custId && email) {
        const [rows] = await db.execute('SELECT id FROM billing_customers WHERE email = ?', [email.toLowerCase()]);
        custId = rows[0]?.id;
      }
      if (custId) {
        trialEligible = !(await hasCustomerEverSubscribed(db, custId));
      }
    }
  } catch { /* non-fatal — default to eligible */ }

  res.json(pricingBody(resolved, { trialDays: TRIAL_DAYS, trialEligible }));
});

// POST /api/billing/checkout-session
app.post('/api/billing/checkout-session', checkoutLimiter, requireBilling, async (req, res) => {
  try {
    const { email, priceType, planId } = req.body;
    // No email is the web-first path: Stripe asks for it, the webhook makes the customer.
    const webCheckout = !email;
    if (!webCheckout && !isValidEmail(email)) return res.status(400).json({ error: 'Valid email required.' });

    // Always use the EUR-based prices — Stripe handles currency via currency_options + adaptive
    const interval = planId === 'yearly' || priceType === 'yearly' ? 'yearly' : 'monthly';
    // Early bird while spots remain; once all are taken, the standard price or a refusal.
    const choice = checkoutPrice({
      interval,
      full: await isEarlyBirdFull(earlyBirdCounter),
      earlyBird: { monthly: PRICE_MONTHLY, yearly: PRICE_YEARLY },
      standard: STANDARD_PRICES,
    });
    if (choice.error) {
      if (isFormPost(req)) return res.redirect(303, '/pricing.html?checkout=failed');
      return res.status(409).json({ error: choice.error, message: choice.message });
    }
    const priceId = choice.priceId;
    if (!priceId) {
      if (isFormPost(req)) return res.redirect(303, '/pricing.html?checkout=failed');
      return res.status(503).json({ error: 'billing_unavailable', message: 'Price not configured.' });
    }

    if (webCheckout) {
      // The yearly trial is offered to every web buyer; one-trial-per-customer is
      // enforced when the webhook learns the email (applyCheckoutCompleted).
      const session = await stripe.checkout.sessions.create(webSessionParams({
        priceId, interval, trialDays: TRIAL_DAYS,
        successUrl: process.env.BILLING_SUCCESS_URL || 'https://mailvaultapp.com/billing-success.html',
        cancelUrl: process.env.BILLING_CANCEL_URL || 'https://mailvaultapp.com/billing-cancel.html',
        attribution: req.body,
        checkoutFields: () => tracker.checkout(req, 'stripe', { mode: 'subscription' }),
      }));
      bumpMetric('checkout_created');
      if (isFormPost(req)) return res.redirect(303, session.url);
      return res.json({ url: session.url, trialApplied: interval === 'yearly' });
    }

    const db = getPool();

    // Find or create Stripe customer
    let customerId;
    const [existing] = await db.execute('SELECT stripe_customer_id FROM billing_customers WHERE email = ?', [email.toLowerCase()]);
    if (existing.length > 0) {
      customerId = existing[0].stripe_customer_id;
    } else {
      const customer = await stripe.customers.create({ email: email.toLowerCase() });
      customerId = customer.id;
      await db.execute('INSERT INTO billing_customers (email, stripe_customer_id) VALUES (?, ?)', [email.toLowerCase(), customerId]);
    }

    // Determine trial eligibility (yearly plan only — monthly bills immediately)
    let applyTrial = false;
    try {
      const [custRows] = await db.execute('SELECT id FROM billing_customers WHERE stripe_customer_id = ?', [customerId]);
      const custId = custRows[0]?.id;
      if (custId) {
        applyTrial = !(await hasCustomerEverSubscribed(db, custId));
      } else {
        applyTrial = true; // brand new customer
      }
    } catch { applyTrial = false; }

    // `cs` hands the welcome page this session's id so it can file the ad source the
    // browser remembered. Not `session_id`: that name switches the page to the web-first
    // activation flow, which this checkout (email entered in the app) must not get.
    const appSuccessUrl = process.env.BILLING_SUCCESS_URL || 'https://mailvaultapp.com/billing-success.html';
    const sessionParams = {
      customer: customerId,
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${appSuccessUrl}${appSuccessUrl.includes('?') ? '&' : '?'}cs={CHECKOUT_SESSION_ID}`,
      cancel_url: process.env.BILLING_CANCEL_URL || 'https://mailvaultapp.com/billing-cancel.html',
      // Monthly only. A repeating coupon discounts whole invoices, and the yearly invoice
      // covers 12 months — so "100% off for 3 months" redeemed on the yearly plan is a
      // free year, not a free quarter. Both prices share one Stripe product, so the coupon
      // itself can't be fenced (applies_to is per-product); withholding the promo field
      // from yearly sessions is the enforcement.
      allow_promotion_codes: interval === 'monthly',
    };
    const trialApplied = applyTrial && interval === 'yearly';
    if (trialApplied) {
      sessionParams.subscription_data = { trial_period_days: TRIAL_DAYS };
    }

    let session;
    try {
      session = await stripe.checkout.sessions.create(sessionParams);
    } catch (error) {
      // Rows minted while STRIPE_SECRET_KEY pointed at another Stripe account
      // hold customer ids that don't exist here ("No such customer") and
      // permanently block checkout for that email. Nothing can be attached to
      // a customer Stripe says is missing, so recreating it loses nothing:
      // mint a fresh customer, repoint the row, retry once.
      if (error.code !== 'resource_missing' || error.param !== 'customer') throw error;
      const customer = await stripe.customers.create({ email: email.toLowerCase() });
      await db.execute('UPDATE billing_customers SET stripe_customer_id = ? WHERE email = ?', [customer.id, email.toLowerCase()]);
      console.warn(`[billing/checkout-session] replaced missing customer ${customerId} with ${customer.id}`);
      customerId = customer.id;
      sessionParams.customer = customer.id;
      session = await stripe.checkout.sessions.create(sessionParams);
    }

    bumpMetric('checkout_created');
    // Never the customer id: the address alone named it, and the id is what proves who a
    // billing user is. The app gets it from the emailed sign-in code or the activation token.
    res.json({ url: session.url, trialApplied });
  } catch (error) {
    console.error('[billing/checkout-session]', error.message);
    if (isFormPost(req)) return res.redirect(303, '/pricing.html?checkout=failed');
    // Echo Stripe's error code (never the message — it can carry ids): enough to tell a
    // config rot from a card/customer problem without shelling into journalctl.
    res.status(500).json({ error: 'checkout_failed', code: error.code || null, message: 'Could not create checkout session. Please try again.' });
  }
});

// POST /api/billing/activation-token — the welcome page trades the Stripe session id
// from success_url for a one-time token, which it puts in a mailvault://activate link.
app.post('/api/billing/activation-token', mutationLimiter, requireBilling, async (req, res) => {
  try {
    const { token, expiresAt } = await mintActivationToken({ db: getPool(), stripe, sessionId: req.body.sessionId });
    res.json({ token, expiresAt, deepLink: `mailvault://activate?token=${token}` });
  } catch (error) {
    if (error instanceof ActivationError) return res.status(error.status).json({ error: error.code, message: error.message });
    console.error('[billing/activation-token]', error.message);
    res.status(500).json({ error: 'activation_failed', message: 'Could not prepare activation. Please try again.' });
  }
});

// POST /api/billing/attribution — the welcome page reports which ad this browser first
// arrived from, so a trial can be traced to a campaign. Adds a source to a subscription
// that has none; never changes one. Always 204 on a refusal the page cannot act on.
app.post('/api/billing/attribution', mutationLimiter, requireBilling, async (req, res) => {
  try {
    const { sessionId, ...attribution } = req.body || {};
    await attributeCheckout({ db: getPool(), stripe, sessionId, attribution });
    res.status(204).end();
  } catch (error) {
    if (error instanceof ActivationError) return res.status(error.status).json({ error: error.code });
    console.error('[billing/attribution]', error.message);
    res.status(500).json({ error: 'attribution_failed' });
  }
});

// POST /api/billing/activate — the app spends the token. It gets who paid back and then
// signs in through the ordinary status call, which registers the device (5-device limit).
app.post('/api/billing/activate', mutationLimiter, requireBilling, async (req, res) => {
  try {
    const who = await redeemActivationToken({ db: getPool(), token: req.body.token });
    if (!who) return res.status(410).json({ error: 'invalid_token', message: 'This activation link was already used or has expired.' });
    res.json(who);
  } catch (error) {
    console.error('[billing/activate]', error.message);
    res.status(500).json({ error: 'activation_failed', message: 'Could not activate. Please try again.' });
  }
});

// POST /api/billing/portal-session
app.post('/api/billing/portal-session', checkoutLimiter, requireBilling, async (req, res) => {
  try {
    const { customerId } = req.body;
    if (!customerId) return res.status(400).json(CUSTOMER_ID_REQUIRED);
    const customer = await findCustomer(getPool(), customerId);
    if (!customer) return res.status(404).json({ error: 'No billing customer found.' });
    const stripeCustomerId = customer.stripe_customer_id;

    const session = await stripe.billingPortal.sessions.create({
      customer: stripeCustomerId,
      return_url: process.env.BILLING_SUCCESS_URL || 'https://mailvaultapp.com/',
    });

    res.json({ url: session.url });
  } catch (error) {
    console.error('[billing/portal-session]', error.message);
    // A stored customer id Stripe doesn't recognize has no portal to show —
    // that's "no billing account", not a server fault.
    if (error.code === 'resource_missing' && error.param === 'customer') {
      return res.status(404).json({ error: 'No billing customer found.' });
    }
    res.status(500).json({ error: 'portal_failed', message: 'Could not open billing portal. Please try again.' });
  }
});

// Helper: get active clients for a billing customer (non-revoked, seen within 30 days)
async function getActiveClients(db, billingCustomerId) {
  const [rows] = await db.execute(
    `SELECT id, client_id, client_name, platform, app_version, os_version, first_seen_at, last_seen_at
     FROM billing_clients
     WHERE billing_customer_id = ? AND revoked_at IS NULL AND last_seen_at >= NOW() - INTERVAL 30 DAY
     ORDER BY last_seen_at DESC`,
    [billingCustomerId]
  );
  return rows;
}

const CLIENT_LIMIT = 5;

// GET /api/billing/subscription-status
// Supports ?register=1&clientName=...&platform=...&appVersion=...&osVersion=... to combine
// status check + client registration in one round trip.
app.get('/api/billing/subscription-status', statusLimiter, async (req, res) => {
  try {
    const { clientId, register, clientName, platform, appVersion, osVersion } = req.query;
    let { customerId } = req.query;
    const db = getPool();
    let customerRow;
    let legacy = false;
    let seatOnly = false;

    if (!customerId) {
      // 2.25.0 and older sign in by address; see LAST_EMAIL_SIGNIN_VERSION. Newer apps that
      // were signed in that way stay signed in through the seat they hold (seatRefreshOpen).
      const now = Date.now();
      if (legacyEmailSignInExpired({ appVersion, now })) return res.status(426).json(APP_UPDATE_REQUIRED);
      if (legacyEmailSignInOpen({ appVersion, register, now })) {
        legacy = true;
        customerRow = await findCustomerByLegacyEmail(db, req.query.email);
      } else if (seatRefreshOpen({ appVersion, register, now })) {
        legacy = true;
        seatOnly = true;
        customerRow = await findSeatHolder(db, req.query.email, clientId);
      } else {
        return res.status(400).json(CUSTOMER_ID_REQUIRED);
      }
      customerId = customerRow?.stripe_customer_id || '';
    }
    // An address sign-in is answered without the Stripe id and never cached under it.
    const reply = (body) => {
      if (legacy) return res.json(legacyView(body));
      setCachedBilling(cacheKey, body);
      return res.json(body);
    };

    // Check in-memory cache (same customer+client pair within TTL → return cached)
    const cacheKey = `${customerId}::${clientId || ''}`;
    // Never for an address or seat answer: the cache holds full answers (Stripe id, devices).
    if (!register && !legacy) {
      const cached = getCachedBilling(cacheKey);
      if (cached) return res.json(cached);
    }

    if (!customerRow) customerRow = await findCustomer(db, customerId);

    const noSubBase = {
      customerId: customerRow?.stripe_customer_id || null,
      customerEmail: customerRow?.email || null,
      hasSubscription: false, status: null, priceId: null, interval: null,
      currentPeriodEnd: null, cancelAtPeriodEnd: false, premiumAccess: false,
      clientLimit: CLIENT_LIMIT, activeClientCount: 0, activeClients: [],
      currentClientId: clientId || null, clientAccessGranted: false,
    };

    if (!customerRow) return reply(noSubBase);

    const [subs] = await db.execute(
      `SELECT * FROM billing_subscriptions WHERE billing_customer_id = ? ORDER BY current_period_end DESC LIMIT 1`,
      [customerRow.id]
    );

    if (subs.length === 0) return reply(noSubBase);

    const sub = subs[0];
    const premiumAccess = computePremiumAccess(sub.status, sub.cancel_at_period_end, sub.current_period_end);
    let replacedClient = null;

    if (clientId) {
      // Update last_seen_at for existing active client
      await db.execute(
        `UPDATE billing_clients SET last_seen_at = NOW() WHERE billing_customer_id = ? AND client_id = ? AND revoked_at IS NULL`,
        [customerRow.id, clientId]
      );

      // Unified register: if register=1 and premium, auto-register this client
      if (register === '1' && premiumAccess) {
        const [existingClient] = await db.execute(
          `SELECT * FROM billing_clients WHERE billing_customer_id = ? AND client_id = ?`,
          [customerRow.id, clientId]
        );

        if (existingClient.length > 0) {
          // Reactivate if revoked, update metadata
          await db.execute(
            `UPDATE billing_clients SET client_name = COALESCE(?, client_name), platform = COALESCE(?, platform),
             app_version = COALESCE(?, app_version), os_version = COALESCE(?, os_version),
             last_seen_at = NOW(), revoked_at = NULL
             WHERE billing_customer_id = ? AND client_id = ?`,
            [clientName || null, platform || null, appVersion || null, osVersion || null, customerRow.id, clientId]
          );
        } else {
          // New client — check limit and insert
          const currentActive = await getActiveClients(db, customerRow.id);
          const full = currentActive.length >= CLIENT_LIMIT;
          if (seatOnly) { /* a seat refresh only keeps a seat it holds, never takes one */ } else if (full && legacy) {
            // An address sign-in never takes a seat from a signed-in device: no seat for it.
          } else {
            if (full) {
              const oldest = currentActive[currentActive.length - 1];
              await db.execute(
                `UPDATE billing_clients SET revoked_at = NOW() WHERE billing_customer_id = ? AND client_id = ?`,
                [customerRow.id, oldest.client_id]
              );
              replacedClient = { clientId: oldest.client_id, clientName: oldest.client_name, platform: oldest.platform, lastSeenAt: oldest.last_seen_at };
            }
            await db.execute(
              `INSERT INTO billing_clients (billing_customer_id, client_id, client_name, platform, app_version, os_version)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [customerRow.id, clientId, clientName || null, platform || null, appVersion || null, osVersion || null]
            );
          }
        }
      }
    }

    const activeClients = await getActiveClients(db, customerRow.id);
    const clientInList = clientId ? activeClients.some(c => c.client_id === clientId) : false;

    const result = {
      customerId: customerRow.stripe_customer_id,
      customerEmail: customerRow.email,
      hasSubscription: true,
      status: sub.status,
      priceId: sub.stripe_price_id,
      interval: sub.price_interval || null,
      currentPeriodEnd: sub.current_period_end,
      cancelAtPeriodEnd: !!sub.cancel_at_period_end,
      premiumAccess,
      clientLimit: CLIENT_LIMIT,
      activeClientCount: activeClients.length,
      activeClients: activeClients.map(c => ({
        clientId: c.client_id, clientName: c.client_name, platform: c.platform,
        appVersion: c.app_version, osVersion: c.os_version,
        firstSeenAt: c.first_seen_at, lastSeenAt: c.last_seen_at,
      })),
      currentClientId: clientId || null,
      clientAccessGranted: premiumAccess && clientInList,
      ...(replacedClient ? { replacedClient } : {}),
    };

    reply(result);
  } catch (error) {
    console.error('[billing/subscription-status]', error.message);
    res.status(500).json({ error: 'status_failed', message: 'Could not check subscription status. Please try again.' });
  }
});

// POST /api/billing/register-client
app.post('/api/billing/register-client', mutationLimiter, requireBilling, async (req, res) => {
  try {
    const { customerId, clientId, clientName, platform, appVersion, osVersion } = req.body;
    if (!clientId) return res.status(400).json({ error: 'clientId is required.' });
    if (!customerId) return res.status(400).json(CUSTOMER_ID_REQUIRED);

    const db = getPool();
    let customerRow;

    customerRow = await findCustomer(db, customerId);

    if (!customerRow) return res.status(404).json({ error: 'customer_not_found', message: 'No billing customer found.' });

    // Check for active premium subscription
    const [subs] = await db.execute(
      `SELECT * FROM billing_subscriptions WHERE billing_customer_id = ? ORDER BY current_period_end DESC LIMIT 1`,
      [customerRow.id]
    );

    if (subs.length === 0 || !computePremiumAccess(subs[0].status, subs[0].cancel_at_period_end, subs[0].current_period_end)) {
      return res.status(403).json({ error: 'no_premium', message: 'An active premium subscription is required to register a client.' });
    }

    const sub = subs[0];
    const billingCustomerId = customerRow.id;

    // Check if this client is already registered (even if revoked)
    const [existingClient] = await db.execute(
      `SELECT * FROM billing_clients WHERE billing_customer_id = ? AND client_id = ?`,
      [billingCustomerId, clientId]
    );

    let replacedClient = null;

    if (existingClient.length > 0) {
      // Client already registered — update it (reactivate if revoked)
      await db.execute(
        `UPDATE billing_clients SET client_name = ?, platform = ?, app_version = ?, os_version = ?, last_seen_at = NOW(), revoked_at = NULL
         WHERE billing_customer_id = ? AND client_id = ?`,
        [clientName || existingClient[0].client_name, platform || existingClient[0].platform,
         appVersion || existingClient[0].app_version, osVersion || existingClient[0].os_version,
         billingCustomerId, clientId]
      );
    } else {
      // New client — check active client count
      const activeClients = await getActiveClients(db, billingCustomerId);

      if (activeClients.length >= CLIENT_LIMIT) {
        // Revoke the oldest active client (by last_seen_at) to make room
        const oldest = activeClients[activeClients.length - 1]; // sorted DESC, so last is oldest
        await db.execute(
          `UPDATE billing_clients SET revoked_at = NOW() WHERE billing_customer_id = ? AND client_id = ?`,
          [billingCustomerId, oldest.client_id]
        );
        replacedClient = {
          clientId: oldest.client_id, clientName: oldest.client_name, platform: oldest.platform,
          lastSeenAt: oldest.last_seen_at,
        };
      }

      // Insert the new client
      await db.execute(
        `INSERT INTO billing_clients (billing_customer_id, client_id, client_name, platform, app_version, os_version)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [billingCustomerId, clientId, clientName || null, platform || null, appVersion || null, osVersion || null]
      );
    }

    // Return full billing status + client info
    const activeClients = await getActiveClients(db, billingCustomerId);
    const premiumAccess = computePremiumAccess(sub.status, sub.cancel_at_period_end, sub.current_period_end);

    res.json({
      customerId: customerRow.stripe_customer_id,
      customerEmail: customerRow.email,
      hasSubscription: true,
      status: sub.status,
      premiumAccess,
      clientLimit: CLIENT_LIMIT,
      activeClientCount: activeClients.length,
      activeClients: activeClients.map(c => ({
        clientId: c.client_id, clientName: c.client_name, platform: c.platform,
        appVersion: c.app_version, osVersion: c.os_version,
        firstSeenAt: c.first_seen_at, lastSeenAt: c.last_seen_at,
      })),
      currentClientId: clientId,
      clientAccessGranted: true,
      replacedClient,
    });
  } catch (error) {
    console.error('[billing/register-client]', error.message);
    res.status(500).json({ error: 'register_failed', message: 'Could not register client. Please try again.' });
  }
});

// POST /api/billing/unregister-client
app.post('/api/billing/unregister-client', mutationLimiter, requireBilling, async (req, res) => {
  try {
    const { customerId, clientId } = req.body;
    if (!clientId) return res.status(400).json({ error: 'clientId is required.' });
    if (!customerId) return res.status(400).json(CUSTOMER_ID_REQUIRED);

    const db = getPool();
    let customerRow;

    customerRow = await findCustomer(db, customerId);

    if (!customerRow) return res.status(404).json({ error: 'customer_not_found', message: 'No billing customer found.' });

    // Revoke the client
    await db.execute(
      `UPDATE billing_clients SET revoked_at = NOW() WHERE billing_customer_id = ? AND client_id = ? AND revoked_at IS NULL`,
      [customerRow.id, clientId]
    );

    // Return updated client list
    const activeClients = await getActiveClients(db, customerRow.id);

    res.json({
      customerId: customerRow.stripe_customer_id,
      customerEmail: customerRow.email,
      clientLimit: CLIENT_LIMIT,
      activeClientCount: activeClients.length,
      activeClients: activeClients.map(c => ({
        clientId: c.client_id, clientName: c.client_name, platform: c.platform,
        appVersion: c.app_version, osVersion: c.os_version,
        firstSeenAt: c.first_seen_at, lastSeenAt: c.last_seen_at,
      })),
    });
  } catch (error) {
    console.error('[billing/unregister-client]', error.message);
    res.status(500).json({ error: 'unregister_failed', message: 'Could not unregister client. Please try again.' });
  }
});

// POST /api/billing/webhook (Stripe webhook — raw body)
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(503).json({ error: 'Webhook not configured.' });
  }

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  const db = getPool();

  try {
    // Idempotency: skip already-processed events
    const [existing] = await db.execute('SELECT event_id FROM processed_stripe_events WHERE event_id = ?', [event.id]);
    if (existing.length > 0) {
      return res.json({ received: true, duplicate: true });
    }

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const applied = await applyCheckoutCompleted({ db, stripe, session, log: console });
        if (!applied) break;
        // One activation event per completed checkout (trialing or active both count as conversion)
        const sub = applied.sub;
        const activationPeriodEnd = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end;
        if (computePremiumAccess(sub.status, sub.cancel_at_period_end, activationPeriodEnd ? new Date(activationPeriodEnd * 1000) : null)) {
          bumpMetric('sub_activated');
          await homeTest.recordOutcome(db, event);
        }
        break;
      }

      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        // A web checkout has no customer row yet: this event can beat checkout.session.completed.
        // Premium_access is computed from the period end, not forced FALSE, on deletion.
        const sub = event.data.object;
        await ensureBillingCustomer(db, stripe, sub.customer, '');
        await upsertSubscription(db, sub.customer, sub);
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        // 2025-03-31.basil moved invoice.subscription under parent.subscription_details.
        const invoiceSubId = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
        if (invoiceSubId) {
          await db.execute(
            `UPDATE billing_subscriptions SET latest_invoice_status = 'failed', updated_at = NOW()
             WHERE stripe_subscription_id = ?`,
            [invoiceSubId]
          );
        }
        break;
      }

      case 'invoice.paid': {
        const invoice = event.data.object;
        // 2025-03-31.basil moved invoice.subscription under parent.subscription_details.
        const invoiceSubId = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
        if (invoiceSubId) {
          await homeTest.recordOutcome(db, event);
          await db.execute(
            `UPDATE billing_subscriptions SET latest_invoice_status = 'paid', updated_at = NOW()
             WHERE stripe_subscription_id = ?`,
            [invoiceSubId]
          );
        }
        break;
      }
    }

    // A subscription came, changed or went: the next spot count asks Stripe again.
    if (event.type === 'checkout.session.completed' || event.type.startsWith('customer.subscription.')) {
      earlyBirdCounter.invalidate();
    }

    // Record event as processed
    await db.execute(
      'INSERT IGNORE INTO processed_stripe_events (event_id, event_type) VALUES (?, ?)',
      [event.id, event.type]
    );

    res.json({ received: true });
  } catch (err) {
    console.error(`Webhook processing error [${event.id} ${event.type}]:`, err.message);
    // Return 500 so Stripe retries — billing state was not durably written
    res.status(500).json({ error: 'Webhook processing failed.' });
  }
});

// ===========================================
// Admin Routes (protected)
// ===========================================

app.get('/api/admin/subscribers', async (req, res) => {
  if (!adminAuthorized(req.headers['x-admin-key'], process.env.ADMIN_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const db = getPool();
    const [subscribers] = await db.execute('SELECT id, email, created_at FROM subscribers ORDER BY created_at DESC');
    res.json(subscribers);
  } catch (error) {
    console.error('Error getting subscribers:', error);
    res.status(500).json({ error: 'Failed to get subscribers' });
  }
});

app.get('/api/admin/contacts', async (req, res) => {
  if (!adminAuthorized(req.headers['x-admin-key'], process.env.ADMIN_KEY)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const db = getPool();
    const [contacts] = await db.execute('SELECT id, name, email, category, message, created_at FROM contacts ORDER BY created_at DESC');
    res.json(contacts);
  } catch (error) {
    console.error('Error getting contacts:', error);
    res.status(500).json({ error: 'Failed to get contacts' });
  }
});


// ===========================================
// Utilities
// ===========================================

function hashIP(ip) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(ip + (process.env.IP_SALT || 'mailvault-salt')).digest('hex').substring(0, 32);
}

function isValidEmail(email) {
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return re.test(email);
}

// ===========================================
// Start Server
// ===========================================

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Server listening on port ${PORT}`);

  validatePrices();

  // Initialize database after server is listening
  initDatabase().then(() => {
    console.log('Database connected');
  }).catch(err => {
    dbError = err.message;
    console.error('Database initialization failed:', err.message);
  });
});

module.exports = app;
