/**
 * Mock IMAP harness for the E2E suite.
 *
 * Same server the Rust tests use (`src-mock-imap`), driven through its stdin
 * scenario binary: the connected-* specs run against scripted mailboxes on
 * loopback instead of a real provider — no credentials, no network, no chance
 * of a test mutating a real inbox.
 *
 * The app skips its TLS wrap for loopback when `MAILVAULT_IMAP_PLAINTEXT=1`
 * (`MAILVAULT_SMTP_PLAINTEXT=1` for the SMTP half), and reads credentials from a
 * file when `MAILVAULT_TEST_CREDENTIALS` is set, so a seeded account boots
 * straight into the mock (see wdio.conf.js).
 *
 * The server listens on two ports: IMAP, and a minimal SMTP responder that
 * makes a send actually succeed. A send to `SEND_REFUSED_TO` is answered 550 —
 * that is how a spec asks for a failing send now that failure is no longer the
 * only thing the harness can do.
 */

import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ImapFlow } from 'imapflow';
import { writeFileSync, mkdirSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const SERVER_BIN = join(
  REPO_ROOT,
  process.platform === 'win32' ? 'target/debug/mock-imap-server.exe' : 'target/debug/mock-imap-server'
);

/** Build the mock server binary once per run. Cargo no-ops when it's current. */
export function buildMockServer() {
  execFileSync('cargo', ['build', '--locked', '-p', 'mock-imap', '--bin', 'mock-imap-server'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (!existsSync(SERVER_BIN)) {
    throw new Error(`mock-imap-server missing after build: ${SERVER_BIN}`);
  }
  return SERVER_BIN;
}

/**
 * Start a mock server on random loopback ports — one for IMAP, one for SMTP.
 * @param {object} scenario - `{ state: { mailboxes, capabilities }, faults, smtp }`
 * @param {{ logCommands?: boolean }} [options] - `logCommands` records every IMAP command line the
 *   server receives into the returned `commands` array (live: it grows as the server is used).
 * @returns {Promise<{host: string, port: number, smtpPort: number, commands: string[], stop: () => void}>}
 */
export function startMockImap(scenario, { logCommands = false } = {}) {
  return new Promise((res, rej) => {
    const commands = [];
    const proc = spawn(SERVER_BIN, { stdio: ['pipe', 'pipe', 'pipe'],
      env: logCommands ? { ...process.env, MOCK_IMAP_LOG_COMMANDS: '1' } : process.env });
    let stdout = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill('SIGKILL');
      rej(new Error('mock-imap-server did not report a port within 10s'));
    }, 10_000);

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      const line = stdout.split('\n')[0];
      if (settled || !line.includes('}')) return;
      settled = true;
      clearTimeout(timer);
      const { port, smtpPort } = JSON.parse(line);
      res({
        pid: proc.pid,
        host: '127.0.0.1',
        port,
        smtpPort,
        commands,
        stop() {
          proc.kill('SIGTERM');
          setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 1000);
        },
      });
    });

    let pending = '';
    proc.stderr.on('data', (d) => {
      pending += d.toString();
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (logCommands && line.startsWith('[cmd] ')) commands.push(line.slice(6));
        else if (line.trim()) console.log('[mock-imap]', line.trim());
      }
    });
    proc.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); rej(e); } });
    proc.on('exit', (code) => {
      if (!settled) { settled = true; clearTimeout(timer); rej(new Error(`mock-imap-server exited: ${code}`)); }
    });

    proc.stdin.end(JSON.stringify(scenario));
  });
}

// ── Scenario builders ───────────────────────────────────────────────────────
// Field names match the serde shape of `mock_imap::{Scenario, ServerState,
// Mailbox, Message}` — snake_case, all fields optional via `#[serde(default)]`.

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * One date, both renderings: IMAP INTERNALDATE and the RFC 5322 `Date:` header.
 * They have to agree — the app sorts on the header and reconciles on INTERNALDATE.
 */
function stamp(dayOffset) {
  const d = new Date(Date.UTC(2026, 0, 1 + dayOffset, 12, 0, 0));
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mon = MONTHS[d.getUTCMonth()];
  const year = d.getUTCFullYear();
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()];
  return {
    internalDate: `${dd}-${mon}-${year} 12:00:00 +0000`,
    header: `${dow}, ${dd} ${mon} ${year} 12:00:00 +0000`,
  };
}

function rfc822({ uid, to, from, subject, body, date }) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: <mock-${uid}-${to}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    body,
    '',
  ].join('\n');
}

// OpenPGP (connected-pgp.test.js): one PGP/MIME message, encrypted by GnuPG to
// a TEST-ONLY key. Both armored files are shared with the Rust tests.
const PGP_FIXTURES = join(REPO_ROOT, 'src-core/tests/fixtures');
export const PGP_TEST_KEY = readFileSync(join(PGP_FIXTURES, 'pgp-TEST-ONLY-key.asc'), 'utf-8');
export const PGP_SUBJECT = 'Sealed OpenPGP plans';
export const PGP_SECRET_TEXT = 'The vault combination is 7 3 9 1.';

function pgpMessage({ uid, to }) {
  const { internalDate, header } = stamp(uid);
  const armored = readFileSync(join(PGP_FIXTURES, 'pgp-TEST-ONLY-message.asc'), 'utf-8').trim();
  return {
    uid,
    flags: [],
    internal_date: internalDate,
    modseq: uid,
    raw: [
      'From: Leia <leia@mock.test>',
      `To: ${to}`,
      `Subject: ${PGP_SUBJECT}`,
      `Date: ${header}`,
      `Message-ID: <mock-pgp-${uid}@mock.test>`,
      'MIME-Version: 1.0',
      'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="mvpgp"',
      '',
      '--mvpgp',
      'Content-Type: application/pgp-encrypted',
      '',
      'Version: 1',
      '',
      '--mvpgp',
      'Content-Type: application/octet-stream; name="encrypted.asc"',
      '',
      armored,
      '--mvpgp--',
      '',
    ].join('\r\n'),
  };
}

/**
 * An HTML message quoting an earlier one — the shape MailVault's own replies
 * take (multipart/alternative, quote wrapped in <blockquote>). Every other mock
 * message is text/plain, which the app renders as React text; only an HTML body
 * reaches the iframe path, so the render spec needs one of these to exist.
 *
 * The quote is deliberately long: a folded quote has to shorten the frame by
 * more than any measurement slack for the height assertions to mean anything.
 * No In-Reply-To — this one stands alone so it opens in the single-email
 * viewer regardless of the threading setting.
 *
 * It carries BOTH quote shapes on purpose: the <blockquote> every selector
 * already saw, and Fastmail's flat one (a plain <div> header with the quoted
 * mail as its siblings), which used to render inline under the reply.
 *
 * The body also carries the two inline-style shapes newsletters ship, which
 * decide whether dark mode is readable:
 *   - a heading with `color: … !important`, which outranks Dark Reader's
 *     override sheet and used to stay black on the dark background;
 *   - a brand-coloured link without `!important`, which must keep its hue.
 */
export function htmlQuotedMessage({ uid, to, from, subject, date }) {
  const boundary = 'MockMvBoundary';
  const quoteLines = Array.from(
    { length: 24 },
    (_, i) => `<p>Quoted line ${i + 1} of the message being answered.</p>`,
  ).join('');
  const flatQuoteLines = Array.from(
    { length: 6 },
    (_, i) => `<div>${FLAT_QUOTE_MARKER} ${i + 1}.</div>`,
  ).join('');
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: <mock-html-${uid}-${to}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'Short answer above the quote.',
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    '',
    '<p>Short answer above the quote.</p>'
      + '<style>'
      + `@media (prefers-color-scheme: dark){#${OWN_DARK_CARD_ID}{background:#171717 !important;}}`
      + '</style>'
      + `<div id="${OWN_DARK_CARD_ID}" style="background:#ffffff;padding:8px;">`
      + `<p id="${OWN_DARK_TEXT_ID}" style="color:#0d0d0d;">Body text the mail never recolours.</p></div>`
      + `<h2 id="${DARK_HEADING_ID}" style="color:hsl(0, 0%, 0%) !important; font-size:1.3em !important; font-weight:600 !important;">Heading that ships its own colour</h2>`
      + `<a id="${DARK_BRAND_LINK_ID}" href="https://example.com/brand" style="color:#e6375a; font-weight:600;">Brand coloured link</a>`
      + `<a id="${MAILTO_LINK_ID}" href="${MAILTO_HREF}">${MAILTO_TEXT}</a>`
      + '<hr>'
      + `<blockquote><p><strong>Original Message</strong></p>${quoteLines}</blockquote>`
      // Fastmail's shape when the sender replies to a message: the attribution
      // is a plain <div> and the quoted mail is its SIBLINGS — no blockquote,
      // no quote class, nothing the fold selectors can see.
      + `<div id="${FLAT_QUOTE_HEADER_ID}"><b>Original Message</b><br>From: Ben &lt;ben@fea.st&gt;<br>Date: Aug 22, 2026, 9:47 AM<br>Subject: Re: ${subject}<br>To: ${to}</div>`
      + flatQuoteLines,
    '',
    `--${boundary}--`,
    '',
  ].join('\n');
}

/** The message carrying a PNG and a PDF, for connected-attachments. */
export const ATTACHMENT_SUBJECT = 'Attachment preview check';
export const ATTACHMENT_PNG = 'pixel.png';
export const ATTACHMENT_PDF = 'blank.pdf';

/**
 * A plain-text message with two real attachments: a 1x1 PNG and a one-page
 * PDF — one of each kind the viewer previews in-app. Both are named and
 * disposition `attachment`, so neither is mistaken for an inline image or a
 * tracking pixel.
 */
export function attachmentMessage({ uid, to, from, subject, date }) {
  const boundary = 'MockMvAttachBoundary';
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: <mock-attach-${uid}-${to}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'Two files attached.',
    '',
    `--${boundary}`,
    `Content-Type: image/png; name="${ATTACHMENT_PNG}"`,
    `Content-Disposition: attachment; filename="${ATTACHMENT_PNG}"`,
    'Content-Transfer-Encoding: base64',
    '',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
    `--${boundary}`,
    `Content-Type: application/pdf; name="${ATTACHMENT_PDF}"`,
    `Content-Disposition: attachment; filename="${ATTACHMENT_PDF}"`,
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERi0xLjQKMSAwIG9iajw8L1R5cGUvQ2F0YWxvZy9QYWdlcyAyIDAgUj4+ZW5kb2JqCjIgMCBvYmo8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFJdL0NvdW50IDE+PmVuZG9iagozIDAgb2JqPDwvVHlwZS9QYWdlL1BhcmVudCAyIDAgUi9NZWRpYUJveFswIDAgMjAwIDIwMF0+PmVuZG9iagp4cmVmCjAgNAowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMDkgMDAwMDAgbiAKMDAwMDAwMDA1MiAwMDAwMCBuIAowMDAwMDAwMTAxIDAwMDAwIG4gCnRyYWlsZXI8PC9TaXplIDQvUm9vdCAxIDAgUj4+CnN0YXJ0eHJlZgoxNjQKJSVFT0YK',
    `--${boundary}--`,
    '',
  ].join('\n');
}

/**
 * A mailbox holding `count` synthetic messages.
 * Every other message is unread so read/unread affordances have something to show.
 *
 * `htmlQuoted` appends one HTML message with a folded quote (see
 * `htmlQuotedMessage`) as the newest entry; `withAttachments` appends the
 * PNG+PDF message (see `attachmentMessage`) after it.
 *
 * `uidStart` shifts the whole UID range up. Dates come from the UID
 * (`stamp(uid)` = 2026-01-01 + uid days), so a high `uidStart` is also the only
 * way to make an account's mail the NEWEST in the unified inbox — that list is
 * sorted date-descending across every account, and the 700-message account
 * otherwise occupies every visible row (see connected-storage-matrix).
 */
export function mailbox(name, count, { owner = 'user@example.com', attrs, subjectPrefix = 'Mock message', htmlQuoted = false, withAttachments = false, uidStart = 1, sentByOwner = false } = {}) {
  const messages = [];
  for (let uid = uidStart; uid < uidStart + count; uid++) {
    // Highest UID is newest, so the list has a stable, meaningful sort order.
    const { internalDate, header } = stamp(uid);
    messages.push({
      uid,
      flags: uid % 2 === 0 ? ['\\Seen'] : [],
      internal_date: internalDate,
      modseq: uid,
      raw: rfc822({
        uid,
        to: owner,
        // `sentByOwner` (an outgoing mailbox): a real Sent folder holds mail
        // FROM the account, never a third party — keep the display name
        // distinct (specs read "Sender N" as text) but the address is the
        // login, so send-as mining (which keys on address, not name) excludes
        // it like every other message this account sent.
        from: sentByOwner ? `Sender ${uid} <${owner}>` : `Sender ${uid} <sender${uid}@example.com>`,
        subject: `${subjectPrefix} ${uid}`,
        body: `Body of ${subjectPrefix.toLowerCase()} ${uid} for ${owner}.`,
        date: header,
      }),
    });
  }
  if (htmlQuoted) {
    const uid = uidStart + count;
    const { internalDate, header } = stamp(uid);
    messages.push({
      uid,
      flags: [],
      internal_date: internalDate,
      modseq: uid,
      raw: htmlQuotedMessage({
        uid,
        to: owner,
        from: `Quoting Sender <quoted@example.com>`,
        subject: HTML_QUOTED_SUBJECT,
        date: header,
      }),
    });
  }
  if (withAttachments) {
    const uid = uidStart + count + (htmlQuoted ? 1 : 0);
    const { internalDate, header } = stamp(uid);
    messages.push({
      uid,
      flags: ['\\Seen'],
      internal_date: internalDate,
      modseq: uid,
      raw: attachmentMessage({
        uid,
        to: owner,
        from: 'Attaching Sender <attach@example.com>',
        subject: ATTACHMENT_SUBJECT,
        date: header,
      }),
    });
  }
  // maxUid + 1, not messages.length + 1 — identical while UIDs start at 1, but
  // a shifted `uidStart` would otherwise advertise a UIDNEXT below the UIDs
  // actually present, which reads to the client as a UID-space rollback.
  const maxUid = messages.reduce((max, m) => Math.max(max, m.uid), 0);
  return {
    name,
    attrs: attrs || ['\\HasNoChildren'],
    uid_validity: 1,
    uid_next: maxUid + 1,
    highest_modseq: maxUid + 1,
    messages,
  };
}

/** Subject of the HTML-quoted message, so specs can find its row. */
export const HTML_QUOTED_SUBJECT = 'HTML render check';

/** The blockquote-free quote inside that message: its header, and its text. */
export const FLAT_QUOTE_HEADER_ID = 'mv-flat-quote-header';
export const FLAT_QUOTE_MARKER = 'Fastmail-shaped quoted line';

/** Ids of the two dark-mode probes inside that message's HTML body. */
export const DARK_HEADING_ID = 'mv-dark-important-heading';
export const DARK_BRAND_LINK_ID = 'mv-dark-brand-link';

// ── The mail's OWN dark-mode stylesheet ─────────────────────────────────────
// `@media (prefers-color-scheme: dark)` reads the OS appearance, and `<meta
// name="color-scheme" content="light">` does not stop it matching inside the
// frame. Newsletters that flip only their BACKGROUNDS in dark mode then painted
// themselves black under their own black text — black on black, on every dark
// Mac, in BOTH email themes.
export const OWN_DARK_CARD_ID = 'mv-own-dark-card';
export const OWN_DARK_TEXT_ID = 'mv-own-dark-text';
/** What that block would paint if it were allowed to match. */
export const OWN_DARK_CARD_BG = 'rgb(23, 23, 23)';

// ── The mailto: link in that same message's body ────────────────────────────
// An address in a message is not a place to navigate to: clicking it opens a
// compose window here. The link scanner skips mailto: (src-core/src/body_scan),
// so this anchor cannot change any alert level the other specs assert on.

export const MAILTO_LINK_ID = 'mv-mailto-link';
export const MAILTO_TEXT = 'Write to partners';
export const MAILTO_TO = 'partners@mock.test';
export const MAILTO_CC = 'desk@mock.test';
export const MAILTO_SUBJECT = 'Ticket 2012599';
export const MAILTO_HREF =
  `mailto:${MAILTO_TO}?cc=${MAILTO_CC}&subject=${encodeURIComponent(MAILTO_SUBJECT)}`;

// ── The same UID in two mailboxes, both HTML ────────────────────────────────
// `HTML_QUOTED_SUBJECT` sits in INBOX; this one sits in Sent on the SAME UID.
// A UID is unique per mailbox, so anything that keys a body — or a derived
// copy of one, as the link-safety scan cache did — on the bare UID serves this
// message the INBOX message's body under this message's header. Both have to
// be HTML: only the iframe path carries the rewritten body.

/** Subject of the Sent-folder HTML message that shares the INBOX message's UID. */
export const HTML_COLLISION_SUBJECT = 'HTML uid collision check';

/** Text that appears in that message's body and nowhere else. */
export const HTML_COLLISION_MARKER = 'Body that belongs to the Sent message';

// The same message also carries a spoofed link, so the link scanner raises a
// RED alert on it. That alert is a second derived copy of per-message state —
// the level is persisted in settings and the tooltip is cached in memory — and
// both used to be filed under the bare UID, so opening this Sent message lit a
// red warning on the INBOX message sharing UID 41 (and on any other account's
// UID 41). See connected-link-alerts.test.js.

/** Link text of the spoofed link — a domain that is not where the link goes. */
export const PHISH_LINK_TEXT = 'https://bank.test/login';

/** Where it actually goes. */
export const PHISH_LINK_HREF = 'https://evil.test/login';

// ── Tracking pixel fixture ──────────────────────────────────────────────────
// A newsletter carrying one real image and one Mailchimp open beacon. The
// beacon is what connected-tracker-blocking.test.js asserts on, in both
// directions: present in the rendered frame for a free profile, gone (and
// replaced by the blocked marker) with premium.

export const TRACKER_SUBJECT = 'Weekly digest with a tracking pixel';
export const TRACKER_BODY_MARKER = 'Here is what you missed this week';
/** The beacon. A known vendor endpoint, so detection does not lean on shape. */
export const TRACKER_PIXEL_URL = 'https://mv-mock.list-manage.com/track/open.php?u=mock&id=42';
/** Label the bundled tracker table (src-core/src/body_scan/tracker_list.rs) gives that endpoint. */
export const TRACKER_VENDOR = 'Mailchimp';
/** A real image in the same body — proof blocking removes the beacon only. */
export const TRACKER_REAL_IMAGE = 'https://cdn.mock.test/newsletter-hero.png';

/** A newsletter whose body carries a real image and one open-tracking beacon. */
function trackerMessage({ uid, owner, day }) {
  const { internalDate, header } = stamp(day);
  const boundary = 'MockMvTracker';
  return {
    uid,
    flags: ['\\Seen'],
    internal_date: internalDate,
    modseq: uid,
    raw: [
      'From: Mock Newsletter <news@mailer.mock.test>',
      `To: ${owner}`,
      `Subject: ${TRACKER_SUBJECT}`,
      `Date: ${header}`,
      `Message-ID: <mock-tracker-${uid}-${owner}>`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      TRACKER_BODY_MARKER,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      '',
      `<p id="mv-tracker-body">${TRACKER_BODY_MARKER}</p>`
        + `<img id="mv-real-image" src="${TRACKER_REAL_IMAGE}" width="480" height="120" alt="hero">`
        + `<img src="${TRACKER_PIXEL_URL}" width="1" height="1" style="display:none" alt="">`,
      '',
      `--${boundary}--`,
      '',
    ].join('\n'),
  };
}

// ── The export fixture: one inline image and two real attachments ────────────────
// connected-export.test.js reads the exported attachments back off disk and
// compares them byte for byte, so the bytes below ARE the assertion. The two
// PNGs differ (red pixel vs blue) — identical ones could not tell an inline
// image written by mistake from the attachment that belongs there.

export const EXPORT_ATTACHMENT_SUBJECT = 'Invoice with two attachments';
export const EXPORT_ATTACHMENT_BODY_MARKER = 'Invoice attached, logo inline.';
export const EXPORT_ATTACHMENT_PDF_NAME = 'invoice.pdf';
export const EXPORT_ATTACHMENT_PNG_NAME = 'photo.png';
/** Inline: referenced by cid from the body, so it is the body's, not an attachment. */
export const EXPORT_ATTACHMENT_INLINE_NAME = 'logo.png';

/** A real one-page PDF, xref and all. */
export const EXPORT_ATTACHMENT_PDF_BASE64 = 'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAyMDAgMTAwXSAvUmVzb3VyY2VzIDw8IC9Gb250IDw8IC9GMSA1IDAgUiA+PiA+PiAvQ29udGVudHMgNCAwIFIgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA2MiA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDIwIDQwIFRkIChNYWlsVmF1bHQgZXhwb3J0IHRlc3QpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PCAvVHlwZSAvRm9udCAvU3VidHlwZSAvVHlwZTEgL0Jhc2VGb250IC9IZWx2ZXRpY2EgPj4KZW5kb2JqCnhyZWYKMCA2CjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDAwOSAwMDAwMCBuIAowMDAwMDAwMDU4IDAwMDAwIG4gCjAwMDAwMDAxMTUgMDAwMDAgbiAKMDAwMDAwMDI0MSAwMDAwMCBuIAowMDAwMDAwMzQyIDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNiAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKNDEyCiUlRU9GCg==';
/** A 1x1 blue PNG. */
export const EXPORT_ATTACHMENT_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNgYPgPAAEDAQA2dBFAAAAAAElFTkSuQmCC';
/** A 1x1 red PNG — deliberately not the same bytes as the one above. */
export const EXPORT_ATTACHMENT_INLINE_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC';

/** base64 as a MIME body: RFC 2045 caps an encoded line at 76 characters. */
const wrapped = (b64) => b64.match(/.{1,76}/g).join('\n');

function exportAttachmentMessage({ uid, owner, day }) {
  const { internalDate, header } = stamp(day);
  const boundary = 'MockMvAttach';
  const part = (headers, b64) => [`--${boundary}`, ...headers, '', wrapped(b64), ''];
  return {
    uid,
    flags: ['\\Seen'],
    internal_date: internalDate,
    modseq: uid,
    raw: [
      'From: Invoices <billing@mock.test>',
      `To: ${owner}`,
      `Subject: ${EXPORT_ATTACHMENT_SUBJECT}`,
      `Date: ${header}`,
      `Message-ID: <mock-attachment-${uid}-${owner}>`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      '',
      `<p id="mv-att-body">${EXPORT_ATTACHMENT_BODY_MARKER}</p><img src="cid:mv-inline-logo" alt="logo">`,
      '',
      ...part([
        `Content-Type: image/png; name="${EXPORT_ATTACHMENT_INLINE_NAME}"`,
        `Content-Disposition: inline; filename="${EXPORT_ATTACHMENT_INLINE_NAME}"`,
        'Content-ID: <mv-inline-logo>',
        'Content-Transfer-Encoding: base64',
      ], EXPORT_ATTACHMENT_INLINE_BASE64),
      ...part([
        `Content-Type: application/pdf; name="${EXPORT_ATTACHMENT_PDF_NAME}"`,
        `Content-Disposition: attachment; filename="${EXPORT_ATTACHMENT_PDF_NAME}"`,
        'Content-Transfer-Encoding: base64',
      ], EXPORT_ATTACHMENT_PDF_BASE64),
      ...part([
        `Content-Type: image/png; name="${EXPORT_ATTACHMENT_PNG_NAME}"`,
        `Content-Disposition: attachment; filename="${EXPORT_ATTACHMENT_PNG_NAME}"`,
        'Content-Transfer-Encoding: base64',
      ], EXPORT_ATTACHMENT_PNG_BASE64),
      `--${boundary}--`,
      '',
    ].join('\n'),
  };
}

// ── The oversized-document fixture ──────────────────────────────────────────
// Every other body in these mailboxes is a few hundred bytes, and an HTML
// export encodes the finished document in one pass — so without a big message
// the encoder is never handed more than a few KB, and the argument-count
// overflow a real mirrored thread hits ("Maximum call stack size exceeded")
// cannot be reached by any run. This one clears the limit on its own, with no
// network and no images.

export const BIG_BODY_SUBJECT = 'Annual report, in full';
/** Last line of the body: proves the whole document survived the encoder. */
export const BIG_BODY_MARKER = 'End of the annual report.';

/** ~640 KB of wrapped paragraphs — real mail lines, not one endless one. */
const bigBodyFiller = () => Array.from({ length: 9000 }, (_, i) =>
  `<p>Paragraph ${i} of the annual report, lorem ipsum dolor sit amet.</p>`).join('\n');

function bigBodyMessage({ uid, owner, day }) {
  const { internalDate, header } = stamp(day);
  return {
    uid,
    flags: ['\\Seen'],
    internal_date: internalDate,
    modseq: uid,
    raw: [
      'From: Reports <reports@mock.test>',
      `To: ${owner}`,
      `Subject: ${BIG_BODY_SUBJECT}`,
      `Date: ${header}`,
      `Message-ID: <mock-bigbody-${uid}-${owner}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      '',
      bigBodyFiller(),
      `<p id="mv-big-body">${BIG_BODY_MARKER}</p>`,
      '',
    ].join('\n'),
  };
}

/** An HTML message whose body says which message it is. */
function htmlMarkerMessage({ uid, owner, from, subject, marker, day }) {
  const { internalDate, header } = stamp(day);
  const boundary = 'MockMvMarker';
  return {
    uid,
    flags: ['\\Seen'],
    internal_date: internalDate,
    modseq: uid,
    raw: [
      `From: ${from}`,
      `To: ${owner}`,
      `Subject: ${subject}`,
      `Date: ${header}`,
      `Message-ID: <mock-marker-${uid}-${owner}>`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      marker,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      '',
      `<p id="mv-collision-body">${marker}</p>`
        + '<a href="https://example.com/collision">A link, so the scanner runs</a>'
        + `<a href="${PHISH_LINK_HREF}">${PHISH_LINK_TEXT}</a>`,
      '',
      `--${boundary}--`,
      '',
    ].join('\n'),
  };
}

// ── Threaded messages for the wrong-mailbox regression ──────────────────────
// A UID identifies a message only inside one mailbox: Sent UID 6 and INBOX UID
// 6 are different messages. These conversations put a message in a folder that
// is not the one on screen, so a body resolved against the active view instead
// of the message's own folder renders visibly wrong content.

/**
 * A subject the way real mail carries one: partly RFC 2047 encoded, with plain
 * quotes between the encoded words. That keeps the whole header ASCII, so the
 * server sends it as an IMAP quoted-string and escapes the quotes — the shape
 * that leaked `\"` into the list. A raw UTF-8 subject would travel as a literal
 * and never be escaped at all.
 */
export const QUOTED_SUBJECT_WIRE =
  '=?UTF-8?Q?Prat=C4=99skite_=C5=BEurnalo?= "Iliustruotoji istorija" =?UTF-8?Q?prenumerat=C4=85?=';
/** What the list must show for QUOTED_SUBJECT_WIRE. */
export const QUOTED_SUBJECT = 'Pratęskite žurnalo "Iliustruotoji istorija" prenumeratą';
/** Two separate threads share it — same sender, same subject, no References. */
export const QUOTED_SUBJECT_SENDER = 'Prenumerata <prenumerata@example.com>';
export const QUOTED_SUBJECT_SENDER_NAME = 'Prenumerata';
export const QUOTED_SUBJECT_COUNT = 2;

export const SENT_THREAD_SUBJECT = 'Sent folder thread check';
export const SENT_THREAD_BODY = 'Sent folder thread body';
export const CROSS_FOLDER_SUBJECT = 'Cross folder thread check';
export const CROSS_FOLDER_INBOX_BODY = 'Cross folder inbox body';
export const CROSS_FOLDER_SENT_BODY = 'Cross folder sent reply body';

// ── A conversation whose References chain is truncated mid-way ──────────────
// The shape that turned one conversation into three rows: our reply carried
// only its parent's id, and the recipient's client then extended THAT chain,
// so its answer rooted on our reply instead of the conversation. Five messages
// split into 3 + 2 when the thread root is read as `references[0]`.
export const FRAGMENTED_SUBJECT = 'Fragmented thread check';
export const FRAGMENTED_COUNT = 5;

// ── A conversation whose subject is one very long unbreakable line ──────────
// Shaped after a real DMARC aggregate report. The thread header renders the
// subject with `truncate` (white-space: nowrap), whose min-content width is the
// WHOLE line — so a row that keeps `min-width: auto` inflates to it and pushes
// the list and sidebar out of the window. See connected-viewer-layout.test.js.
export const LONG_SUBJECT =
  '[Preview] Report Domain: mock.test Submitter: enterprise.protection.outlook.com '
  + 'Report-ID: a3b6ba3daeba4a75916ca27de7eb0f1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a';
export const LONG_SUBJECT_COUNT = 2;

/**
 * One message with an explicit Message-ID / In-Reply-To, so threads form.
 *
 * `references` (bare ids, oldest first) overrides the default, which repeats
 * In-Reply-To — a client that sends only its parent's id. Pass it to model a
 * client that keeps the whole chain, or one that truncates it mid-conversation.
 */
// A message that passed SPF, DKIM and DMARC, as the receiving server recorded
// it. connected-sender-verification.test.js opens it and expects the green
// shield; every other mock message carries no Authentication-Results at all,
// which is the shield's "none" state.
export const SENDER_AUTH_SUBJECT = 'Sender verification check';
export const SENDER_AUTH_BODY = 'This one passed SPF and DKIM.';
export const SENDER_AUTH_RESULTS =
  'mx.mock.test; spf=pass smtp.mailfrom=verified.mock.test; dkim=pass header.i=@verified.mock.test; dmarc=pass header.from=verified.mock.test';

function threadMessage({ uid, owner, from, subject, body, messageId, inReplyTo, references, day, authResults }) {
  const { internalDate, header } = stamp(day);
  const lines = [
    ...(authResults ? [`Authentication-Results: ${authResults}`] : []),
    `From: ${from}`,
    `To: ${owner}`,
    `Subject: ${subject}`,
    `Date: ${header}`,
    `Message-ID: <${messageId}>`,
  ];
  if (inReplyTo) {
    const refs = references || [inReplyTo];
    lines.push(`In-Reply-To: <${inReplyTo}>`, `References: ${refs.map(r => `<${r}>`).join(' ')}`);
  }
  lines.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', '', body, '');
  return {
    uid,
    flags: ['\\Seen'],
    internal_date: internalDate,
    modseq: uid,
    raw: lines.join('\n'),
  };
}

/** Append messages to a mailbox and keep its UID/MODSEQ bookkeeping honest. */
function append(box, messages) {
  box.messages.push(...messages);
  const maxUid = box.messages.reduce((max, m) => Math.max(max, m.uid), 0);
  box.uid_next = maxUid + 1;
  box.highest_modseq = maxUid + 1;
  return box;
}

/**
 * Default account mailbox set: INBOX plus the special-use folders the
 * archive / move-to-folder / compose specs expect to find.
 */
export function scenario({ owner, inbox = 40, inboxUidStart = 1, subjectPrefix, htmlQuoted = false, withAttachments = false, crossFolderThread = true, faults = [], archiveCount = 3, archiveSubjectPrefix = 'Archived message', searchMailbox = null, extraMailbox = null, nestedMailboxes = null, backupDeleteMailbox = null, abdMailboxes = null, blitzMailbox: blitz = null } = {}) {
  const inboxBox = mailbox('INBOX', inbox, { owner, subjectPrefix, htmlQuoted, withAttachments, uidStart: inboxUidStart });
  const sentBox = mailbox('Sent', 5, { owner, attrs: ['\\HasNoChildren', '\\Sent'], subjectPrefix: 'Sent message', sentByOwner: true });

  // `inbox: 0` means an empty INBOX to the integration harness — leave it alone.
  if (inbox > 0) {
    // A conversation living entirely in Sent. Its UIDs (6, 7) also exist in
    // INBOX and hold unrelated messages.
    append(sentBox, [
      threadMessage({
        uid: 6, owner, from: owner, subject: SENT_THREAD_SUBJECT,
        body: `${SENT_THREAD_BODY} one.`, messageId: `sent-thread-root@${owner}`, day: 60,
      }),
      threadMessage({
        uid: 7, owner, from: owner, subject: `Re: ${SENT_THREAD_SUBJECT}`,
        body: `${SENT_THREAD_BODY} two.`, messageId: `sent-thread-reply@${owner}`,
        inReplyTo: `sent-thread-root@${owner}`, day: 61,
      }),
    ]);

    // A conversation split across folders: the incoming message in INBOX, the
    // reply in Sent — what the INBOX list shows once Sent is merged in. Skipped
    // for the big mailbox, whose exact total is a fixture for other specs.
    if (crossFolderThread) {
      const rootUid = inboxBox.messages.reduce((max, m) => Math.max(max, m.uid), 0) + 1;
      append(inboxBox, [
        threadMessage({
          uid: rootUid, owner, from: 'Partner <partner@example.com>',
          subject: CROSS_FOLDER_SUBJECT, body: `${CROSS_FOLDER_INBOX_BODY}.`,
          messageId: `cross-folder-root@${owner}`, day: 62,
        }),
      ]);
      append(sentBox, [
        threadMessage({
          uid: 8, owner, from: owner, subject: `Re: ${CROSS_FOLDER_SUBJECT}`,
          body: `${CROSS_FOLDER_SENT_BODY}.`, messageId: `cross-folder-reply@${owner}`,
          inReplyTo: `cross-folder-root@${owner}`, day: 63,
        }),
      ]);

      // The truncated-chain conversation: incoming in INBOX, our replies in
      // Sent. Only `frag-3` truncates — everything before it names the full
      // chain, which is exactly why the split starts in the middle.
      const frag = (n) => `frag-${n}@${owner}`;
      const partner = 'Partner <partner@example.com>';
      append(inboxBox, [
        threadMessage({
          uid: rootUid + 1, owner, from: partner, subject: FRAGMENTED_SUBJECT,
          body: 'Fragmented body one.', messageId: frag(0), day: 65,
        }),
        threadMessage({
          uid: rootUid + 2, owner, from: partner, subject: `Re: ${FRAGMENTED_SUBJECT}`,
          body: 'Fragmented body three.', messageId: frag(2),
          inReplyTo: frag(1), references: [frag(0), frag(1)], day: 67,
        }),
        threadMessage({
          uid: rootUid + 3, owner, from: partner, subject: `Re: ${FRAGMENTED_SUBJECT}`,
          body: 'Fragmented body five.', messageId: frag(4),
          inReplyTo: frag(3), references: [frag(2), frag(3)], day: 69,
        }),
      ]);
      // Both halves live in INBOX so the thread is complete without waiting on
      // the Sent merge — this fixture is about layout, not about threading.
      const long = (n) => `long-subject-${n}@${owner}`;
      append(inboxBox, [
        threadMessage({
          uid: rootUid + 4, owner, from: partner, subject: LONG_SUBJECT,
          body: 'This is a DMARC aggregate report from Microsoft Corporation.',
          messageId: long(0), day: 70,
        }),
        threadMessage({
          uid: rootUid + 5, owner, from: partner, subject: LONG_SUBJECT,
          body: 'This is a DMARC aggregate report from Microsoft Corporation.',
          messageId: long(1), inReplyTo: long(0), references: [long(0)], day: 71,
        }),
      ]);

      // The tracking-pixel newsletter. Same guard as the rest of this block:
      // mailboxes whose exact totals other specs assert on are left alone.
      // day 55 on purpose: newer than the generic mail (day == uid, so <= 41)
      // but older than every thread fixture above, which keeps the TOP of the
      // list exactly as it was — connected-move-to-folder acts on row 0, and
      // moving this fixture out of INBOX would break the spec below it.
      append(inboxBox, [trackerMessage({ uid: rootUid + 6, owner, day: 55 })]);

      // The attachment fixture, day 54: below the tracker, above the generic
      // mail. The tracker stays the first single-message row, which is the one
      // connected-export opens when it does not ask for a subject by name.
      append(inboxBox, [exportAttachmentMessage({ uid: rootUid + 7, owner, day: 54 })]);

      // Two same-sender, same-subject, unrelated messages — the sender-group
      // key collision, and the quoted-string escape, in one fixture.
      //
      // luke only: every other account's folder counts are read by a
      // skipFolders spec. Days 42/43 sit above the generic mail (day == uid,
      // <= 41) and below the attachment (54) and tracker (55) fixtures, so no
      // spec's top rows and no spec's "first single-message row" move.
      if (owner === 'luke@mock.test') {
        append(inboxBox, [
          threadMessage({
            uid: 9501, owner, from: QUOTED_SUBJECT_SENDER, subject: QUOTED_SUBJECT_WIRE,
            body: 'Subscription reminder one.', messageId: `quoted-subject-1@${owner}`, day: 42,
          }),
          threadMessage({
            uid: 9502, owner, from: QUOTED_SUBJECT_SENDER, subject: QUOTED_SUBJECT_WIRE,
            body: 'Subscription reminder two.', messageId: `quoted-subject-2@${owner}`, day: 43,
          }),
          // The oversized document, day 44 for the same reasons: under the
          // tracker (55) and the attachment fixture (54), so the first
          // single-message row and every top-of-list assertion stay put.
          bigBodyMessage({ uid: 9503, owner, day: 44 }),
          // The authenticated sender, day 45: still under the attachment (54)
          // and tracker (55) fixtures, so nothing above it moves.
          threadMessage({
            uid: 9504, owner, from: 'Verified Sender <news@verified.mock.test>',
            subject: SENDER_AUTH_SUBJECT, body: SENDER_AUTH_BODY,
            messageId: `sender-auth@${owner}`, day: 45, authResults: SENDER_AUTH_RESULTS,
          }),
        ]);
      }

      append(sentBox, [
        threadMessage({
          uid: 9, owner, from: owner, subject: `Re: ${FRAGMENTED_SUBJECT}`,
          body: 'Fragmented body two.', messageId: frag(1),
          inReplyTo: frag(0), references: [frag(0)], day: 66,
        }),
        threadMessage({
          uid: 10, owner, from: owner, subject: `Re: ${FRAGMENTED_SUBJECT}`,
          body: 'Fragmented body four.', messageId: frag(3),
          // Truncated: the parent alone, dropping frag-0 and frag-1.
          inReplyTo: frag(2), references: [frag(2)], day: 68,
        }),
      ]);
    }
  }

  // Same UID as the INBOX's HTML message, different folder — see
  // HTML_COLLISION_SUBJECT. mailbox() puts the HTML message at uidStart+count.
  if (htmlQuoted) {
    append(sentBox, [htmlMarkerMessage({
      uid: inboxUidStart + inbox,
      owner,
      // Sent, so From is the account's own address (see `sentByOwner` above)
      // — a foreign address here used to leak into send-as mining.
      from: `Collision Sender <${owner}>`,
      subject: HTML_COLLISION_SUBJECT,
      marker: HTML_COLLISION_MARKER,
      day: 64,
    })]);
  }

  const mailboxes = [
    inboxBox,
    sentBox,
    // connected-bulk-delete-everywhere.test.js permanently consumes account 2's
    // copy of this folder (archives, deletes-from-server, and purges its 3
    // messages) — don't assume account 2's Archive still holds 3 seeded
    // messages in a spec that runs after it alphabetically.
    mailbox('Archive', archiveCount, { owner, attrs: ['\\HasNoChildren', '\\Archive'], subjectPrefix: archiveSubjectPrefix }),
    mailbox('Drafts', 0, { owner, attrs: ['\\HasNoChildren', '\\Drafts'] }),
    mailbox('Trash', 0, { owner, attrs: ['\\HasNoChildren', '\\Trash'] }),
  ];

  // Empty by design: search-orchestration E2E deletes this known mailbox after
  // the app has cached LIST, proving one vanished folder cannot erase another
  // folder's successful results. Keep it before the backup fixture below.
  if (searchMailbox) {
    mailboxes.push(mailbox(searchMailbox.name, searchMailbox.count || 0, {
      owner, attrs: ['\\HasNoChildren'], subjectPrefix: searchMailbox.subjectPrefix || 'Search fixture',
    }));
  }

  // Must stay LAST in this array: the mock IMAP server's LIST command
  // returns mailboxes in this exact array order (src-mock-imap/src/
  // commands.rs's do_list), and connected-storage-matrix.test.js relies on
  // that to scope a real backup_run_account call to just this folder via
  // skipFolders — skipping every folder ahead of it in the list.
  if (extraMailbox) {
    // `uidStart` keeps this folder's uids out of every other folder's range.
    // Faults are per-ACCOUNT with no mailbox scoping, so a fault aimed at a
    // message here would otherwise also match the same uid in INBOX or Sent.
    mailboxes.push(mailbox(extraMailbox.name, extraMailbox.count, {
      owner, attrs: ['\\HasNoChildren'], subjectPrefix: extraMailbox.subjectPrefix,
      uidStart: extraMailbox.uidStart || 1,
    }));
    if (extraMailbox.pgpUid) append(mailboxes[mailboxes.length - 1], [pgpMessage({ uid: extraMailbox.pgpUid, to: owner })]);
  }

  // After extraMailbox on purpose. The LAST-in-the-array rule above is
  // load-bearing only for the accounts a skipFolders spec counts through
  // (yoda, vader); appending here would shift their indices. So only an
  // account with no skipFolders spec may carry these — luke.
  //
  // Names hold the hierarchy delimiter, which is all a nested folder is over
  // the wire: the server LISTs one flat set and the delimiter says where the
  // levels fall.
  for (const name of nestedMailboxes || []) {
    mailboxes.push(mailbox(name, 1, {
      owner, attrs: ['\\HasNoChildren'], subjectPrefix: `Nested ${name}`,
      uidStart: 9401 + (nestedMailboxes.indexOf(name) * 10),
    }));
  }

  // Disposable fixture for "Archive, Back up & Delete": connected-archive-backup-delete
  // permanently removes these messages from the server. After the nested folders for the
  // same reason they sit after extraMailbox: only an account no skipFolders spec counts
  // through (luke) may carry it. `uidStart` keeps its uids clear of every other folder.
  if (backupDeleteMailbox) {
    mailboxes.push(mailbox(backupDeleteMailbox.name, backupDeleteMailbox.count, {
      owner, attrs: ['\\HasNoChildren'], subjectPrefix: backupDeleteMailbox.subjectPrefix,
      uidStart: backupDeleteMailbox.uidStart,
    }));
  }

  // Disposable folders for the Archive & delete JOBS (connected-abd). Each run
  // removes its messages from the server (they end in Trash), so nothing else may
  // read these folders. Same placement rule as the backup fixture above: after the
  // folders the skipFolders specs count through, on luke only.
  for (const box of abdMailboxes || []) {
    mailboxes.push(mailbox(box.name, box.count, {
      owner, attrs: ['\\HasNoChildren'], subjectPrefix: box.subjectPrefix, uidStart: box.uidStart,
    }));
  }

  // Blitz surfaces fixture (connected-blitz-surfaces, connected-blitz-preview).
  // Last for the same reason as the folders above: only luke carries it, and no
  // skipFolders spec counts through luke. Its uids (9801 to 9905) are clear of
  // every other folder's range.
  if (blitz) mailboxes.push(blitzMailbox({ owner, uidStart: blitz.uidStart }));

  // Every account's SMTP listener refuses the same one address, so a spec asks
  // for a failing send by typing it — see SEND_REFUSED_TO.
  return { state: { mailboxes }, faults, smtp: { refuse_recipient: `@${SMTP_REFUSED_DOMAIN}` } };
}
// ── Blitz surfaces fixture ──────────────────────────────────────────────────
// One folder on luke: a three-message thread, a 100-message chat (one
// correspondent, one topic) whose newest message carries a long attachment
// name, and a tall plain mail. Every body is HTML, so every surface has
// something to draw.
export const BLITZ_FOLDER = 'Blitz';
export const BLITZ_UID_START = 9801;
export const BLITZ_THREAD_SUBJECT = 'Blitz thread check';
export const BLITZ_CHAT_SUBJECT = 'Blitz chat check';
export const BLITZ_CHAT_NAME = 'Blitz Chat';
export const BLITZ_CHAT_COUNT = 100;
export const BLITZ_TALL_SUBJECT = 'Blitz tall check';
export const BLITZ_LONG_ATTACHMENT_NAME = 'quarterly-board-review-final-version-with-all-the-appendices-and-the-signed-addendum-v12-FINAL-reviewed.txt';

// A phishing-shaped block link first (link safety must fire on click), a
// fixed 600 px table, an inline data: PNG and enough text for two tiles.
// `extra` more paragraphs: the Cleanup preview's fixture must be taller than the preview's 2000 px cap.
function blitzHtmlBody(n, extra = 0) {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  return `<a href="${PHISH_LINK_HREF}" style="display:block;height:40px;line-height:40px">${PHISH_LINK_TEXT}</a>`
    + `<h2 style="color:#e6375a">Blitz message ${n}</h2>`
    + `<table width="600" style="width:600px;border:1px solid #ccc"><tr><td style="padding:8px">Cell ${n}</td><td><img src="data:image/png;base64,${png}" width="40" height="40" alt=""></td></tr></table>`
    + Array.from({ length: 18 + extra }, (_, i) => `<p>Paragraph ${i + 1} of message ${n}, long enough to wrap at a narrow width in a chat bubble.</p>`).join('');
}

function blitzRaw({ uid, from, to, subject, refs, body, attachName = null }) {
  // The day offset is the uid's place in the folder: stamp(uid) would date every message in 2052.
  const { header } = stamp(uid - BLITZ_UID_START);
  const head = [
    `From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Date: ${header}`,
    `Message-ID: <blitz-${uid}@mock.test>`,
    // The last ten ids, as clients truncate: a 100-id header is one 2 000-character line.
    ...(refs.length ? [`In-Reply-To: ${refs.at(-1)}`, `References: ${refs.slice(-10).join(' ')}`] : []),
    'MIME-Version: 1.0',
  ];
  if (!attachName) return [...head, 'Content-Type: text/html; charset=UTF-8', '', body, ''].join('\n');
  const b = 'mvblitzmixed';
  return [
    ...head, `Content-Type: multipart/mixed; boundary="${b}"`, '',
    `--${b}`, 'Content-Type: text/html; charset=UTF-8', '', body, '',
    `--${b}`, `Content-Type: text/plain; name="${attachName}"`, `Content-Disposition: attachment; filename="${attachName}"`,
    'Content-Transfer-Encoding: base64', '', Buffer.from('Blitz attachment body').toString('base64'), '',
    `--${b}--`, '',
  ].join('\n');
}

export function blitzMailbox({ owner, uidStart = BLITZ_UID_START }) {
  const messages = [];
  const push = (uid, raw) => { const { internalDate } = stamp(uid - BLITZ_UID_START); messages.push({ uid, flags: ['\\Seen'], internal_date: internalDate, modseq: uid, raw }); };
  let uid = uidStart;
  const threadRefs = [];
  for (let i = 0; i < 3; i++, uid++) {
    push(uid, blitzRaw({ uid, from: `Thread Sender <thread${i}@example.com>`, to: owner, subject: i ? `Re: ${BLITZ_THREAD_SUBJECT}` : BLITZ_THREAD_SUBJECT, refs: [...threadRefs], body: blitzHtmlBody(uid, i === 0 ? 70 : 0) }));
    threadRefs.push(`<blitz-${uid}@mock.test>`);
  }
  const chatRefs = [];
  for (let i = 0; i < BLITZ_CHAT_COUNT; i++, uid++) {
    const last = i === BLITZ_CHAT_COUNT - 1;
    push(uid, blitzRaw({ uid, from: `${BLITZ_CHAT_NAME} <blitz-chat@mock.test>`, to: owner, subject: i ? `Re: ${BLITZ_CHAT_SUBJECT}` : BLITZ_CHAT_SUBJECT, refs: [...chatRefs], body: blitzHtmlBody(uid), attachName: last ? BLITZ_LONG_ATTACHMENT_NAME : null }));
    chatRefs.push(`<blitz-${uid}@mock.test>`);
  }
  // About 20 000 CSS px: taller than the export area wall at scale 2 (820 x 2 wide).
  push(uid, blitzRaw({ uid, from: 'Tall Sender <tall@example.com>', to: owner, subject: BLITZ_TALL_SUBJECT, refs: [], body: Array.from({ length: 1000 }, (_, i) => `<p>Tall line ${i}</p>`).join('') }));
  const maxUid = uid;
  return { name: BLITZ_FOLDER, attrs: ['\\HasNoChildren'], uid_validity: 1, uid_next: maxUid + 1, highest_modseq: maxUid + 1, messages };
}

/**
 * Stall every occurrence of one IMAP command by `ms`.
 *
 * Faults are scoped to a server, and a server is one account — the mock's
 * Trigger is OnCommand / OnNthCommand / OnConnect with no per-mailbox scoping
 * (src-mock-imap/src/scenario.rs). Anything slowed here is slowed for every
 * spec that touches the account, so put a fault on a DEDICATED account rather
 * than on one the rest of the suite shares.
 */
export function slowCommand(command, ms) {
  return {
    trigger: { OnCommand: command.toUpperCase() },
    action: { Delay: { secs: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 } },
  };
}

/** Stall command occurrences whose arguments contain `needle`. An APPEND is also matched on the
 *  message it uploads, and a FETCH of one message's whole body on that message's Subject. */
export function slowCommandWith(command, needle, ms) {
  return {
    trigger: { OnCommandWith: [command.toUpperCase(), needle.toUpperCase()] },
    action: { Delay: { secs: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 } },
  };
}

/**
 * The Subject marker of a delivery that first drops every connection parked in
 * IDLE on its server, without a word: the network blip as the daemon's watcher
 * sees it. The message then lands while nobody listens, so only a sync on
 * reconnect can find it (`Action::DropIdlers`, src-mock-imap/src/scenario.rs).
 */
export const DROP_IDLERS_MARKER = 'Arrived while IDLE was down';

/** The fault behind DROP_IDLERS_MARKER, matched on the APPENDed message. */
export function dropIdlersOnAppendOf(needle = DROP_IDLERS_MARKER) {
  return { trigger: { OnCommandWith: ['APPEND', needle.toUpperCase()] }, action: 'DropIdlers' };
}

/** Drop only the nth matching command, leaving its next attempt to succeed. */
export function dropNthCommandWith(command, needle, n = 1) {
  return {
    trigger: { OnNthCommandWith: [command.toUpperCase(), needle.toUpperCase(), n] },
    action: 'DropConnection',
  };
}

/**
 * Slow every FETCH by `ms`. Used to hold a large mailbox in its partially
 * loaded state long enough for a spec to observe it — a loopback mock answers
 * faster than the UI can be sampled otherwise.
 */
export function slowFetch(ms) {
  return slowCommand('FETCH', ms);
}

/**
 * The FETCH that reads ONE message's body: `UID FETCH <uid> (UID FLAGS ENVELOPE
 * INTERNALDATE BODY.PEEK[])` (src-core/src/imap/mod.rs).
 *
 * Faults are per-account with no mailbox scoping, but this one matches on the
 * command's arguments, so it lands on a single message instead of the whole
 * account: header pages ask for `BODY.PEEK[HEADER.FIELDS (…)]` and every other
 * message asks under its own uid. That is what makes body-fetch coverage
 * affordable on an account other specs already use.
 */
export function bodyFetchOfUid(uid) {
  return { OnCommandWith: ['FETCH', `${uid} (UID FLAGS ENVELOPE INTERNALDATE BODY.PEEK[])`] };
}

/**
 * The cheap probe that follows an empty body fetch: `UID FETCH <uid> (UID)`.
 *
 * The closing paren is what keeps this off the header pages — a delta sync
 * asks `UID FETCH 901:908 (UID FLAGS BODY.PEEK[HEADER.FIELDS …])`, which
 * contains `908 (UID` but never `908 (UID)`.
 */
export function uidProbeOfUid(uid) {
  return { OnCommandWith: ['FETCH', `${uid} (UID)`] };
}

/**
 * One message the server refuses to hand over AT ALL — body fetch and probe
 * alike, the shape Gmail produced in production on 2026-08-24.
 *
 * Distinct from `unreadableBody`, where only the body is refused and the probe
 * still finds the uid. Both refusals arrive as an empty stream with no error
 * (async-imap drops the tagged response without reading its status), so this
 * is the case that used to be reported as a deleted message.
 */
export function unreachableMessage(uid) {
  const refuse = { Respond: ['NO', 'Server cannot read that message'] };
  return [
    { trigger: bodyFetchOfUid(uid), action: refuse },
    { trigger: uidProbeOfUid(uid), action: refuse },
  ];
}

/**
 * One message the header page lists but the server no longer holds: every
 * fetch of that uid answers `OK` with no rows, which is what a real server
 * does for a uid that is not in the mailbox.
 *
 * The production shape after a message is deleted from another client — the
 * row survives in the list and in the header sidecar, and every click on it
 * fails. Distinct from `unreachableMessage`: a tagged OK is the server
 * *proving* absence, and only that may prune the row.
 */
export function vanishedMessage(uid) {
  const empty = { Respond: ['OK', 'FETCH completed'] };
  return [
    { trigger: bodyFetchOfUid(uid), action: empty },
    { trigger: uidProbeOfUid(uid), action: empty },
  ];
}

/**
 * One message whose body fetch ALWAYS dies with the socket — the retry on a
 * fresh connection cannot save it, so the viewer has to name the failure.
 *
 * Permanent on purpose. An ordinal fault ("dies once, then works") is global to
 * the whole run — one mock server per account, alive across every spec file —
 * and is spent by whoever fetches first: AccountPipeline caches every body in an
 * opened mailbox and re-queues failures on a 3s backoff, and any spec that
 * sweeps the account (archive, backup) drains the rest. Only a permanent fault
 * is observable from a spec.
 */
export function bodyFetchDropsAlways(uid) {
  return [{ trigger: bodyFetchOfUid(uid), action: 'DropConnection' }];
}

/**
 * Stall one message's body fetch by `ms`; the fetch then succeeds. Scoped to the
 * uid, so keep the uid inside a folder only the spec that wants the pause reads
 * (connected-abd holds a job mid-download this way long enough to minimize it).
 *
 * Two triggers, because two readers ask differently: the app's pipeline sends
 * `(UID FLAGS ENVELOPE INTERNALDATE BODY.PEEK[])`, and the Archive & delete job
 * (`imap::abd_cmds::fetch_raw`) sends `(UID FLAGS INTERNALDATE BODY.PEEK[])`.
 */
export function slowBodyFetch(uid, ms) {
  const action = { Delay: { secs: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 } };
  return [
    { trigger: bodyFetchOfUid(uid), action },
    { trigger: { OnCommandWith: ['FETCH', `${uid} (UID FLAGS INTERNALDATE BODY.PEEK[])`] }, action },
  ];
}

/** Stall one message's body fetch by `ms`, then fail it with a tagged NO. */
export function unreadableBody(uid, ms) {
  return [
    { trigger: bodyFetchOfUid(uid), action: { Delay: { secs: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 } } },
    { trigger: bodyFetchOfUid(uid), action: { Respond: ['NO', 'Server cannot read that message'] } },
  ];
}

/**
 * The address the mock SMTP server refuses, and the domain it matches on.
 *
 * The harness used to fail every send by accident — `smtpPort` pointed at the
 * IMAP mock, so nothing could speak SMTP. Now it can, and a spec that needs a
 * FAILING send has to say so: address the message here and RCPT TO is answered
 * `550`. Everything else is delivered (and dropped — the mock files nothing,
 * because the app APPENDs its own Sent copy over IMAP once the send returns).
 *
 * Recipient-scoped rather than a server switch on purpose: one mock server
 * serves the whole run, so a per-run flag could not be flipped by one spec
 * (see reference: a fixture flag is per RUN, not per spec). The address a spec
 * types is its own.
 */
export const SMTP_REFUSED_DOMAIN = 'refused.test';
export const SEND_REFUSED_TO = `bounce@${SMTP_REFUSED_DOMAIN}`;

/**
 * A Subject token whose Sent APPEND the mock stalls 40 s before storing it
 * (luke's faults in wdio.conf.js). The daemon gives up on the APPEND after
 * 20 s, the mock files the message at 40 s anyway (a slow server that kept
 * what the client timed out on), and the completion event arrives after the
 * 30 s the compose listener used to wait. Matched on the uploaded message
 * itself, so only a message a spec titles with it pays the delay. Keep it
 * short and ASCII: a folded Subject line would split it.
 */
export const SLOW_APPEND_MARKER = 'slow-sent-append';

/**
 * Snapshot a mailbox on a mock server, and hand back the undo.
 *
 * A send that SUCCEEDS is APPENDed to the account's Sent folder by the app, and
 * that copy outlives the spec file: one mock server serves the whole run, and
 * `resetAppState` wipes the app's data dir, never the server's mailboxes. The
 * next spec then opens a fixture with an extra message in it — which is how
 * `connected-unified-archive-thread` first went red on a conversation another
 * spec had replied into.
 *
 * So a spec that lets a send land calls this in `before` and awaits the
 * returned function in `after`. It removes every message added since, straight
 * over IMAP, and leaves the fixture as the run started with it.
 *
 * @returns {Promise<() => Promise<void>>} restore
 */
export async function trackMailbox({ host, port }, mailbox) {
  const connect = async () => {
    const client = new ImapFlow({
      host, port, secure: false,
      auth: { user: 'e2e-harness', pass: MOCK_PASSWORD },
      logger: false,
    });
    await client.connect();
    return client;
  };

  const client = await connect();
  // UIDNEXT is the watermark: everything the run appends lands at or above it.
  const { uidNext } = await client.mailboxOpen(mailbox);
  await client.logout();

  return async function restore() {
    const c = await connect();
    try {
      await c.mailboxOpen(mailbox);
      // '*' means the highest existing UID. With no additions it is below
      // uidNext, and IMAP reverses the range, including an original fixture.
      await c.messageDelete(`${uidNext}:4294967295`, { uid: true });
    } finally {
      await c.logout();
    }
  };
}

// ── Account seeding ─────────────────────────────────────────────────────────

/** Where the app and daemon put their data under a given HOME (on Windows,
 *  under the USERPROFILE whose LOCALAPPDATA wdio.conf.js points inside it). */
export function appDataDir(home, platform = process.platform) {
  if (platform === 'win32') return join(home, 'AppData', 'Local', 'com.mailvault.app');
  return platform === 'darwin'
    ? join(home, 'Library/Application Support/com.mailvault.app')
    : join(home, '.local/share/com.mailvault.app');
}

/** Maildir's info separator as the app writes it on this OS: `;` on Windows
 *  (a colon there marks an NTFS stream), `:` elsewhere. Mirrors
 *  src-core/src/maildir.rs `INFO_SEP`/`INFO_PREFIX`; the app reads both. */
export const INFO_SEP = process.platform === 'win32' ? ';' : ':';
export const INFO_PREFIX = `${INFO_SEP}2,`;

/**
 * Account blob in the shape `db.saveAccount` persists — the credentials file and
 * accounts.json are exactly what the app would have written itself.
 */
export function mockAccount({ id, email, port, smtpPort, name }) {
  return {
    id,
    name: name || email,
    email,
    password: MOCK_PASSWORD,
    imapHost: '127.0.0.1',
    imapPort: port,
    imapSecure: false,
    smtpHost: '127.0.0.1',
    smtpPort,
    smtpSecure: false,
    authType: 'password',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

/** UID of the message `seedLegacyVault` plants. High enough that no mock
 *  mailbox issues it, so the row list is unaffected and only the file matters. */
export const LEGACY_EML_UID = 990001;

/** The name that message carries before the sweep, and after it. */
export const LEGACY_EML_NAME = `${LEGACY_EML_UID}${INFO_PREFIX}AS`;

/**
 * A vault as 2.5.0 through 2.13.1 left it: the version marker already says
 * migrated, and the messages stored after that rename carry no `.eml` suffix
 * because the writer never got the change (discussion #13).
 *
 * Must be planted BEFORE the app launches — the sweep runs once at startup.
 */
export function seedLegacyVault(home, accountId) {
  const maildir = join(appDataDir(home), 'Maildir');
  const cur = join(maildir, accountId, 'INBOX', 'cur');
  mkdirSync(cur, { recursive: true });
  writeFileSync(join(maildir, '.maildir_version'), '2');
  writeFileSync(join(cur, LEGACY_EML_NAME),
    'From: Legacy <legacy@mock.test>\r\n'
    + 'To: luke@mock.test\r\n'
    + 'Subject: Stored before the extension\r\n'
    + 'Date: Mon, 01 Sep 2026 10:00:00 +0000\r\n'
    + 'Message-ID: <legacy-eml@mock.test>\r\n'
    + '\r\n'
    + 'This message was archived by a build that forgot the suffix.\r\n');
  return cur;
}

/** Uids of the messages `seedLegacyCustody` records; above every mock uid. */
export const LEGACY_CUSTODY_UID = 990002;
export const LEGACY_NESTED_UID = 990003;
/** Every custody field the pre-store writers produced, in one entry. */
export const LEGACY_CUSTODY_ENTRY = {
  uid: LEGACY_CUSTODY_UID,
  subject: 'Recorded by the JSON index',
  from: { address: 'legacy@mock.test', name: 'Legacy' },
  to: [{ address: 'luke@mock.test', name: null }],
  date: 'Mon, 01 Sep 2026 10:00:00 +0000',
  flags: [],
  has_attachments: false,
  message_id: '<legacy-custody@mock.test>',
  in_reply_to: null,
  references: null,
  snippet: 'kept',
  source: 'local',
  serverDeleted: true,
  _external_copy_failed: false,
};
export const LEGACY_NESTED_ENTRY = {
  uid: LEGACY_NESTED_UID,
  subject: 'Nested folder entry',
  source: 'local_sent',
  serverAbsent: true,
  serverAbsentAt: '2026-09-10T00:00:00Z',
  flags: ['\\Seen'],
};
export const CORRUPT_CUSTODY_BYTES = 'this is not a database, and it must not be deleted';
export const LEGACY_HEADER_UID = 990021;
export const LEGACY_HEADER_MAILBOX = 'Legacy Cache';
export const LEGACY_HEADER = {
  uid: LEGACY_HEADER_UID,
  subject: 'Imported header cache row',
  from: { address: 'cached@mock.test', name: 'Cached' },
  to: [{ address: 'luke@mock.test', name: null }],
  date: 'Sat, 19 Sep 2026 10:00:00 +0000',
  flags: [],
  messageId: '<legacy-header-cache@mock.test>',
};

/**
 * A vault as every build before the custody store left it: the per-mailbox
 * `local-index.json` (a bare array, nested by raw mailbox path) and the
 * `archived_headers.json` cache, plus the vault file the INBOX entry is about.
 * Planted BEFORE the app launches: the import runs once, during setup.
 */
export function seedLegacyCustody(home, accountId) {
  const data = appDataDir(home);
  const inbox = join(data, 'maildir', accountId, 'INBOX');
  const cur = join(data, 'Maildir', accountId, 'INBOX', 'cur');
  mkdirSync(cur, { recursive: true });
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, 'local-index.json'), JSON.stringify([LEGACY_CUSTODY_ENTRY]));
  writeFileSync(join(data, 'Maildir', accountId, 'INBOX', 'archived_headers.json'), JSON.stringify({ uid_count: 1, emails: [] }));
  const nested = join(data, 'maildir', accountId, 'Projects', '2026');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'local-index.json'), JSON.stringify([LEGACY_NESTED_ENTRY]));
  writeFileSync(join(cur, `${LEGACY_CUSTODY_UID}${INFO_PREFIX}A.eml`),
    'From: Legacy <legacy@mock.test>\r\nTo: luke@mock.test\r\nSubject: Recorded by the JSON index\r\n'
    + 'Date: Mon, 01 Sep 2026 10:00:00 +0000\r\nMessage-ID: <legacy-custody@mock.test>\r\n\r\n'
    + 'A message the old index vouched for.\r\n');

  const mailboxDir = join(data, 'mailboxes', accountId);
  mkdirSync(mailboxDir, { recursive: true });
  writeFileSync(join(mailboxDir, 'mailboxes.json'), JSON.stringify({
    mailboxes: [
      { path: 'INBOX', name: 'Inbox', children: [] },
      { path: LEGACY_HEADER_MAILBOX, name: LEGACY_HEADER_MAILBOX, children: [] },
    ],
    fetchedAt: 123,
  }));
  const cacheBase = `${accountId.replace(/[^a-z0-9]/gi, '_')}_${LEGACY_HEADER_MAILBOX.replace(/[^a-z0-9]/gi, '_')}`;
  const cacheDir = join(data, 'email_cache', cacheBase);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, '_meta.json'), JSON.stringify({ totalEmails: 1, uidValidity: 77, lastSynced: 123 }));
  writeFileSync(join(cacheDir, `${LEGACY_HEADER_UID}.json`), JSON.stringify(LEGACY_HEADER));
}

/** A custody store no build can read. Planted BEFORE the app launches. */
export function seedCorruptCustody(home) {
  const dir = join(appDataDir(home), 'custody');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'custody.db'), CORRUPT_CUSTODY_BYTES);
}

/** Subject/body/token for `seedAttachmentSearchMessage` — see its doc comment. */
export const ATTACHMENT_SEARCH_UID = 990010;
export const ATTACHMENT_SEARCH_SUBJECT = 'Attachment search fixture';
export const ATTACHMENT_SEARCH_BODY = 'Nothing notable in this body.';
export const ATTACHMENT_SEARCH_TOKEN = 'ZEBRACORN';
export const ATTACHMENT_SEARCH_FILENAME = 'notes.txt';

/**
 * A message whose ONLY text-attachment body contains `ATTACHMENT_SEARCH_TOKEN`
 * — never the subject or body — so a search hit proves the attachment column
 * matched (spec 8, phase 3). Mirrors `seedLegacyVault`'s shape: written
 * straight into the account's Maildir `cur/`, planted BEFORE the app launches.
 *
 * The search-index sweep (`reconcile_mailbox` in src-core) lists `cur/`
 * directly off disk — it does not go through custody or the local-index JSON
 * files `seedLegacyCustody` restores — so a plain, correctly-named `.eml` is
 * enough for it to discover, parse and index this message's attachment.
 */
export function seedAttachmentSearchMessage(home, accountId) {
  const cur = join(appDataDir(home), 'Maildir', accountId, 'INBOX', 'cur');
  mkdirSync(cur, { recursive: true });
  const boundary = 'MockMvAttachSearchBoundary';
  const raw = [
    'From: Fixture Sender <fixture@mock.test>',
    'To: luke@mock.test',
    `Subject: ${ATTACHMENT_SEARCH_SUBJECT}`,
    'Date: Mon, 01 Sep 2026 10:00:00 +0000',
    `Message-ID: <attachment-search-${ATTACHMENT_SEARCH_UID}@mock.test>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    ATTACHMENT_SEARCH_BODY,
    '',
    `--${boundary}`,
    `Content-Type: text/plain; name="${ATTACHMENT_SEARCH_FILENAME}"`,
    `Content-Disposition: attachment; filename="${ATTACHMENT_SEARCH_FILENAME}"`,
    '',
    `The word ${ATTACHMENT_SEARCH_TOKEN} only lives inside this attachment.`,
    '',
    `--${boundary}--`,
    '',
  ].join('\r\n');
  writeFileSync(join(cur, `${ATTACHMENT_SEARCH_UID}${INFO_PREFIX}S.eml`), raw);
}

/** A folder no mock server lists, so no mailbox load, repair or custody pass touches the seeds. */
export const INDEX_SEED_FOLDER = 'IndexSeed';

/**
 * `count` small messages straight into the account's vault before boot, so the
 * daemon's first index pass has a real backlog (spec 2026-09-14 §5.6, §5.7).
 * With MAILVAULT_E2E_INDEX_BATCH_PAUSE_MS the pass pauses after every 500.
 */
export function seedIndexBacklog(home, accountId, count) {
  const cur = join(appDataDir(home), 'Maildir', accountId, INDEX_SEED_FOLDER, 'cur');
  mkdirSync(cur, { recursive: true });
  for (let uid = 1; uid <= count; uid++) {
    writeFileSync(join(cur, `${uid}${INFO_PREFIX}S.eml`), [
      'From: Seed Sender <seed@mock.test>',
      'To: luke@mock.test',
      `Subject: Index seed ${uid}`,
      'Date: Mon, 01 Sep 2026 10:00:00 +0000',
      `Message-ID: <index-seed-${uid}@mock.test>`,
      '',
      `Seeded body ${uid}.`,
      '',
    ].join('\r\n'));
  }
}

/** A derived index that must be rebuilt during daemon startup, plus mail whose
 * indexed `matchedIn` marker proves the result came from FTS after recovery. */
export function seedDamagedSearchIndex(home, accountId) {
  const data = appDataDir(home);
  const indexDir = join(data, 'search_index');
  mkdirSync(indexDir, { recursive: true });
  const indexPath = join(indexDir, 'index.db');
  rmSync(indexPath, { force: true });
  const db = new DatabaseSync(indexPath);
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('schema_version', '99');
  db.close();
  const cur = join(data, 'Maildir', accountId, 'IndexRecovery', 'cur');
  mkdirSync(cur, { recursive: true });
  writeFileSync(join(cur, `990099${INFO_PREFIX}S.eml`), [
    'From: Recovery Fixture <recovery@mock.test>',
    'To: luke@mock.test',
    'Subject: Search recovery fixture',
    'Date: Mon, 01 Sep 2026 10:00:00 +0000',
    'Message-ID: <search-recovery@mock.test>',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'The vault recovery token is ZEBRARECOVERYTOKEN.',
    '',
  ].join('\r\n'));
  const custodyDir = join(data, 'custody');
  mkdirSync(custodyDir, { recursive: true });
  writeFileSync(join(custodyDir, 'search-recovery-sentinel.bin'), 'custody remains untouched');
}

export const MOCK_PASSWORD = 'mock-password';

/**
 * Seed accounts into an isolated app home so the app boots already connected.
 *
 * `home` is the HOME the app runs under, which is what `app_data_dir()` and the
 * daemon's `get_data_dir()` both derive from — writing here keeps the real
 * Maildir and the real keychain untouched.
 *
 * @returns {string} path to pass as MAILVAULT_TEST_CREDENTIALS
 */
export function seedAccounts(home, accounts) {
  const dataDir = appDataDir(home);

  mkdirSync(join(dataDir, 'Maildir'), { recursive: true });

  // Keychain replacement: { accountId: JSON.stringify(account) }
  const credentialsPath = join(dataDir, 'test-credentials.json');
  const credentials = Object.fromEntries(accounts.map((a) => [a.id, JSON.stringify(a)]));
  writeFileSync(credentialsPath, JSON.stringify(credentials));

  // accounts.json metadata — same secrets-stripped copy saveAccount writes.
  const metadata = accounts.map(({ password, ...rest }) => rest);
  writeFileSync(join(dataDir, 'accounts.json'), JSON.stringify(metadata, null, 2));

  return credentialsPath;
}

/**
 * Wipe the app's data dir and re-seed the same accounts.
 *
 * Specs share one HOME, and the app persists the last active account, the last
 * mailbox, and its header cache there — so whichever account a spec switched to
 * became the next spec's startup state. Resetting before each session keeps
 * specs independent of the order they run in.
 */
export function resetAppState(home, accounts) {
  stopDaemon(home);
  // `maxRetries` covers what the daemon wait cannot: the app's own process can
  // still be flushing a write when this runs, and rmSync throws ENOTEMPTY on a
  // directory that repopulates under its walk. Without it, the throw lands in
  // `beforeSession`, the spec dies before it ever launches the app — and,
  // because a spec that never launched leaves no daemon behind, the NEXT spec
  // resets cleanly and passes. That is what a suite failing on every OTHER
  // spec file is telling you.
  //
  // Windows: a file the killed daemon or app held (app.db, custody.db) stays
  // undeletable for a moment after the process is reported gone, and rmSync's
  // own retries give up on it at once with EPERM. Wait it out here.
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(appDataDir(home), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      break;
    } catch (e) {
      if (process.platform !== 'win32' || attempt >= 50) throw e;
      sleepSync(200);
    }
  }
  return seedAccounts(home, accounts);
}

/**
 * Stop the daemon this HOME's app started.
 *
 * The daemon outlives the app, so without this it survives into the next spec —
 * still syncing the previous spec's mailbox against a data dir that has just
 * been wiped, which starves the fresh app's own startup. Only ever kills the pid
 * recorded inside the isolated data dir.
 */
export function stopDaemon(home, { waitMs = 5000 } = {}) {
  let pid = null;
  try {
    pid = parseInt(readFileSync(join(appDataDir(home), 'daemon.pid'), 'utf-8').trim(), 10);
    if (!(pid > 0)) return null;
    process.kill(pid, 'SIGTERM');
  } catch {
    return null; // no daemon, or already gone
  }

  // SIGTERM only asks. Returning the moment it is sent leaves the daemon still
  // writing `logs/` and `daemon.lock` into the very directory `resetAppState`
  // is about to delete, so wait for the process to actually go. `process.kill`
  // with signal 0 throws once the pid is gone — that throw is the answer.
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return pid; // exited
    }
    sleepSync(50);
  }

  // Out of patience: a daemon that ignores SIGTERM would poison every
  // subsequent spec, which is worse than losing its shutdown flush.
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  sleepSync(100);
  return pid;
}

/**
 * Block the thread for `ms`.
 *
 * wdio's `beforeSession` is where this runs and these helpers are synchronous,
 * so there is no await to reach for. `Atomics.wait` on a throwaway
 * SharedArrayBuffer is the standard way to sleep without one.
 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
