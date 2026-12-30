// One fixed UTC cutoff across all deployments. New tests need fresh tags.
const end = Date.parse('2026-12-22T18:52:00Z');
const previousStart = Date.parse('2026-12-16T06:43:30Z');
const start = Date.parse('2026-12-16T15:07:00Z');
const counterKey = 'site-coast-v3-assignments';
const rollout = 'blue-live-v1';
const tags = ['site-coast-v3-a', 'site-coast-v3-b'];
const clientTags = ['site-coast-v2-a', 'site-coast-v2-b'];
const previousTags = ['home-coast-v1-a', 'home-coast-v1-b'];

function checkoutTag(value, now = Date.now()) {
  if (value === rollout && now >= end) return rollout;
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
  if (!sub || ![rollout,...tags,...clientTags,...previousTags].includes(tag)) return;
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
      ((tag LIKE 'site-coast-v3-%' OR tag='${rollout}') AND (type='pageview' OR name IN ('installer_request','web_checkout_start'))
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

function deliveryReport(events, diagnostics) {
  if (!diagnostics) return '<p>Waiting for the first new assignment since diagnostics launched.</p>';
  const views = events.prepare(`SELECT tag, json_extract(props_json,'$.delivery') AS source, COUNT(*) AS hits
    FROM events WHERE site_id='mailvault' AND tag IN (?,?) AND ts>=? AND ts<?
    AND type='custom' AND name='experiment_view' AND json_valid(props_json)
    GROUP BY tag, source`).all(...tags, diagnostics.started, end);
  const hits = (tag, source) => views.find(v => v.tag === tag && v.source === source)?.hits || 0;
  const sources = {navigation:'Document navigation', html:'Other requests accepting HTML', other:'Neither signal'};
  const rows = Object.entries({...sources,total:'All new assignments'}).map(([key,label]) => {
    const cells = tags.map((tag,i) => {
      const counts = i ? diagnostics.b : diagnostics.a;
      const keys = key === 'total' ? Object.keys(sources) : [key];
      const requests = keys.reduce((n,k) => n + (counts[k] || 0), 0);
      const received = keys.reduce((n,k) => n + hits(tag,k), 0);
      return '<td>'+received+' / '+requests+(requests ? ' · '+(100*received/requests).toFixed(1)+'%' : '')+'</td>';
    });
    return '<tr><th>'+label+'</th>'+cells.join('')+'</tr>';
  }).join('');
  return `<p>Since ${new Date(diagnostics.started).toUTCString()} · Each cell shows <strong>view beacons received / new assignments</strong>.</p>
    <div><table><thead><tr><th>Request headers</th><th>A · Original</th><th>B · Blue</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    <p>HTML preparation failures · A ${diagnostics.a.fallback || 0} · B ${diagnostics.b.fallback || 0}<br>
    View beacons with an existing test cookie · A ${hits(tags[0],'returning')} · B ${hits(tags[1],'returning')}</p>
    <p>Document navigations carry both navigate and document headers. A gap concentrated in the last request group can suggest automated traffic. A gap on navigations warrants checking script blocking, privacy settings and interrupted loads. Headers cannot prove a visitor is human.</p>
    <p>Counts are aggregate. A fresh assignment happens whenever an eligible request lacks the test cookie. One session can generate multiple requests. Beacons can be delayed, repeated or blocked.</p>`;
}

async function report(events, db) {
  const [outcomes] = await db.execute(
    'SELECT tag, SUM(activated) AS activations, SUM(paid) AS payments FROM home_test_outcomes GROUP BY tag');
  const since = Math.max(end, Date.now() - 30 * 86400000);
  const current = events.prepare(funnel).all(rollout, rollout, since, Date.now() + 1).find(r => r.tag === rollout);
  const premium = outcomes.find(r => r.tag === rollout);
  const assignments = JSON.parse(events.prepare('SELECT val FROM meta WHERE key=?').get(counterKey)?.val || '{}');
  const liveStart = assignments.started || start;
  const coverage = events.prepare(`WITH activity AS (
    SELECT session_id, tag IN (?, ?) AND COALESCE(path,'') NOT LIKE '%/billing-%' AS eligible,
      type='pageview' OR name IN ('experiment_view','installer_request','web_checkout_start') AS qualifying
    FROM events WHERE site_id='mailvault' AND ts>=? AND ts<? AND session_id IS NOT NULL
  ), grouped AS (
    SELECT session_id, MAX(qualifying) AS recorded, MAX(qualifying AND eligible) AS enrolled
    FROM activity GROUP BY session_id
  ) SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE recorded) AS sessions,
      COUNT(*) FILTER (WHERE enrolled) AS enrolled FROM grouped`)
    .get(...tags, liveStart, end);
  const table = (groups, from) => `<div><table><thead><tr><th>Outcome</th><th>A · Original</th><th>B · Blue</th><th>B − A</th></tr></thead>
  <tbody>${rowsFor(events, outcomes, groups, from)}</tbody></table></div>`;
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>MailVault · Sitewide test</title><style>
  body{font:16px/1.55 system-ui;max-width:950px;margin:6vh auto;padding:0 4%;color:#142d50}
  div{overflow:auto}table{width:100%;border-collapse:collapse}td,th{padding:14px;border-bottom:1px solid #dbe5ef;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
  th:first-child{text-align:left;white-space:normal}thead,tbody tr:nth-child(2){background:#edf6ff}p{max-width:72ch}
  section{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px}
  article{background:#edf6ff;padding:14px;border-radius:12px;font-size:14px}article:last-child{background:#143f86;color:white}
  b{display:block;font-size:26px}h2{margin:2em 0 .4em}summary{cursor:pointer;padding:8px 0}
  @media(max-width:600px){td,th{padding:9px 5px;font-size:13px}h1{font-size:25px}th:first-child{position:sticky;left:0;background:#f3f8ff}}
  </style><a href="/_analytics">Meatlytics</a><h1>MailVault · Blue</h1>
  <h2>Live site · last 30 days</h2>
  <section><article><b>${current?.exposed || 0}</b>Sessions</article>
  <article><b>${current?.downloads || 0}</b>Installer requests</article>
  <article><b>${current?.checkouts || 0}</b>Checkout starts</article>
  <article><b>${current?.exposed ? (100 * (current.downloads || 0) / current.exposed).toFixed(2)+'%' : '—'}</b>Download rate</article></section>
  <p>Since rollout, Stripe has confirmed <strong>${Number(premium?.activations || 0)}</strong> web activations including trials and <strong>${Number(premium?.payments || 0)}</strong> paid subscriptions. Each subscription counts once.</p>
  <h2>Completed A/B test</h2>
  <p>All nine languages · 50/50 · ${new Date(liveStart).toUTCString()} to ${new Date(end).toUTCString()}</p>
  <h2>Download performance</h2>
  ${table(tags, liveStart)}
  <p>Compare installer requests per exposed session. A request does not confirm installation. Differences are in percentage points.</p>
  <h2>Session coverage</h2>
  <p><strong>${coverage.enrolled} of ${coverage.sessions} recorded sessions</strong> entered the sitewide test.</p>
  <section>
    <article><b>${coverage.total}</b>Any activity</article>
    <article><b>${coverage.total - coverage.sessions}</b>Other events only</article>
    <article><b>${coverage.sessions - coverage.enrolled}</b>Recorded outside test</article>
    <article><b>${coverage.enrolled}</b>In test</article>
  </section>
  <p>Recorded sessions have a pageview, experiment view, installer request or checkout start. Events such as duration and clicks alone do not qualify. Enrollment requires a qualifying event with a current test tag outside billing pages. Sessions count once here and once per version seen in the table.</p>
  <h2>Delivery diagnostics</h2>
  <p>New server assignments over the full test · A <strong>${Number(assignments.a || 0)}</strong> · B <strong>${Number(assignments.b || 0)}</strong></p>
  ${deliveryReport(events, assignments.diagnostics)}
  <h2>Earlier results</h2>
  <details><summary>Earlier sitewide test with redirects</summary>${table(clientTags, previousStart)}</details>
  <details><summary>Earlier English homepage test · separate results</summary>${table(previousTags, end - 7 * 86400000)}</details>

  <p>Premium counts distinct web subscriptions from tagged checkouts. Stripe confirms activation and the first positive payment separately. Paid counts can grow after trials end. In-app purchases and refunds are excluded from this calculation. Blocked analytics can reduce the denominator.</p>`;
}

module.exports = { rollout, counterKey, start, end, tags, checkoutTag, recordOutcome, report };
