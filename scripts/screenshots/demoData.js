/**
 * Demo mailbox for marketing screenshots.
 *
 * One fictional studio, three accounts, one consistent cast — every screenshot
 * in the README and on the website is shot against this data, so the whole set
 * reads as one mailbox instead of fifteen unrelated captures.
 *
 * Nothing here is real: no real people, no real companies, no address that
 * belongs to anyone. Feeds the same mock IMAP server the E2E suite uses
 * (`tests/e2e/mockImap.js` → `src-mock-imap`).
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const DEMO_DIR = join(import.meta.dirname, 'demo');

/**
 * Active demo catalog. Set by `demoScenarios()` before it builds anything.
 * Nothing here may live at module scope: a module-scope constant is computed at
 * import time, when no locale is known yet, and would freeze the English copy
 * no matter what the harness asked for.
 */
let DICT = {};

/** Set while the extractor runs, so `S` can report what it was asked for. */
let RECORD = null;

function loadDict(code) {
  if (!code || code === 'en') return {};
  const file = join(DEMO_DIR, `${code}.json`);
  if (!existsSync(file)) {
    console.warn(`[demo] no catalog for ${code} — falling back to English`);
    return {};
  }
  return JSON.parse(readFileSync(file, 'utf-8'));
}

/**
 * Translate one demo string. The key IS the English text (the `corpus.json`
 * convention), so a miss falls back to English rather than leaving a hole.
 *
 * Every translatable string in this file passes through one of five choke
 * points — `headers`, `textMessage`, `htmlMessage`, `messageWithAttachment`,
 * `newsletterHtml` — so this is the only place translation happens and nothing
 * can be forgotten at a call site.
 *
 * One rule holds it together: **the choke point translates the final string,
 * and nothing composes translated parts.** Translating `Re: ` and a subject
 * separately, then handing the result to `headers`, puts both the pieces and
 * the whole in the catalog — 27 near-duplicate `Re: X` keys beside the `Re: `
 * they were built from, each able to drift from the other.
 */
function S(english) {
  if (typeof english !== 'string' || !english) return english;
  if (RECORD) RECORD.add(english);
  return DICT[english] || english;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Newest message is `today - 0`; dates walk backwards from there. */
const TODAY = new Date();

/** Minutes east of UTC that `tz` observes at `ms`, from Intl's "GMT-04:00" ("GMT" alone is 0). */
function zoneOffset(tz, ms) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
    .formatToParts(ms).find((p) => p.type === 'timeZoneName').value;
  const [, sign, h, m] = /([+-])(\d\d):(\d\d)/.exec(name) || [];
  return sign ? (sign === '-' ? -1 : 1) * (Number(h) * 60 + Number(m)) : 0;
}

/**
 * A date `daysAgo` days back, at a fixed hour so a re-shoot of one screenshot
 * still matches the rest of the set. The instant is `hour:minute` UTC.
 *
 * `tz` writes the Date header on the sender's own clock: the same instant, so
 * every list and sort is unchanged, but with a real offset. `+0000` is what
 * Exchange stamps on everything, so compose's timezone suggestion ignores it
 * and needs a sender whose offset says something.
 */
function stamp(daysAgo, hour = 9, minute = 14, tz = null) {
  const d = new Date(TODAY);
  d.setDate(d.getDate() - daysAgo);
  const at = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute);
  // Taken at that date, not today: New York is -04:00 in summer and -05:00 in
  // winter, and a fixed -0400 in December reads as Halifax.
  const offset = tz ? zoneOffset(tz, at) : 0;
  const wall = new Date(at + offset * 60000); // read through the UTC getters
  const p2 = (n) => String(n).padStart(2, '0');
  const zone = `${offset < 0 ? '-' : '+'}${p2(Math.floor(Math.abs(offset) / 60))}${p2(Math.abs(offset) % 60)}`;
  return {
    internalDate: `${p2(d.getDate())}-${MONTHS[d.getMonth()]}-${d.getFullYear()} ${p2(hour)}:${p2(minute)}:00 +0000`,
    header: `${DOW[wall.getUTCDay()]}, ${p2(wall.getUTCDate())} ${MONTHS[wall.getUTCMonth()]} ${wall.getUTCFullYear()} `
      + `${p2(wall.getUTCHours())}:${p2(wall.getUTCMinutes())}:00 ${zone}`,
  };
}

// ── The cast ────────────────────────────────────────────────────────────────
// Fictional studios, foundries and suppliers. Cheeky names, professional mail.

const CAST = {
  ana: 'Ana Brandt <ana@sizzlemedia.co>',
  theo: 'Theo Lomas <theo@skewer.systems>',
  priya: 'Priya Raines <priya@tenderloin.type>',
  dario: 'Dario Vella <dario@rackandrind.com>',
  nell: 'Nell Okafor <nell@smokehouse.design>',
  marbled: 'Marbled Coffee Co. <orders@marbledcoffee.co>',
  cleaver: 'Cleaver Cloud <billing@cleavercloud.io>',
  meatpad: 'MeatPad <release@meatpad.app>',
  flank: 'Flank & Co <talent@flankandco.com>',
  charcuterie: 'Charcuterie Weekly <dispatch@charcuterieweekly.com>',
  marinade: 'The Marinade <weekly@themarinade.news>',
  brine: 'Brine & Board <bookings@brineandboard.com>',
  welldone: 'Well Done Legal <contracts@welldonelegal.com>',
  offal: 'Offal Good <hi@offalgood.fm>',
  mediumrare: 'Medium Rare Films <production@mediumrare.film>',
  grill: 'Grill Theory <hello@grilltheory.co>',
  ledger: "Butcher's Ledger <statements@butchersledger.co>",
  drygoods: 'Dry Goods Supply <dispatch@drygoodssupply.co>',
  // The interior designer fitting out the studio's new floor. Her mail lands in
  // all three accounts: the article on views that keep one sender out of the
  // inbox needs one address that every account hears from.
  isla: 'Isla Whitcombe <isla@oakandlinen.example>',
};

const OWNER = 'Rowan Marsh <rowan@primecut.studio>';

/**
 * Senders whose Date headers carry their own clock (see `stamp`). One is
 * enough: `premium-scheduled-send` addresses her, and compose suggests her
 * zone from her last email. Everyone else stays on `+0000`.
 */
const SENDER_TZ = { [CAST.priya]: 'America/New_York' };

// ── MIME builders ───────────────────────────────────────────────────────────

function headers({ from, to, subject, date, messageId, extra = [] }) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${S(subject)}`,
    `Date: ${date}`,
    `Message-ID: <${messageId}>`,
    ...extra,
    'MIME-Version: 1.0',
  ];
}

function textMessage({ uid, daysAgo, hour, minute, from, to, subject, body, seen = true, messageId, extra = [] }) {
  const { internalDate, header } = stamp(daysAgo, hour, minute, SENDER_TZ[from]);
  return {
    uid,
    flags: seen ? ['\\Seen'] : [],
    internal_date: internalDate,
    modseq: uid,
    raw: [
      ...headers({ from, to, subject, date: header, messageId: messageId || `demo-${uid}@primecut.studio`, extra }),
      'Content-Type: text/plain; charset=UTF-8',
      '',
      S(body),
      '',
    ].join('\n'),
  };
}

function htmlMessage({ uid, daysAgo, hour, minute, from, to, subject, text, html, seen = true, messageId, extra = [] }) {
  const { internalDate, header } = stamp(daysAgo, hour, minute, SENDER_TZ[from]);
  const boundary = 'PrimeCutAlt';
  return {
    uid,
    flags: seen ? ['\\Seen'] : [],
    internal_date: internalDate,
    modseq: uid,
    raw: [
      ...headers({ from, to, subject, date: header, messageId: messageId || `demo-html-${uid}@primecut.studio`, extra }),
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      S(text),
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      '',
      html,
      '',
      `--${boundary}--`,
      '',
    ].join('\n'),
  };
}

/** A message carrying one small PDF attachment, so the attachment chip shows. */
function messageWithAttachment({ uid, daysAgo, hour, from, to, subject, body, filename, seen = true }) {
  const { internalDate, header } = stamp(daysAgo, hour, undefined, SENDER_TZ[from]);
  const boundary = 'PrimeCutMixed';
  // Smallest valid-enough PDF: the viewer only needs a name, size and type.
  const pdf = Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n'
    + '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
    + '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\n'
    + 'trailer<</Root 1 0 R>>\n%%EOF\n',
  ).toString('base64');
  return {
    uid,
    flags: seen ? ['\\Seen'] : [],
    internal_date: internalDate,
    modseq: uid,
    raw: [
      ...headers({ from, to, subject, date: header, messageId: `demo-att-${uid}@primecut.studio` }),
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      '',
      S(body),
      '',
      `--${boundary}`,
      'Content-Type: application/pdf',
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${filename}"`,
      '',
      pdf.replace(/(.{76})/g, '$1\n'),
      '',
      `--${boundary}--`,
      '',
    ].join('\n'),
  };
}

// ── Shared HTML shell ───────────────────────────────────────────────────────
// Inline styles only — that is what real senders ship, and it exercises the
// app's dark-mode rewrite the same way a newsletter does.

function newsletterHtml({ brand, accent, kicker, title, paragraphs, cta }) {
  return [
    '<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;color:#1c1917;line-height:1.6;">',
    `<p style="margin:0 0 4px;font-size:12px;letter-spacing:.12em;text-transform:uppercase;color:${accent};font-weight:700;">${brand}</p>`,
    `<p style="margin:0 0 18px;font-size:13px;color:#78716c;">${S(kicker)}</p>`,
    `<h1 style="margin:0 0 16px;font-size:24px;line-height:1.25;font-weight:700;">${S(title)}</h1>`,
    ...paragraphs.map((p) => `<p style="margin:0 0 14px;font-size:15px;">${S(p)}</p>`),
    cta
      ? `<p style="margin:22px 0 0;"><a href="${cta.href}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600;font-size:14px;">${S(cta.label)}</a></p>`
      : '',
    '</div>',
  ].join('');
}

// ── The Rack & Rind campaign thread ─────────────────────────────────────────
// Runs across INBOX and Sent so threading, the chat view and the reply chain
// all have the same real conversation to show.

const THREAD_SUBJECT = 'Rack & Rind — launch campaign, round three';
const THREAD_ROOT = 'rr-launch-root@sizzlemedia.co';

function threadInbox(uidBase) {
  return [
    textMessage({
      uid: uidBase,
      daysAgo: 6, hour: 10, minute: 2,
      from: CAST.ana, to: OWNER,
      subject: THREAD_SUBJECT,
      messageId: THREAD_ROOT,
      // SPF+DKIM pass gives `message.verify_sender` (sender_check.rs) a
      // 'verified' status — the sender-verification badge (thread-view's
      // second DETAILS crop) renders nothing at all without it, since no
      // other fixture message carries an Authentication-Results header.
      extra: ['Authentication-Results: mx.primecut.studio; spf=pass smtp.mailfrom=ana@sizzlemedia.co; dkim=pass header.d=sizzlemedia.co; dmarc=pass header.from=sizzlemedia.co'],
      body: [
        'Rowan,',
        '',
        'Round three is attached to the shared board. The client loved the type,',
        'wants the hero image warmer, and asked — politely, but they asked —',
        'whether the smoke could look "less like a fire alarm".',
        '',
        'Can we get final artwork to Skewer by Thursday? They print Friday.',
        '',
        'Ana',
      ].join('\n'),
    }),
    textMessage({
      uid: uidBase + 1,
      daysAgo: 5, hour: 16, minute: 41,
      from: CAST.dario, to: OWNER,
      subject: `Re: ${THREAD_SUBJECT}`,
      messageId: 'rr-launch-client@rackandrind.com',
      extra: [`In-Reply-To: <${THREAD_ROOT}>`, `References: <${THREAD_ROOT}>`],
      body: [
        'Adding myself to this one.',
        '',
        'Warmer hero: yes. Smoke: yes. Everything else: do not touch it, it is',
        'the first version my co-founder has not tried to redesign in Keynote.',
        '',
        'Dario',
      ].join('\n'),
    }),
    textMessage({
      uid: uidBase + 2,
      daysAgo: 3, hour: 8, minute: 27,
      from: CAST.theo, to: OWNER,
      subject: `Re: ${THREAD_SUBJECT}`,
      messageId: 'rr-launch-print@skewer.systems',
      extra: [`In-Reply-To: <${THREAD_ROOT}>`, `References: <${THREAD_ROOT}>`],
      seen: false,
      body: [
        'Press slot is held for Friday 06:00. I need print-ready PDFs by Thursday',
        'noon or the slot goes to a company that makes garden furniture.',
        '',
        'Bleed 3mm, no spot varnish this time — the last batch stuck together.',
        '',
        'Theo',
      ].join('\n'),
    }),
  ];
}

function threadSent(uidBase) {
  return [
    textMessage({
      uid: uidBase,
      daysAgo: 5, hour: 11, minute: 18,
      from: OWNER, to: CAST.ana,
      subject: `Re: ${THREAD_SUBJECT}`,
      messageId: 'rr-launch-reply-1@primecut.studio',
      extra: [`In-Reply-To: <${THREAD_ROOT}>`, `References: <${THREAD_ROOT}>`],
      body: [
        'Ana,',
        '',
        'Warmer hero is a five minute job. The smoke stays — it is the campaign —',
        'but I will bring the density down about 20% so it reads as atmosphere',
        'rather than evacuation.',
        '',
        'Thursday works. You will have print-ready PDFs Wednesday evening.',
        '',
        'Rowan',
      ].join('\n'),
    }),
    textMessage({
      uid: uidBase + 1,
      daysAgo: 2, hour: 18, minute: 5,
      from: OWNER, to: CAST.theo,
      subject: `Re: ${THREAD_SUBJECT}`,
      messageId: 'rr-launch-reply-2@primecut.studio',
      extra: [`In-Reply-To: <${THREAD_ROOT}>`, `References: <${THREAD_ROOT}>`],
      body: [
        'Theo,',
        '',
        'PDFs are with you — 3mm bleed, no varnish, fonts outlined.',
        'Keep the slot, the garden furniture people can wait.',
        '',
        'Rowan',
      ].join('\n'),
    }),
  ];
}

// ── Hero messages ───────────────────────────────────────────────────────────
// The newest and most visible rows: what a visitor actually reads in a
// screenshot. Everything below the fold is filler from the same cast.

function heroMessages(startUid) {
  let uid = startUid;
  const next = () => uid++;
  const to = OWNER;

  return [
    htmlMessage({
      uid: next(), daysAgo: 0, hour: 8, minute: 12,
      from: CAST.meatpad, to, seen: false,
      subject: 'MeatPad 0.9 — code folding, themes, and no cloud',
      text: 'MeatPad 0.9 is out: real code folding, project-wide search, editable themes.',
      html: newsletterHtml({
        brand: 'MeatPad', accent: '#c2410c',
        kicker: 'Release notes · version 0.9',
        title: 'Fold it, search it, theme it',
        paragraphs: [
          'Code folding is now syntax-defined rather than indentation-guessed, so a collapsed region reopens exactly where you left it.',
          'Project-wide search and replace landed in the same panel: grouped matches, per-file preview, one confirm.',
          'Themes are editable token by token, with a live preview and no restart.',
        ],
        cta: { label: 'Read the full notes', href: 'https://meatpad.app/releases/0-9' },
      }),
    }),
    textMessage({
      uid: next(), daysAgo: 0, hour: 7, minute: 48,
      from: CAST.theo, to, seen: false,
      subject: 'Press slot Friday 06:00 — confirmed',
      body: [
        'Rowan,',
        '',
        'Slot confirmed, plates burn tonight. Two hundred posters, matte stock,',
        'delivered to the studio Monday before ten.',
        '',
        'If anything changes tell me before 22:00 — after that the press is booked',
        'by people who will not answer their phone.',
        '',
        'Theo',
      ].join('\n'),
    }),
    messageWithAttachment({
      uid: next(), daysAgo: 1, hour: 15,
      from: CAST.cleaver, to,
      subject: 'Invoice CC-2026-0413 — paid, no strings',
      filename: 'invoice-CC-2026-0413.pdf',
      body: [
        'Thanks — payment received for August.',
        '',
        'Plan: Studio, 3 seats, 240 GB object storage.',
        'Amount: EUR 48.00. Next charge: 14 September 2026.',
        '',
        'The invoice PDF is attached for your records.',
        '',
        'Cleaver Cloud Billing',
      ].join('\n'),
    }),
    textMessage({
      uid: next(), daysAgo: 1, hour: 11, minute: 33,
      from: CAST.priya, to, seen: false,
      subject: 'Brisket Sans — licence renews 4 September',
      body: [
        'Hello Rowan,',
        '',
        'Your studio licence for Brisket Sans (5 seats, desktop + web) renews on',
        '4 September. Nothing to do if you are happy — we will invoice as usual.',
        '',
        'One note: the variable version now ships an optical size axis, so the',
        'poster weights hold up much better at small sizes.',
        '',
        'Priya',
        'Tenderloin Type Foundry',
      ].join('\n'),
    }),
    htmlMessage({
      uid: next(), daysAgo: 2, hour: 9, minute: 5,
      from: CAST.marinade, to,
      subject: 'The Marinade #142 — kerning is a slow cook',
      text: 'This week: kerning as a slow process, three studios that stopped rebranding, and a font that should not work.',
      html: newsletterHtml({
        brand: 'The Marinade', accent: '#b45309',
        kicker: 'Issue #142 · design, weekly, unhurried',
        title: 'Kerning is a slow cook',
        paragraphs: [
          'Nobody kerns a headline once. You kern it, leave it overnight, and hate it in the morning — that part is the process, not a failure of taste.',
          'Also this week: three studios that stopped rebranding mid-flight and shipped instead, and a display face with a lowercase g that has no business working as well as it does.',
        ],
        cta: { label: 'Read issue #142', href: 'https://themarinade.news/142' },
      }),
    }),
    textMessage({
      uid: next(), daysAgo: 2, hour: 14, minute: 20,
      from: CAST.welldone, to,
      subject: 'Medium Rare Films — NDA countersigned',
      body: [
        'Rowan,',
        '',
        'Countersigned copy is on file. Two changes from their draft: the term is',
        'now two years rather than five, and the confidentiality clause no longer',
        'covers "ideas discussed in passing", which was doing a lot of work.',
        '',
        'You are clear to start on the title sequence.',
        '',
        'Sana Whitlock',
        'Well Done Legal',
      ].join('\n'),
    }),
    textMessage({
      uid: next(), daysAgo: 3, hour: 12, minute: 40,
      from: CAST.brine, to,
      subject: 'Table for six, Thursday 19:30 — confirmed',
      body: [
        'Booked and confirmed: six people, Thursday 19:30, the long table at the back.',
        '',
        'The kitchen has noted one vegetarian and one guest who "does not eat',
        'anything that looks back". We have interpreted that generously.',
        '',
        'Brine & Board',
      ].join('\n'),
    }),
    htmlMessage({
      uid: next(), daysAgo: 4, hour: 10, minute: 10,
      from: CAST.marbled, to,
      subject: 'Your House Blend is on the way',
      text: 'Order #4417 shipped: 2 kg House Blend, whole bean. Arriving Thursday.',
      html: newsletterHtml({
        brand: 'Marbled Coffee Co.', accent: '#7c2d12',
        kicker: 'Order #4417 · shipped',
        title: 'Two kilos, whole bean, on the way',
        paragraphs: [
          'Roasted Tuesday, packed Wednesday, and out for delivery Thursday — the studio subscription rate is applied.',
          'Grind setting for the machine you told us about: two clicks coarser than last time.',
        ],
        cta: { label: 'Track the delivery', href: 'https://marbledcoffee.co/orders/4417' },
      }),
    }),
    textMessage({
      uid: next(), daysAgo: 4, hour: 16, minute: 55,
      from: CAST.nell, to,
      subject: 'Studio swap: can you take the Tuesday slot?',
      body: [
        'Rowan — can you take the Tuesday photo studio slot? Our shoot moved and',
        "I would rather it went to you than back to the pool. It is the big cyc",
        'wall, 9:00 to 15:00, lighting kit included.',
        '',
        'Nell',
      ].join('\n'),
    }),
    textMessage({
      uid: next(), daysAgo: 5, hour: 13, minute: 25,
      from: CAST.flank, to, seen: false,
      subject: 'Brand designer role — three candidates worth your Friday',
      body: [
        'Rowan,',
        '',
        'Three shortlisted, all senior, all available within a month. Portfolios and',
        'notes are in the shared folder — the second one has the strongest editorial',
        'work I have seen this year and the weakest website, which I suspect you',
        'will find reassuring rather than alarming.',
        '',
        'Marta',
        'Flank & Co',
      ].join('\n'),
    }),
    textMessage({
      uid: next(), daysAgo: 7, hour: 9, minute: 30,
      from: CAST.offal, to,
      subject: "Episode 31 — you're on for the 12th",
      body: [
        'You are booked for episode 31, recording the 12th at 14:00.',
        '',
        'Topic as agreed: why studios keep their own archives, and what happens the',
        'day a provider decides eight years of mail is a storage problem.',
        '',
        'Offal Good',
      ].join('\n'),
    }),
    htmlMessage({
      uid: next(), daysAgo: 8, hour: 11, minute: 45,
      from: CAST.charcuterie, to,
      subject: 'Charcuterie Weekly — the board, assembled',
      text: 'Six boards, one rule: nothing on the plate that needs explaining.',
      html: newsletterHtml({
        brand: 'Charcuterie Weekly', accent: '#9f1239',
        kicker: 'Weekly dispatch · issue 88',
        title: 'Six boards, one rule',
        paragraphs: [
          'Nothing on the plate that needs explaining. If a guest has to ask what it is twice, it is a garnish, not a course.',
          'Also: the correct number of cheeses is three, and we will be taking no correspondence on the matter.',
        ],
        cta: null,
      }),
    }),
  ];
}

// ── Filler ──────────────────────────────────────────────────────────────────
// Below-the-fold rows. Same cast, plausible subjects, no lorem ipsum and no
// "Message 47" — a screenshot is read at full size and repetition shows.

const FILLER = [
  [CAST.grill, 'Quarterly review: less char, more flavour'],
  [CAST.drygoods, 'Dispatch note DG-8841 — paper stock back in'],
  [CAST.ledger, 'August statement is ready'],
  [CAST.ana, 'Moodboard for the autumn shoot'],
  [CAST.theo, 'Proof collected — signed for at reception'],
  [CAST.priya, 'Trial licence for Rind Display, 30 days'],
  [CAST.mediumrare, 'Title sequence — first look Friday?'],
  [CAST.nell, 'Studio insurance renewal, forwarding for your records'],
  [CAST.marbled, 'Subscription paused as requested'],
  [CAST.dario, 'Two small notes on the deck, nothing structural'],
  [CAST.cleaver, 'Storage report: 62% of your plan'],
  [CAST.flank, 'Contract signed — start date confirmed'],
  [CAST.welldone, 'Retainer terms, redlined'],
  [CAST.charcuterie, 'Issue 87: the case against the giant board'],
  [CAST.marinade, 'The Marinade #141 — a font with a temper'],
  [CAST.brine, 'Your table is confirmed for the 4th'],
  [CAST.offal, 'Draft questions for episode 31'],
  [CAST.grill, 'Workshop places open — two left'],
  [CAST.drygoods, 'Back-order cleared: cotton rag, 300gsm'],
  [CAST.ledger, 'Standing order updated'],
  [CAST.ana, 'Re: Moodboard for the autumn shoot'],
  [CAST.theo, 'Foil stamping quote for the box sleeves'],
  [CAST.priya, 'Rind Display is out of beta'],
  [CAST.mediumrare, 'Location scout photos, batch two'],
  [CAST.nell, 'Cyc wall repainted — booking rules changed'],
  [CAST.marbled, 'Your subscription resumes Monday'],
  [CAST.dario, 'Board deck for the investor update'],
  [CAST.cleaver, 'Scheduled maintenance, Sunday 02:00–04:00'],
  [CAST.flank, 'Two more portfolios worth ten minutes'],
  [CAST.welldone, 'Re: Retainer terms, redlined'],
  [CAST.charcuterie, 'Issue 86: brine times, settled'],
  [CAST.marinade, 'The Marinade #140 — the em dash discourse'],
  [CAST.brine, 'Menu change for Thursday'],
  [CAST.offal, 'Episode 30 is live'],
  [CAST.grill, 'Certificates from the June workshop'],
  [CAST.drygoods, 'Price list, valid to December'],
  [CAST.ledger, 'Card ending 4417 expires next month'],
  [CAST.mediumrare, 'Re: Title sequence — first look Friday?'],
  [CAST.nell, 'Smokehouse open studio, 14th'],
  [CAST.cleaver, 'Two-factor is now on for your team'],
];

const FILLER_BODIES = [
  'Short one — details are in the shared folder, shout if anything is missing.',
  'No action needed, keeping you in the loop so it is on record.',
  'Confirming what we agreed on the call this morning. Nothing has changed.',
  'Numbers attached below. Happy to walk through them whenever suits.',
  'This is the third version and, I think, the last one. Famous last words.',
];

function fillerMessages(startUid, count, startDaysAgo) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const [from, subject] = FILLER[i % FILLER.length];
    const daysAgo = startDaysAgo + Math.floor(i * 1.7);
    out.push(textMessage({
      uid: startUid + i,
      daysAgo,
      hour: 8 + (i % 10),
      minute: (i * 7) % 60,
      from,
      to: OWNER,
      subject: i < FILLER.length ? subject : `Re: ${subject}`,
      seen: i % 7 !== 3,
      body: `${FILLER_BODIES[i % FILLER_BODIES.length]}\n\n— sent from the studio`,
    }));
  }
  return out;
}

/**
 * A message from March 2012, the kind a mail archiver exists to keep: the
 * studio's first lease, which the landlord still answers questions about. Fixed
 * to a calendar date, not `daysAgo`, so the year on the page never drifts.
 * It lives in Archive; the article shots find it by search and reply to it.
 */
const OLD_LEASE_DATE = Date.UTC(2012, 2, 14);
function oldLeaseMessage(uid) {
  const daysAgo = Math.round((Date.now() - OLD_LEASE_DATE) / 86400000);
  return textMessage({
    uid, daysAgo, hour: 10, minute: 20,
    from: 'Hollis Quayle <hollis@quayleproperty.co>',
    to: OWNER,
    subject: 'Unit 4 lease: renewal terms and the deposit',
    body: [
      'Rowan,',
      '',
      'As agreed on site, the Unit 4 lease renews for three years at the current',
      'rent. Your deposit stays with us in a separate account and comes back in full',
      'when you hand the keys over, less anything beyond normal wear.',
      '',
      'Please sign both copies and send one back.',
      '',
      'Hollis Quayle',
      'Quayle Property',
    ].join('\n'),
  });
}

// ── Security demo messages ──────────────────────────────────────────────────
// Two shapes the app warns about, both fictional: a link whose text is not its
// destination, and a Reply-To that is not the sender.

function phishingMessage(uid) {
  return htmlMessage({
    uid,
    daysAgo: 1, hour: 6, minute: 3,
    from: "Butcher's Ledger Security <alerts@butchersledger-secure.help>",
    to: OWNER,
    seen: false,
    subject: 'Action required: your August payment could not be processed',
    text: 'Your payment could not be processed. Confirm your details to avoid interruption.',
    html: [
      '<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;max-width:560px;color:#1c1917;line-height:1.6;">',
      `<h2 style="margin:0 0 12px;font-size:20px;">${S('We could not process your August payment')}</h2>`,
      `<p style="margin:0 0 14px;font-size:15px;">${S('Your account will be limited within 24 hours unless the payment method is confirmed.')}</p>`,
      `<p style="margin:0 0 14px;font-size:15px;">${S('Confirm here:')} `
        + '<a href="https://butchersledger-secure.help/verify/session?id=8842">https://butchersledger.co/account/billing</a></p>',
      `<p style="margin:0;font-size:13px;color:#78716c;">Butcher's Ledger · ${S('automated notice')}</p>`,
      '</div>',
    ].join(''),
  });
}

function replyToMismatchMessage(uid) {
  return textMessage({
    uid,
    daysAgo: 2, hour: 7, minute: 22,
    from: CAST.marbled,
    to: OWNER,
    seen: false,
    subject: 'Refund for order #4417 — confirm your bank details',
    extra: ['Reply-To: refunds@marbled-support.help'],
    body: [
      'We are processing a refund for order #4417.',
      '',
      'Reply to this message with the account the refund should be sent to and we',
      'will release it within one working day.',
      '',
      'Marbled Coffee Co. Customer Care',
    ].join('\n'),
  });
}

/**
 * Display-name impersonation: the name IS an email address, on a domain
 * unrelated to the real sender. `message.verify_sender` (sender_check.rs
 * "Layer 0") raises `level: 'danger'` for exactly this shape, which is what
 * `SenderAlertIcon` renders as "Sender impersonation detected".
 *
 * The lookalike domain is a hyphenated near-miss of the real one — the same
 * trick `phishingMessage` uses — so the fixture reads as a plausible attack
 * rather than an obviously fake one. Both domains are fictional.
 */
function impersonationMessage(uid) {
  return textMessage({
    uid,
    daysAgo: 1, hour: 9, minute: 41,
    from: '"orders@marbledcoffee.co" <dispatch@marbledcoffee-orders.help>',
    to: OWNER,
    seen: false,
    subject: 'Your card was declined — update payment to keep your order',
    body: [
      'We could not take payment for your most recent order.',
      '',
      'Update your card details today to stop the order being cancelled.',
      '',
      'Marbled Coffee Co. Billing',
    ].join('\n'),
  });
}

// ── Mailboxes ───────────────────────────────────────────────────────────────

/** Isla Whitcombe's mail, one batch per account (uid ranges are per account). */
function designerMessages(account, startUid) {
  const dest = {
    studio: OWNER,
    personal: 'Rowan Marsh <rowan.marsh@gmail.com>',
    billing: 'Prime Cut Studio <accounts@primecut.studio>',
  }[account];
  let uid = startUid;
  const next = () => uid++;
  if (account === 'personal') {
    return [textMessage({
      uid: next(), daysAgo: 1, hour: 18, minute: 20, seen: false, from: CAST.isla, to: dest,
      subject: 'Walnut or oak for the shelving?',
      body: 'Rowan, two sample boards are on their way to your flat, since you are home more than the studio. Pick the one you would rather lean on at midnight.\n\nIsla',
    })];
  }
  if (account === 'billing') {
    return [messageWithAttachment({
      uid: next(), daysAgo: 3, hour: 14, from: CAST.isla, to: dest,
      subject: 'Invoice OL-0231, design deposit',
      filename: 'invoice-OL-0231.pdf',
      body: 'Deposit invoice for the studio floor, as agreed. Payment terms are 14 days.\n\nIsla',
    })];
  }
  return [
    textMessage({
      uid: next(), daysAgo: 0, hour: 9, minute: 41, seen: false, from: CAST.isla, to: dest,
      subject: 'Moodboard v2 for the new studio floor',
      body: 'Rowan,\n\nMoodboard v2 is attached to the shared folder: warmer greys, one deep green wall, brass lights over the long table.\n\nTell me what feels wrong.\n\nIsla',
    }),
    textMessage({
      uid: next(), daysAgo: 2, hour: 16, minute: 5, from: CAST.isla, to: dest,
      subject: 'Paint swatches: three greens',
      body: 'The three greens are on the way. Look at them at four in the afternoon, not at nine, the light changes everything.\n\nIsla',
    }),
    messageWithAttachment({
      uid: next(), daysAgo: 4, hour: 11, from: CAST.isla, to: dest,
      subject: 'Quote: shelving and lighting',
      filename: 'quote-shelving-lighting.pdf',
      body: 'The quote for the shelving and the lighting is attached. It is valid for 30 days.\n\nIsla',
    }),
    textMessage({
      uid: next(), daysAgo: 7, hour: 10, minute: 30, from: CAST.isla, to: dest,
      subject: 'Site visit Thursday 10:00',
      body: 'I will measure the new floor on Thursday at 10:00. Could someone let me in?\n\nIsla',
    }),
  ];
}

function box(name, messages, attrs = ['\\HasNoChildren']) {
  const maxUid = messages.reduce((max, m) => Math.max(max, m.uid), 0);
  return {
    name,
    attrs,
    uid_validity: 1,
    uid_next: maxUid + 1,
    highest_modseq: maxUid + 1,
    messages,
  };
}

/** Work account: the mailbox every hero screenshot is taken from. */
export function studioScenario() {
  const hero = heroMessages(200);
  const heroTop = hero.reduce((max, m) => Math.max(max, m.uid), 0);
  const thread = threadInbox(heroTop + 1);
  const security = [phishingMessage(heroTop + 10), replyToMismatchMessage(heroTop + 11),
                    impersonationMessage(heroTop + 12)];
  const filler = fillerMessages(100, 64, 9);

  return {
    // Stall FULL-BODY fetches only — `BODY.PEEK[]`, not the
    // `BODY.PEEK[HEADER.FIELDS (…)]` pages the list is built from. Opening one
    // message costs 350ms; archiving 66 of them takes ~20s, which is the only
    // way to photograph a progress bar that an un-faulted loopback mock
    // finishes before the shutter opens.
    faults: [{
      trigger: { OnCommandWith: ['FETCH', 'BODY.PEEK[]'] },
      action: { Delay: { secs: 0, nanos: 350000000 } },
    }],
    state: {
      mailboxes: [
        box('INBOX', [...filler, ...hero, ...thread, ...security, ...designerMessages('studio', 900)]),
        box('Sent', [
          ...threadSent(400),
          textMessage({
            uid: 410, daysAgo: 1, hour: 17, minute: 12,
            from: OWNER, to: CAST.priya,
            subject: 'Re: Brisket Sans — licence renews 4 September',
            body: 'Happy to renew. Same five seats, invoice to accounts@primecut.studio please.\n\nRowan',
          }),
          textMessage({
            uid: 411, daysAgo: 3, hour: 9, minute: 2,
            from: OWNER, to: CAST.nell,
            subject: 'Re: Studio swap: can you take the Tuesday slot?',
            body: 'Taking it — thank you. I will bring the good lens and leave the cyc wall cleaner than I found it.\n\nRowan',
          }),
          textMessage({
            uid: 412, daysAgo: 6, hour: 15, minute: 40,
            from: OWNER, to: CAST.dario,
            subject: 'Rack & Rind — invoice 0119 attached',
            body: 'Dario — invoice 0119 for round three, 30 days as usual.\n\nRowan',
          }),
        ], ['\\HasNoChildren', '\\Sent']),
        box('Archive', [...fillerMessages(600, 12, 40), oldLeaseMessage(650)], ['\\HasNoChildren', '\\Archive']),
        box('Drafts', [], ['\\HasNoChildren', '\\Drafts']),
        box('Trash', [], ['\\HasNoChildren', '\\Trash']),
        box('Clients', fillerMessages(700, 9, 25)),
        box('Suppliers', fillerMessages(800, 7, 30)),
      ],
    },
  };
}

/** Personal account: quieter, so account switching visibly changes the list. */
export function personalScenario() {
  const owner = 'Rowan Marsh <rowan.marsh@gmail.com>';
  const messages = [
    textMessage({
      uid: 300, daysAgo: 0, hour: 12, minute: 5, seen: false,
      from: CAST.brine, to: owner,
      subject: 'Saturday, 20:00 — the usual table',
      body: 'Held for four. The kitchen is doing the short rib again, which we know is why you are coming.',
    }),
    textMessage({
      uid: 301, daysAgo: 2, hour: 19, minute: 30,
      from: 'Ida Marsh <ida.marsh@fastmail.example>', to: owner,
      subject: 'Photos from the weekend',
      body: 'Sending the good ones only. The rest are of my thumb.\n\nIda',
    }),
    textMessage({
      uid: 302, daysAgo: 5, hour: 8, minute: 15,
      from: CAST.grill, to: owner,
      subject: 'Your workshop place is confirmed',
      body: 'Saturday the 12th, 10:00. Bring an apron and low expectations.',
    }),
    ...fillerMessages(310, 28, 6),
    ...designerMessages('personal', 380),
  ];
  return {
    state: {
      mailboxes: [
        box('INBOX', messages),
        box('Sent', fillerMessages(500, 6, 3), ['\\HasNoChildren', '\\Sent']),
        box('Archive', fillerMessages(560, 5, 30), ['\\HasNoChildren', '\\Archive']),
        box('Drafts', [], ['\\HasNoChildren', '\\Drafts']),
        box('Trash', [], ['\\HasNoChildren', '\\Trash']),
      ],
    },
    faults: [],
  };
}

/** Billing account: invoices only — gives the unified inbox a third colour. */
export function billingScenario() {
  const owner = 'Prime Cut Studio <accounts@primecut.studio>';
  return {
    state: {
      mailboxes: [
        box('INBOX', [
          messageWithAttachment({
            uid: 320, daysAgo: 1, hour: 10,
            from: CAST.ledger, to: owner,
            subject: 'August statement — Prime Cut Studio',
            filename: 'statement-august-2026.pdf',
            body: 'Your August statement is attached. Closing balance and the two standing orders are unchanged.',
          }),
          textMessage({
            uid: 321, daysAgo: 3, hour: 11, minute: 20, seen: false,
            from: CAST.dario, to: owner,
            subject: 'Invoice 0119 — scheduled for the 30th',
            body: 'Approved and scheduled for the 30th. Accounts have it, nobody has to chase anybody.\n\nDario',
          }),
          ...fillerMessages(330, 18, 4),
          ...designerMessages('billing', 390),
        ]),
        box('Sent', fillerMessages(520, 4, 5), ['\\HasNoChildren', '\\Sent']),
        box('Archive', fillerMessages(580, 6, 60), ['\\HasNoChildren', '\\Archive']),
        box('Drafts', [], ['\\HasNoChildren', '\\Drafts']),
        box('Trash', [], ['\\HasNoChildren', '\\Trash']),
      ],
    },
    faults: [],
  };
}

// ── Account groups (opt-in: SHOTS_GROUPS=1) ─────────────────────────────────
// Rowan's whole mail life in one app: private mail, the studio's work mail and
// the throwaway inboxes the studio tests its app with, split into three
// sidebar groups. A separate cast of seven small mailboxes, so the three-account
// demo above and every shot taken from it stay exactly as they are.
//
// The unread counts differ per group on purpose (Private 4, Work 5, Testing
// 11): folded groups show their sum, and three equal badges read as a mock-up.
// The messages the shots open (Ida's lunch, Ana's artwork) are already read,
// so opening one does not change the badges being photographed.

const SANDBOX = 'sandbox.primecut.studio';
const FAMILY = 'marshmallow.family';

const GCAST = {
  ida: `Ida Marsh <ida@${FAMILY}>`,
  jonah: 'Jonah Pike <jonah.pike@ploughmail.net>',
  dental: 'Larkspur Dental <reminders@larkspurdental.care>',
  library: 'Oakfield Library <loans@oakfieldlibrary.example>',
  pigeon: 'Parcel Pigeon <track@parcelpigeon.co>',
  hearth: 'Hearth & Hob <hello@hearthandhob.shop>',
  tally: 'Tally & Twine <payroll@tallyandtwine.co>',
  gristle: 'Gristle <hello@gristle.app>',
  larder: 'Larder Labs <noreply@larderlabs.io>',
  butterfly: 'Butterfly Cut <team@butterflycut.dev>',
  smokestack: 'Smokestack CI <ci@smokestack.build>',
  hock: 'Hock Notes <beta@hocknotes.app>',
  staging: 'MeatPad Staging <staging@meatpad.app>',
};

/**
 * One small mailbox: INBOX from `inbox` (each `[daysAgo, hour, from, subject,
 * body, unread]`), plus the empty system folders every real account has.
 * `uidBase` keeps Message-IDs unique across accounts: All Inboxes would
 * otherwise see seven copies of `demo-1@…` and fold them into one.
 */
function smallBox(uidBase, owner, inbox) {
  const messages = inbox.map(([daysAgo, hour, from, subject, body, unread], i) => textMessage({
    uid: uidBase + i, daysAgo, hour, minute: (i * 13 + 7) % 60,
    from, to: owner, subject, body, seen: !unread,
    messageId: `groups-${uidBase + i}@${SANDBOX}`,
  }));
  return {
    state: {
      mailboxes: [
        box('INBOX', messages),
        box('Sent', [], ['\\HasNoChildren', '\\Sent']),
        box('Archive', [], ['\\HasNoChildren', '\\Archive']),
        box('Drafts', [], ['\\HasNoChildren', '\\Drafts']),
        box('Trash', [], ['\\HasNoChildren', '\\Trash']),
      ],
    },
    faults: [],
  };
}

const U = true; // unread

function homeScenario() {
  return smallBox(1000, `Rowan Marsh <rowan@${FAMILY}>`, [
    [0, 12, GCAST.ida, "Sunday lunch at Mum's — bring the good mustard", 'Mum says one o\'clock, which means half past. The good mustard, not the yellow one.\n\nIda'],
    [1, 17, CAST.brine, 'Saturday, 20:00 — the usual table', 'Held for four. The kitchen is doing the short rib again, which we know is why you are coming.', U],
    [2, 19, GCAST.jonah, 'Five-a-side moved to Thursday', 'Pitch two, 19:30. Bring the orange bibs, it is your turn to wash them.\n\nJonah'],
    [3, 20, GCAST.ida, 'Photos from the weekend', 'Sending the good ones only. The rest are of my thumb.\n\nIda'],
    [5, 8, CAST.grill, 'Your workshop place is confirmed', 'Saturday the 12th, 10:00. Bring an apron and low expectations.'],
    [6, 9, GCAST.dental, 'Reminder: check-up on Tuesday at 08:40', 'See you on Tuesday at 08:40. Reply to this email if you need to move it.'],
    [8, 12, GCAST.library, 'Two loans due back on Friday', 'Two of your books are due back on Friday. You can renew them once from your library account.'],
  ]);
}

function shoppingScenario() {
  return smallBox(1100, `Rowan Marsh <rowan.shops@${FAMILY}>`, [
    [0, 7, CAST.marinade, 'This week: smoke, salt and patience', 'Three slow recipes for a cold weekend, and the one rule for resting meat that nobody follows.', U],
    [1, 10, CAST.marbled, 'Your beans have shipped', 'Your order of Marbled House Blend left the roastery this morning. Expect it in two working days.', U],
    [2, 6, CAST.charcuterie, 'Ten cures worth the wait', 'This issue: ten cures from small producers, and how long each one really needs.', U],
    [3, 14, GCAST.pigeon, 'Delivered: your parcel is in the porch box', 'Delivered at 14:12 and left in the porch box, as you asked.'],
    [4, 11, GCAST.hearth, 'Your basket is waiting — 10% off this weekend', 'The cast-iron pan is still in your basket. This weekend it is 10% off.'],
    [6, 7, CAST.offal, "New episode: the butcher's apprentice", 'This week we talk to an apprentice in her first year behind the counter.'],
  ]);
}

function studioWorkScenario() {
  return smallBox(1200, OWNER, [
    [0, 9, CAST.ana, 'Rack & Rind — final artwork for sign-off', 'Final artwork is in the shared folder. If you sign it off today, Theo can keep the Friday press slot.\n\nAna'],
    [0, 7, CAST.theo, 'Press slot Friday 06:00', 'The press is booked for Friday at 06:00. Files by Thursday noon, please.\n\nTheo', U],
    [1, 13, CAST.priya, 'Brisket Sans — licence renews 4 September', 'Your five-seat licence renews on 4 September. Reply to renew, or tell me if the seat count changes.\n\nPriya', U],
    [1, 10, CAST.nell, 'Studio swap: can you take the Tuesday slot?', 'Our shoot moved, so the Tuesday studio slot is free if you want it.\n\nNell'],
    [2, 15, CAST.mediumrare, 'Shoot schedule for the Marbled spot', 'Call sheet attached below. Two days, one kitchen, a lot of coffee.', U],
    [3, 11, CAST.flank, 'Two freelance retouchers available from Monday', 'Both have food work in their portfolios. Happy to set up a call.'],
    [4, 16, CAST.dario, 'Rack & Rind — feedback on round two', 'We love the warmer hero. Can the smoke come down a little?\n\nDario'],
    [5, 12, CAST.welldone, 'Contract draft for the Rack & Rind renewal', 'The draft renewal is ready for your review. The changes are marked in the margin.'],
    [7, 9, CAST.ana, 'Moodboard v3', 'Warmer, less shiny, more butcher paper. Tell me what you think.\n\nAna'],
  ]);
}

function accountsWorkScenario() {
  return smallBox(1300, 'Prime Cut Studio <accounts@primecut.studio>', [
    [1, 10, CAST.ledger, 'August statement — Prime Cut Studio', 'Your August statement is ready. Closing balance and the two standing orders are unchanged.'],
    [2, 11, CAST.dario, 'Invoice 0119 — scheduled for the 30th', 'Approved and scheduled for the 30th. Accounts have it, nobody has to chase anybody.\n\nDario', U],
    [3, 9, CAST.cleaver, 'Invoice CC-2026-0413 — paid, no strings', 'Thanks, your payment has been received. Nothing else to do.'],
    [4, 8, CAST.drygoods, 'Invoice DG-5521 for the October order', 'Invoice DG-5521 for the October order is attached, payable within 30 days.', U],
    [5, 15, GCAST.tally, 'Payroll for November is ready to approve', 'November payroll is ready. Approve it by Wednesday to pay on Friday.'],
    [8, 10, CAST.welldone, 'Our invoice for the contract review', 'Our invoice for the contract review is attached. Thank you for your business.'],
  ]);
}

function betaScenario() {
  return smallBox(1400, `Beta signups <beta@${SANDBOX}>`, [
    [0, 9, GCAST.gristle, 'Confirm your email to join the Gristle beta', 'Click the button in this email to confirm your address and join the beta.', U],
    [0, 8, GCAST.larder, "You're on the waitlist — position 214", 'Thanks for signing up. You are number 214 on the waitlist.', U],
    [1, 15, GCAST.butterfly, 'Welcome to Butterfly Cut (beta 0.4)', 'Your beta account is ready. Tell us what breaks.', U],
    [1, 12, GCAST.gristle, 'Your magic sign-in link', 'Use this link to sign in. It expires in 15 minutes.', U],
    [2, 10, GCAST.smokestack, 'Trial ends in 3 days', 'Your free trial ends in 3 days. Add a card to keep your builds running.', U],
    [3, 17, GCAST.larder, 'Your invite is ready', 'Good news: your invite to Larder Labs is ready.'],
    [4, 11, GCAST.hock, 'Beta feedback survey (2 minutes)', 'Two minutes, five questions. It really helps.', U],
    [6, 14, GCAST.butterfly, 'Release notes: beta 0.3', 'Faster export, fewer crashes, one new bug we already know about.'],
  ]);
}

function appReviewScenario() {
  return smallBox(1500, `App review <review@${SANDBOX}>`, [
    [0, 10, CAST.meatpad, 'Test account: password reset requested', 'A password reset was requested for this test account. The link expires in one hour.', U],
    [1, 9, CAST.meatpad, 'Welcome to MeatPad — your 14-day trial starts now', 'Your trial is active. Everything is unlocked for 14 days.', U],
    [2, 13, CAST.meatpad, 'Receipt for test purchase #T-0042 (no charge)', 'Test purchase #T-0042 went through. No money was charged.'],
    [3, 16, CAST.meatpad, 'Verify your new device', 'A new device signed in to this test account. Enter the code to verify it.', U],
    [5, 11, CAST.meatpad, 'Your export is ready to download', 'The export you asked for is ready. The link works for seven days.'],
  ]);
}

function qaScenario() {
  return smallBox(1600, `QA throwaway <qa@${SANDBOX}>`, [
    [0, 11, GCAST.staging, '[staging] Order confirmation #QA-118', 'Test order #QA-118 confirmed. This email comes from the staging server.', U],
    [0, 9, GCAST.staging, '[staging] Order confirmation #QA-117', 'Test order #QA-117 confirmed. This email comes from the staging server.'],
    [1, 14, GCAST.staging, '[staging] Shipping label failed to print', 'The label for #QA-116 could not be printed. Printer: test-label-02.', U],
    [2, 8, GCAST.staging, '[staging] Weekly digest (test render)', 'A test render of the weekly digest. Check the images and the footer.'],
    [4, 15, GCAST.staging, `[staging] Account deleted: qa+17@${SANDBOX}`, 'The test account was deleted with all its data.'],
  ]);
}

/**
 * The group scenario's accounts and groups, in one locale. Group and account
 * names are things a reader sees, so they go through `S` like any subject.
 * `group` is the key into `groups`; the sidebar lists the groups in the order
 * their first account appears, which is this array's order.
 */
function buildGroupAccounts(scoped) {
  const groups = {
    private: { name: S('Private'), color: '#14b8a6', icon: '🏡' },
    work: { name: S('Work'), color: '#8b5cf6', icon: '💼' },
    testing: { name: S('Testing'), color: '#f43f5e', icon: '🧪' },
  };
  const accounts = [
    { id: 'dddddddd-1111-4111-8111-dddddddddd01', email: `rowan@${FAMILY}`, name: S('Home'), group: 'private', scenario: scoped(homeScenario) },
    { id: 'dddddddd-2222-4222-8222-dddddddddd02', email: `rowan.shops@${FAMILY}`, name: S('Shopping & news'), group: 'private', scenario: scoped(shoppingScenario) },
    { id: 'dddddddd-3333-4333-8333-dddddddddd03', email: 'rowan@primecut.studio', name: S('Prime Cut Studio'), group: 'work', scenario: scoped(studioWorkScenario) },
    { id: 'dddddddd-4444-4444-8444-dddddddddd04', email: 'accounts@primecut.studio', name: S('Studio Accounts'), group: 'work', scenario: scoped(accountsWorkScenario) },
    { id: 'dddddddd-5555-4555-8555-dddddddddd05', email: `beta@${SANDBOX}`, name: S('Beta signups'), group: 'testing', scenario: scoped(betaScenario) },
    { id: 'dddddddd-6666-4666-8666-dddddddddd06', email: `review@${SANDBOX}`, name: S('App review'), group: 'testing', scenario: scoped(appReviewScenario) },
    { id: 'dddddddd-7777-4777-8777-dddddddddd07', email: `qa@${SANDBOX}`, name: S('QA throwaway'), group: 'testing', scenario: scoped(qaScenario) },
  ];
  return { groups, accounts };
}

/**
 * Settings the group shots need, in the persisted `mailvault-settings` shape:
 * who is in which group, the registered group list, colours, emoji, and which
 * groups start folded (all three: the folded sidebar is the first shot).
 * `bubble` puts the emoji on a badge in the group's colour, the one row style
 * that shows both.
 */
function groupSettings(groups, accounts) {
  const name = (key) => groups[key].name;
  const lower = (key) => name(key).toLocaleLowerCase();
  const keys = Object.keys(groups);
  return {
    accountGroups: Object.fromEntries(accounts.map((a) => [a.id, name(a.group)])),
    accountGroupList: keys.map(name),
    accountGroupColors: Object.fromEntries(keys.map((k) => [lower(k), groups[k].color])),
    accountGroupIcons: Object.fromEntries(keys.map((k) => [lower(k), groups[k].icon])),
    collapsedAccountGroups: Object.fromEntries(keys.map((k) => [name(k), true])),
    sidebarGroupStyle: 'bubble',
    // Groups take their sidebar place from their first account, so the order
    // is pinned rather than left to however the accounts happen to load.
    accountOrder: accounts.map((a) => a.id),
  };
}

/**
 * The account-groups demo in one locale: seven accounts in three groups.
 * Same contract as `demoScenarios` (`code` is an app locale code).
 */
export function groupScenarios(code = 'en') {
  DICT = loadDict(code);
  const scoped = (build) => () => { DICT = loadDict(code); return build(); };
  const { groups, accounts } = buildGroupAccounts(scoped);
  return {
    GROUP_ACCOUNTS: accounts,
    GROUPS: groups,
    GROUP_SETTINGS: groupSettings(groups, accounts),
    /** Subjects the group shots look for. */
    GROUP_MARKERS: {
      private: S("Sunday lunch at Mum's — bring the good mustard"),
      work: S('Rack & Rind — final artwork for sign-off'),
      workBilling: S('Invoice 0119 — scheduled for the 30th'),
      testing: S('Confirm your email to join the Gristle beta'),
    },
  };
}

/**
 * Build the demo mailbox in one locale.
 *
 * `code` is an app locale code (`de`, `pt-BR`, `zh-Hans`), not a website
 * directory — go through `appCode()` in `locales.js`. Everything is constructed
 * inside this call, and each `scenario` re-sets the catalog before it builds,
 * because the harness invokes them later, after another `demoScenarios()` call
 * may have moved `DICT`.
 */
export function demoScenarios(code = 'en') {
  DICT = loadDict(code);
  const scoped = (build) => () => { DICT = loadDict(code); return build(); };

  /** Ids must be 36-char UUIDs (see wdio.conf.js). */
  const DEMO_ACCOUNTS = [
    {
      id: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa',
      email: 'rowan@primecut.studio',
      name: 'Prime Cut Studio',
      scenario: scoped(studioScenario),
    },
    {
      id: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb',
      email: 'rowan.marsh@gmail.com',
      name: 'Rowan Marsh',
      scenario: scoped(personalScenario),
    },
    {
      id: 'cccccccc-3333-4333-8333-cccccccccccc',
      email: 'accounts@primecut.studio',
      name: 'Studio Accounts',
      scenario: scoped(billingScenario),
    },
  ];

  /** Subjects the capture script needs to find specific rows. */
  const MARKERS = {
    thread: S(THREAD_SUBJECT),
    phishing: S('Action required: your August payment could not be processed'),
    replyTo: S('Refund for order #4417 — confirm your bank details'),
    impersonation: S('Your card was declined — update payment to keep your order'),
    newsletter: S('MeatPad 0.9 — code folding, themes, and no cloud'),
    invoice: S('Invoice CC-2026-0413 — paid, no strings'),
    /** The view the designer article makes, named in the reader's language. */
    designerView: S('Interior designer'),
  };

  /**
   * What `premium-scheduled-send` writes: Rowan's renewal reply to Priya, timed
   * for her morning. Both strings are already in every catalog (the Sent copy
   * of the same reply), so nothing new to translate.
   */
  const SCHEDULED_REPLY = {
    to: CAST.priya,
    tz: SENDER_TZ[CAST.priya],
    subject: S('Re: Brisket Sans — licence renews 4 September'),
    body: S('Happy to renew. Same five seats, invoice to accounts@primecut.studio please.\n\nRowan'),
  };

  return { DEMO_ACCOUNTS, MARKERS, SCHEDULED_REPLY };
}

/**
 * Every string the demo mailbox would ask a catalog for, in one pass.
 *
 * It records what `S` is actually called with rather than parsing the source,
 * so a string assembled at runtime cannot hide from it and a string that is
 * never shown cannot pad the catalog.
 */
export function collectStrings() {
  RECORD = new Set();
  try {
    const { DEMO_ACCOUNTS } = demoScenarios('en');
    for (const account of DEMO_ACCOUNTS) account.scenario();
    demoScenarios('en');
    const { GROUP_ACCOUNTS } = groupScenarios('en');
    for (const account of GROUP_ACCOUNTS) account.scenario();
    return [...RECORD].sort();
  } finally {
    RECORD = null;
  }
}