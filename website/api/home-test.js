// One fixed UTC cutoff across all deployments. New tests need fresh tags.
const end = Date.parse('2026-12-22T18:52:00Z');
const previousStart = Date.parse('2026-12-16T06:43:30Z');
const start = Date.parse('2026-12-16T15:07:00Z');
const counterKey = 'site-coast-v3-assignments';
const tags = ['site-coast-v3-a', 'site-coast-v3-b'];
const clientTags = ['site-coast-v2-a', 'site-coast-v2-b'];
const previousTags = ['home-coast-v1-a', 'home-coast-v1-b'];

function checkoutTag(value, now = Date.now()) {
  return now >= start && now < end && tags.includes(value) ? value : null;
}

// Called only after Stripe signature verification. Invoices may arrive before
// checkout completion. Keep one row per subscription regardless of event order.
async function recordOutcome(db, event) {
  const obj = event.data.object;
  const checkout = event.type === 'checkout.session.completed';
  const details = obj.parent?.subscription_details || obj.subscription_details;
  const metadata = checkout ? obj.metadata : details?.metadata;
  const tag = metadata?.home_test;
  const sub = obj.subscription || details?.subscription;
  if (!sub || ![...tags,...clientTags,...previousTags].includes(tag)) return;
  if (checkout ? metadata.source !== 'web' :
      event.type !== 'invoice.paid' || !(obj.amount_paid > 0) || obj.paid_out_of_band) return;
  await db.execute(
    `INSERT INTO home_test_outcomes (subscription_id, tag, activated, paid)
     VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE
     activated = GREATEST(activated, VALUES(activated)), paid = GREATEST(paid, VALUES(paid))`,
    [sub, tag, Number(checkout), Number(!checkout)]);
}

const funnel = `WITH sessions AS (
  SELECT tag, session_id,
    MIN(CASE WHEN name='experiment_view' OR
      (tag LIKE 'site-coast-v3-%' AND (type='pageview' OR name IN ('installer_request','web_checkout_start'))
       AND COALESCE(path,'') NOT LIKE '%/billing-%') THEN ts END) AS seen,
    MAX(CASE WHEN name='installer_request' THEN ts END) AS installer,
    MAX(CASE WHEN name='web_checkout_start' THEN ts END) AS checkout
  FROM events WHERE site_id='mailvault' AND type IN ('pageview','custom') AND tag IN (?, ?)
    AND ts >= ? AND ts < ? GROUP BY tag, session_id
) SELECT tag, COUNT(*) AS exposed, SUM(installer >= seen) AS downloads,
  SUM(checkout >= seen) AS checkouts FROM sessions WHERE seen IS NOT NULL GROUP BY tag`;

function rowsFor(events, outcomes, groups, from) {
  const traffic = events.prepare(funnel).all(...groups, from, end);
  const arms = groups.map(tag => ({ ...traffic.find(t => t.tag === tag), ...outcomes.find(t => t.tag === tag) }));
  return Object.entries({exposed:'Exposed sessions', downloads:'Installer requests',
    checkouts:'Checkout starts', activations:'Premium activations (including trials)', payments:'Paid subscriptions'})
    .map(([key,label]) => {
      const rate = a => a.exposed ? 100 * Number(a[key] || 0) / a.exposed : null;
      const [a,b] = arms.map(rate);
      const delta = key === 'exposed' || a == null || b == null ? '—' : (b-a).toFixed(2)+' pp';
      const cells = arms.map(arm => '<td>'+Number(arm[key] || 0) +
        (key === 'exposed' || !arm.exposed ? '' : ' · '+rate(arm).toFixed(2)+'%')+'</td>').join('');
      return '<tr><th>'+label+'</th>'+cells+'<td>'+delta+'</td></tr>';
    }).join('');
}

async function report(events, db) {
  const [outcomes] = await db.execute(
    'SELECT tag, SUM(activated) AS activations, SUM(paid) AS payments FROM home_test_outcomes GROUP BY tag');
  const assignments = JSON.parse(events.prepare('SELECT val FROM meta WHERE key=?').get(counterKey)?.val || '{}');
  const liveStart = assignments.started || start;
  const coverage = events.prepare(`SELECT COUNT(DISTINCT session_id) AS sessions,
      COUNT(DISTINCT CASE WHEN tag IN (?, ?) AND COALESCE(path,'') NOT LIKE '%/billing-%' THEN session_id END) AS enrolled
    FROM events WHERE site_id='mailvault' AND ts>=? AND ts<? AND (type='pageview' OR name IN ('experiment_view','installer_request','web_checkout_start'))`)
    .get(...tags, liveStart, end);
  const table = (groups, from) => `<div><table><thead><tr><th>Outcome</th><th>A · Original</th><th>B · Blue</th><th>B − A</th></tr></thead>
  <tbody>${rowsFor(events, outcomes, groups, from)}</tbody></table></div>`;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>MailVault · Sitewide test</title><style>
  body{font:16px/1.55 system-ui;max-width:950px;margin:6vh auto;padding:0 4%;color:#142d50}
  div{overflow:auto}table{width:100%;border-collapse:collapse}td,th{padding:14px;border-bottom:1px solid #dbe5ef;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
  th:first-child{text-align:left;white-space:normal}thead,tr:last-child,tr:nth-child(2){background:#edf6ff}p{max-width:72ch}
  </style><a href="/_analytics">Meatlytics</a><h1>MailVault sitewide test</h1>
  <p>All nine languages · 50/50 · ${new Date(liveStart).toUTCString()} to ${new Date(end).toUTCString()}</p>
  <p>New server assignments · A <strong>${Number(assignments.a || 0)}</strong> · B <strong>${Number(assignments.b || 0)}</strong></p>
  <p>Assignments count new cookie allocations. The table counts observed browser sessions. Repeat visits, blocked analytics and cookie restrictions can make these numbers differ.</p>
  <p><strong>${coverage.enrolled} of ${coverage.sessions} recorded sessions</strong> entered the sitewide test. This window includes repeat visits. Privacy settings, unavailable storage, previews and transactional pages can exclude visits.</p>
  ${table(tags, liveStart)}
  <details><summary>Earlier sitewide test with redirects</summary>${table(clientTags, previousStart)}</details>
  <details><summary>Earlier English homepage test · separate results</summary>${table(previousTags, end - 7 * 86400000)}</details>
  <p>Rates use exposed Meatlytics sessions. Installer requests and checkout starts count once per session. A request does not confirm installation. Differences are in percentage points.</p>
  <p>Premium counts distinct web subscriptions from tagged checkouts. Stripe confirms activation and the first positive payment separately. Paid counts can grow after trials end. In-app purchases and refunds are excluded from this calculation. Blocked analytics can reduce the denominator.</p>`;
}

module.exports = { counterKey, start, end, tags, checkoutTag, recordOutcome, report };
