// Lesson 24's made-up emails, one per warning sign, each with what the app knows of it: the row's
// fields the daemon adds (`_linkAlert`, `_senderAlert`, `_replyToMismatch`, `_trackerInfo`: body_scan's
// `row_alerts`) and the reader's scan of its body in the shape `body.scan` answers (services/bodyScan
// `framed`: trackers, count, https, remote, summary, html, alerts, maxAlertLevel, scanned), its reasons
// written with the same catalog templates the daemon fills (`bodyTexts`). Nothing here detects
// anything: these are the scanner's answers for these bodies, written down.
//
// Every address and host is under `.example` or a documentation range (203.0.113.0/24), and no
// link in a body carries an href: the sample routes a click itself, so nothing can be opened.
import { t } from '../../i18n/index.js';
import { LINK_ALERT_STYLE } from '../../services/bodyScan';

const HOUR = 36e5;
const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString();
const esc = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A link as the scan leaves it: titled with where it goes, or with its reason and its level when flagged. */
function link(text, url, alert = null) {
  const marks = alert ? ` data-link-alert="${alert.level}" title="${esc(alert.reason)}"` : ` title="${esc(url)}"`;
  return `<a data-href="${esc(url)}" role="link" tabindex="0"${marks}>${esc(text)}</a>`;
}
const para = (text) => `<p>${esc(text)}</p>`;

/** A flagged link in the scan's shape (body_scan `LinkAlert`). */
const alertOf = (level, textContent, textDomain, actualUrl, actualDomain, reason) => ({ level, textContent, textDomain, actualUrl, actualDomain, reason });

/** A beacon in the scan's shape (body_scan `Tracker`): an unknown vendor is named by its host. */
const trackerOf = (domain, path, reasonKey) => ({ vendor: domain, known: false, domain, url: `https://${domain}${path}`, reason: t(reasonKey) });

// What the daemon puts where a beacon was, when blocking (body_scan MARKER_STYLE and its texts).
const MARKER_STYLE = 'display:inline-block;margin:2px 0;padding:0 6px;border-radius:4px;font:11px/18px -apple-system,system-ui,sans-serif;'
  + 'color:#b45309;background:rgba(245,158,11,.12);outline:2px solid rgba(245,158,11,.3);outline-offset:1px;cursor:help;white-space:nowrap;';
const marker = (tracker) => `<span data-mv-tracker-blocked="tracker" title="${esc(`${t('util.trackerDetect.blockedExplain')}\n${tracker.reason}`)}" style="${MARKER_STYLE}">\u{1F6E1} ${esc(t('util.trackerDetect.blockedLabel'))}</span>`;

const scanOf = ({ html, alerts = [], trackers = [], remote = 0 }) => ({
  trackers, count: trackers.length, https: remote, remote,
  summary: trackers.length ? { count: trackers.length, vendors: [...new Set(trackers.map((tr) => tr.vendor))] } : null,
  html, alerts,
  maxAlertLevel: alerts.some((a) => a.level === 'red') ? 'red' : alerts.length ? 'yellow' : null,
  scanned: true,
});

/**
 * The scenarios in the order the sample lists them: `{ id, email, scan }`. `blocking`: tracker
 * blocking is on and works (Premium), so the tracking email's body is the cleaned one.
 */
export function safetyScenarios({ blocking = false } = {}) {
  const mismatch = alertOf('red', 'https://northbank.example/account', 'northbank.example',
    'https://northbank-verify.example/sign-in', 'northbank-verify.example',
    t('linkSafety.reason.textMismatch', { textDomain: 'northbank.example', actualDomain: 'northbank-verify.example' }));
  const script = alertOf('red', t('tips.t24.ex.linksVerify'), null, 'javascript:void(0)', null,
    t('linkSafety.reason.dangerousScheme', { scheme: 'javascript' }));
  const bareIp = alertOf('red', t('tips.t24.ex.linksStatement'), null, 'http://203.0.113.7/statement', '203.0.113.7',
    t('linkSafety.reason.ipAddress', { ip: '203.0.113.7' }));
  const redirect = alertOf('yellow', t('tips.t24.ex.redirectLink'), null,
    'https://click.mailer.example/r?url=https%3A%2F%2Fprize-claim.example%2Fwin', 'click.mailer.example',
    t('linkSafety.reason.redirect', { actualDomain: 'click.mailer.example', redirectDomain: 'prize-claim.example' }));
  const trackers = [
    trackerOf('open.mailstats.example', '/o.gif?id=4821', 'util.trackerDetect.beaconPath'),
    trackerOf('pixel.adwatch.example', '/p.png', 'util.trackerDetect.invisibleImageReadReceiptPicture'),
  ];
  const email = (id, hours, from, extra = {}) => ({
    id, subject: t(`tips.t24.ex.${id}Subject`), from, date: ago(hours), flags: ['\\Seen'], ...extra,
  });
  return [
    {
      id: 'links',
      email: email('links', 1, { name: 'Northbank', address: 'notices@northbank.example' }, { _linkAlert: 'red' }),
      scan: scanOf({
        alerts: [mismatch, script, bareIp],
        html: para(t('tips.t24.ex.linksBody')) + `<p>${link(mismatch.textContent, mismatch.actualUrl, mismatch)}</p>`
          + `<p>${link(script.textContent, script.actualUrl, script)} · ${link(bareIp.textContent, bareIp.actualUrl, bareIp)}</p>`,
      }),
    },
    {
      id: 'redirect',
      email: email('redirect', 3, { name: 'Prize Desk', address: 'hello@rewards-club.example' }, { _linkAlert: 'yellow' }),
      scan: scanOf({ alerts: [redirect], html: para(t('tips.t24.ex.redirectBody')) + `<p>${link(redirect.textContent, redirect.actualUrl, redirect)}</p>` }),
    },
    {
      id: 'impersonation',
      email: email('impersonation', 5, { name: 'billing@northbank.example', address: 'billing@nb-payments.example' }, { _senderAlert: 'red' }),
      scan: scanOf({ html: para(t('tips.t24.ex.impersonationBody')) }),
    },
    {
      id: 'senderName',
      email: email('senderName', 8, { name: 'parcelpost.example', address: 'notice@fastdrop-delivery.example' }, { _senderAlert: 'yellow' }),
      scan: scanOf({ html: para(t('tips.t24.ex.senderNameBody')) }),
    },
    {
      id: 'replyTo',
      email: email('replyTo', 11, { name: 'Harbor Bank', address: 'refunds@harborbank.example' }, {
        replyTo: [{ name: '', address: 'refunds@quick-refund.example' }],
        _replyToMismatch: { fromDomain: 'harborbank.example', replyToAddress: 'refunds@quick-refund.example', replyToDomain: 'quick-refund.example' },
      }),
      scan: scanOf({ html: para(t('tips.t24.ex.replyToBody')) }),
    },
    {
      id: 'trackers',
      email: email('trackers', 20, { name: 'Larkspur Books', address: 'news@larkspur.example' },
        { _trackerInfo: { count: trackers.length, vendors: trackers.map((tr) => tr.vendor) } }),
      // Blocking, the body carries a marker where each beacon was; not blocking, the beacons stay
      // (left out here: the sample fetches nothing) and the frame would load them.
      scan: scanOf({
        trackers, remote: blocking ? 0 : trackers.length,
        html: para(t('tips.t24.ex.trackersBody')) + (blocking ? `<p>${trackers.map(marker).join(' ')}</p>` : ''),
      }),
    },
    {
      id: 'clean',
      email: email('clean', 26, { name: 'Lena Ortiz', address: 'lena.ortiz@mail.example' }),
      scan: scanOf({ html: para(t('tips.t24.ex.cleanBody')) }),
    },
  ];
}

/**
 * The sample reader's body style (`body`: its class): the reader's own marks on a flagged link
 * (LINK_ALERT_STYLE), on that body only, and its links drawn as links (they carry no href).
 */
export const safetyBodyStyle = (body) => `${LINK_ALERT_STYLE.replace(/a\[data-link-alert/g, `.${body} a[data-link-alert`)}
  .${body} a[data-href] { color: var(--mail-accent-text); text-decoration: underline; cursor: pointer; }
  .${body} p { margin: 0 0 6px; }`;
