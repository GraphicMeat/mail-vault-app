// Stripe also serves other products. Use MailVault's verified invoice handler,
// never the buyer's return URL or a provider-wide PaymentIntent feed.
const { randomBytes, createHash } = require('node:crypto');
const { rollout, tags } = require('./home-test');
const digest = value => createHash('sha256').update(value).digest('hex');
const retention = 90 * 86400000;

function checkoutFields(tracker, req) {
  const attribution = tracker.captureAttribution(req);
  if (!attribution) return {};
  const db = tracker.store.db;
  const token = randomBytes(24).toString('hex');
  db.exec('CREATE TABLE IF NOT EXISTS mv_web_visits (digest TEXT PRIMARY KEY, ts INTEGER NOT NULL, attribution TEXT NOT NULL)');
  db.prepare('DELETE FROM mv_web_visits WHERE ts < ?').run(Date.now() - retention);
  db.prepare('INSERT INTO mv_web_visits VALUES (?,?,?)').run(digest(token), Date.now(), JSON.stringify(attribution));
  return { metadata: { meatlytics_id: token } };
}

function recordInvoice(tracker, event) {
  const invoice = event.data.object;
  const details = invoice.parent?.subscription_details || invoice.subscription_details;
  const tag = details?.metadata?.home_test;
  if (event.type !== 'invoice.paid' || !event.livemode || ![rollout,...tags].includes(tag) ||
      !(invoice.subscription || details?.subscription) || !invoice.id ||
      !(invoice.amount_paid > 0) || invoice.paid_out_of_band) return false;
  const token = details.metadata.meatlytics_id;
  let attribution = { tag };
  if (/^[a-f0-9]{48}$/.test(token)) {
    const row = tracker.store.db.prepare('SELECT attribution FROM mv_web_visits WHERE digest=? AND ts>=?')
      .get(digest(token), Date.now() - retention);
    if (row) attribution = JSON.parse(row.attribution);
  }
  // Meatlytics deduplicates retries by order ID. Renewals have new invoice IDs.
  return tracker.recordSale({
    orderId: 'mailvault:' + invoice.id,
    amountMinor: invoice.amount_paid,
    currency: invoice.currency.toUpperCase(),
    paidAt: (invoice.status_transitions?.paid_at || event.created) * 1000,
    attribution,
  });
}

module.exports = { checkoutFields, recordInvoice };
