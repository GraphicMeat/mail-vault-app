import { hasPremiumAccess, useSettingsStore } from '../../stores/settingsStore';
import { sanitizeForExport } from './exportSanitize';
import { mirrorRemoteAssets, DEFAULT_CAPS } from './mirrorRemoteAssets';
import { renderMessageToCanvas, measureMessageHeight } from './renderMessageToCanvas';
import { planPages, stitchPages } from './imagePacker';
import { buildThreadDocument } from './exportHtml';
import { singleName, threadName, threadMemberName, pageName, attachmentFileName, dedupeNames } from './exportNaming';
import { replaceCidUrls, getRealAttachments, hydrateInlineImages } from '../attachmentUtils';
import { resolveMessageBody } from './bodyResolver';
import { useMailStore } from '../../stores/mailStore';
import { resolveEmailLocation, accountEmailOf } from '../../stores/slices/unifiedHelpers';
import { getEmailBodyContent } from '../../utils/emailIframeTemplate';
import { stripGoogleFontImports } from '../../utils/mailFonts';
import { trace } from './exportTrace';
import { plainTextBodyHtml } from '../../utils/mailto';
import { splitQuotedContent } from '../../utils/quoteFolding';
import { quoteFoldTargets, signatureFoldTargets, styleQuoteToggle, SIGNATURE_TOGGLE_CSS } from '../../utils/foldDetection';
import { t } from '../../i18n/index.js';
import { send } from '../transport';
import { redactMessageForExport, redactBodyForExport, redactLabel, barText } from './exportRedact';
import { senderDetailsModel, maskSenderDetails } from './social/senderDetails';
import { verifySender } from '../senderVerdict';
import { collectSocialLinks } from './social/socialLinks';
import { buildNameDictionary, unionDictionaries, maskText } from '../../utils/privacy/piiDetector';
import { collectPrivacyNames } from '../../utils/privacy/privacyDictionary';

// Samples run the real pipeline over fixture data, so they must reach it
// without a subscription. Everything else meets the gate below.
export const SAMPLE = Symbol('sample');

// e2e fault injection. A suite that only ever sees the happy path cannot tell
// an absence-assertion that holds from one that was never reachable, so the
// specs force each failure and check what the app does with it. Compiled out
// of a shipped build.
const E2E = Boolean(import.meta.env?.VITE_E2E);
const forcedFailure = () => (E2E ? (globalThis.window?.__MV_FORCE_EXPORT_FAILURE__ ?? null) : null);

// `accountEmail`: Network Activity shows the fetch as that account's.
export async function fetchAssetViaTauri(url, accountEmail) {
  return send('fetch_remote_asset', { url, accountEmail });
}

export async function readAttachmentViaTauri({ accountId, mailbox, uid, attachmentIndex }) {
  return send('maildir_read_attachment', { accountId, mailbox, uid, attachmentIndex });
}

// Same normalisation the attachment bar does before it hands bytes to Rust: a
// stored `content` may arrive as a whole data: URI, and a Maildir read wraps
// its base64 at 76 columns.
function cleanBase64(content) {
  if (typeof content !== 'string') return content;
  // Whitespace first, unlike the attachment bar's copy: `.` never crosses a
  // newline, so a WRAPPED data: URI misses the prefix match and keeps it.
  const base64 = content.replace(/[\s\n\r]/g, '');
  return base64.startsWith('data:')
    ? (base64.match(/^data:[^;]+;base64,(.+)$/)?.[1] ?? base64)
    : base64;
}

const toBase64 = (canvas) => {
  const url = canvas.toDataURL('image/png');
  return url.slice(url.indexOf(',') + 1);
};

// A stored message carries `date` as a STRING — every reader in the app says
// `new Date(e.date)`. The naming, the header card and the thread document all
// call Date methods on it, and subtracting two strings to sort gives NaN.
const asDate = (value) => (value instanceof Date ? value : new Date(value));

// btoa takes a binary STRING, so the document's bytes have to become chars
// first — but spreading them into String.fromCharCode passes one ARGUMENT per
// byte, and a mirrored thread carries its images as data: URIs, so the file
// runs to hundreds of KB and overflows the engine's stack ("Maximum call stack
// size exceeded", reported from the dialog as a failed export). Chunked: the
// limit is the argument count, and 32k of them is far under every engine's.
const CHUNK = 0x8000;
const utf8ToBase64 = (text) => {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
};

// The body as the reader has it, before the export sanitizer takes the
// executable parts (and with them every javascript: link) out.
function rawBodyHtml(message) {
  // The same fallback the reader makes: a message with no HTML part still has
  // its text, and reading `html` alone exported it as an empty card.
  const source = message.html || plainTextBodyHtml(message.text || message.textBody);
  // No Google Fonts stylesheet: the exported page would fetch it on opening.
  return stripGoogleFontImports(getEmailBodyContent(replaceCidUrls(source, message.attachments)));
}

// The raw body folded as the reader shows it: its own detection, fold marks and
// signature setting. What is folded comes out, not hidden: nothing of it is
// fetched, listed, masked or drawn.
function foldedBodyHtml(message) {
  let raw;
  if (message.html) raw = rawBodyHtml(message);
  else {
    // Plain text has no quote element to find, so the thread view's splitter names one.
    const { newContent, quotedContent } = splitQuotedContent(message.text || message.textBody);
    raw = plainTextBodyHtml(newContent) + (quotedContent ? `<blockquote>${plainTextBodyHtml(quotedContent)}</blockquote>` : '');
  }
  const doc = new DOMParser().parseFromString(`<body>${raw}</body>`, 'text/html');
  quoteFoldTargets(doc).forEach((el) => {
    const mark = doc.createElement('div');
    styleQuoteToggle(mark, false); // light: a dark card's Dark Reader recolors it with the mail
    mark.textContent = '⋯';
    el.replaceWith(mark);
  });
  const { signatureDisplay } = useSettingsStore.getState();
  if (signatureDisplay !== 'always-show') {
    signatureFoldTargets(doc).forEach((el) => {
      if (signatureDisplay === 'always-hide') { el.remove(); return; }
      const mark = doc.createElement('div');
      mark.style.cssText = SIGNATURE_TOGGLE_CSS;
      mark.textContent = `▸ ${t('util.iframeQuoteFolding.showSignature')}`;
      el.replaceWith(mark);
    });
  }
  return doc.body.innerHTML;
}

// The body a message contributes to an export: CID images resolved, executable
// content stripped, remote content mirrored when the user asked for it.
async function prepareBody(raw, mirror, fetchAsset, totals) {
  const safe = sanitizeForExport(raw);
  if (!mirror) return safe;
  const { html, stats } = await mirrorRemoteAssets(safe, { fetchAsset, caps: DEFAULT_CAPS });
  totals.mirrored += stats.mirrored;
  totals.failed += stats.failed;
  totals.pixelsRemoved += stats.pixelsRemoved;
  totals.bytes += stats.bytes;
  return html;
}

// A row menu and the bulk bar hand over headers, not bodies. Loading one goes
// through the same guarded path the reading pane uses — never a second copy of
// the vault-then-server sequence.
async function hydrate(message) {
  if (message.html) return message;
  const result = await resolveMessageBody(message, useMailStore.getState());
  if (!result.ok) throw new Error(result.reason);
  // The body is merged UNDER the header's date, not over it. The loaded body
  // carries its own `date`, as a string, so a plain spread put the raw string
  // back on top of the coercion below and every name and header card threw
  // "getFullYear is not a function" — but only against real mail, because a
  // fixture that already holds a body never takes this path at all.
  return { ...message, ...result.email, date: asDate(message.date) };
}

/**
 * The bytes of one message's real attachments, named for a filesystem.
 *
 * `location` is resolved from the ORIGINAL header, not from the hydrated copy:
 * the merge in `hydrate` carries no `_mailbox`, and a uid read out of the wrong
 * folder is a real but unrelated file. Unplaceable, or unreadable, means the
 * attachment is named in `failures` — never silently dropped, never guessed at.
 */
async function loadAttachments(location, full, readAttachment, failures) {
  const real = getRealAttachments(full.attachments, full.html);
  if (!real.length) return [];
  const names = dedupeNames(real.map((att, i) => attachmentFileName(att, i)));

  const loaded = [];
  for (const [i, att] of real.entries()) {
    try {
      if (!att.content && !location) throw new Error('unknown mailbox');
      const content = att.content ?? await readAttachment({
        accountId: location.accountId,
        mailbox: location.mailbox,
        uid: full.uid,
        attachmentIndex: att._originalIndex,
      });
      loaded.push({ name: names[i], contentType: att.contentType, base64: cleanBase64(content) });
    } catch (err) {
      trace('attachment-failed', { uid: full.uid, name: names[i] });
      failures.push(names[i]);
    }
  }
  return loaded;
}

// The attachments of every message that made it into one file, deduped under
// that file's name — two messages in one image can both carry an invoice.pdf.
function buildSidecars(items, stemFor) {
  const groups = new Map();
  items.forEach((item, i) => {
    if (!item.attachments.length) return;
    const stem = stemFor(i);
    groups.set(stem, [...(groups.get(stem) || []), ...item.attachments]);
  });
  return [...groups].flatMap(([stem, atts]) =>
    dedupeNames(atts.map(a => a.name)).map((name, i) => ({ stem, name, base64: atts[i].base64 })));
}

const stemOf = (fileName) => fileName.replace(/\.[^.]+$/, '');

/**
 * One message made ready for a social card: the same hydrate → prepareBody →
 * redact steps buildExport runs, for a canvas instead of files.
 * `redact`: null, or `{ dict, format, hooks }` (`hooks` are redactTree's, for the
 * body); the message's own parties join the
 * dictionary, as in buildExport. `details` and `links` ask for the card's
 * sender-details model and links list, both worked out from the unredacted
 * message and body (the verdicts need the real text; redaction strips every
 * href) and masked afterwards when redacting. `foldQuotes` leaves the quoted
 * earlier emails out, as the reader does.
 */
export async function prepareSocialMessage(message, { mirror = true, redact = null, fetchAsset = fetchAssetViaTauri, details = false, links = false, foldQuotes = false } = {}) {
  const dated = message.date instanceof Date ? message : { ...message, date: asDate(message.date) };
  const location = resolveEmailLocation(dated, useMailStore.getState());
  const full = await hydrateInlineImages(await hydrate(dated), location?.accountId, location?.mailbox);
  const accountEmail = accountEmailOf(dated, useMailStore.getState());
  const totals = { mirrored: 0, failed: 0, pixelsRemoved: 0, bytes: 0 };
  const rawBody = foldQuotes ? foldedBodyHtml(full) : rawBodyHtml(full);
  const body = await prepareBody(rawBody, mirror, url => fetchAsset(url, accountEmail), totals);
  // The reader's header fields: a body read may not carry what the row did.
  const sender = {
    ...full,
    from: full.from ?? dated.from,
    replyTo: full.replyTo ?? dated.replyTo,
    returnPath: full.returnPath ?? dated.returnPath,
    authenticationResults: full.authenticationResults ?? dated.authenticationResults,
  };
  const model = details ? senderDetailsModel(sender, await verifySender(sender)) : null;
  if (!redact) return { message: full, plainMessage: full, body, details: model, links: links ? await collectSocialLinks(rawBody) : null };
  const dict = unionDictionaries(redact.dict, buildNameDictionary({ names: collectPrivacyNames({ emails: [full] }) }));
  return {
    message: redactMessageForExport(full, dict),
    // The message as it reads, for the one caller that matches the masked header to it by word (the hit map): never drawn.
    plainMessage: full,
    body: redactBodyForExport(body, dict, { format: redact.format || 'image', hooks: redact.hooks }),
    details: model && maskSenderDetails(model, dict),
    links: links ? await collectSocialLinks(rawBody, { dict, redact: true }) : null,
  };
}

// `redact`: null, or `{ style: 'blur' | 'bar', dict }` for a private export.
// Everything that reaches a file (names, headers, body, footer, attachment
// names) is masked; `stats` is unchanged. `width`: the PNG's email column in
// CSS px (the Email width slider); an HTML file keeps the export column.
export async function buildExport({
  messages, format, layout = 'single', mirror = true, account, mailbox,
  gate, fetchAsset = fetchAssetViaTauri,
  attachments = false, readAttachment = readAttachmentViaTauri,
  redact = null, width,
}) {
  if (gate !== SAMPLE) {
    const { billingProfile } = useSettingsStore.getState();
    if (!hasPremiumAccess(billingProfile)) return { ok: false, reason: 'premium', files: [], failures: [] };
  }

  if (forcedFailure() === 'render') return { ok: false, reason: 'render', files: [], failures: [] };
  const forceMirrorFailure = forcedFailure() === 'mirror';

  const stats = { mirrored: 0, failed: 0, pixelsRemoved: 0, bytes: 0 };
  const ordered = [...messages]
    .map(m => (m.date instanceof Date ? m : { ...m, date: asDate(m.date) }))
    .sort((a, b) => a.date - b.date);
  const failures = [];
  const attachmentFailures = [];
  const prepared = [];
  // The exported messages' own parties join the dictionary: a cold host (privacy
  // mode off) may not know them yet, and a search result is not in the list.
  const dict = redact && unionDictionaries(redact.dict, buildNameDictionary({ names: collectPrivacyNames({ emails: ordered }) }));
  // An HTML file shows its masks as █ runs, header and thread head included.
  const bar = format === 'html';
  const docAccount = redact ? account && (bar ? barText : maskText)(account) : account;
  const docMailbox = redact ? mailbox && redactLabel(mailbox, dict, { bar }) : mailbox;
  trace('start', { format, layout, mirror, messages: ordered.length });

  for (const message of ordered) {
    try {
      trace('hydrate', { uid: message.uid });
      // Resolved from the header the caller handed over, before hydrate merges
      // a body over it and the `_mailbox` tag is gone.
      const location = resolveEmailLocation(message, useMailStore.getState());
      // A cid: image whose bytes the light path stripped stays a cid: URL in the
      // exported file — a reference nothing outside this app can resolve, and
      // one the rasterizer's frame then waits on. Same fill the reader does.
      const full = await hydrateInlineImages(await hydrate(message), location?.accountId, location?.mailbox);
      const accountEmail = accountEmailOf(message, useMailStore.getState());
      const fetcher = forceMirrorFailure
        ? async () => { throw new Error('forced mirror failure'); }
        : url => fetchAsset(url, accountEmail);
      prepared.push({
        message: full,
        body: await prepareBody(rawBodyHtml(full), mirror, fetcher, stats),
        attachments: attachments ? await loadAttachments(location, full, readAttachment, attachmentFailures) : [],
      });
      if (redact) {
        // After prepareBody, so mirrored assets are already data: URIs. Attachments
        // are renamed by position in the loaded list: getRealAttachments filters,
        // so the message's own attachment indices do not line up with it.
        const last = prepared[prepared.length - 1];
        // The file is named from the x copy: █ makes a poor filename.
        if (bar) last.docMessage = redactMessageForExport(last.message, dict, { bar });
        last.message = redactMessageForExport(last.message, dict);
        last.body = redactBodyForExport(last.body, dict, { format });
        last.attachments = last.attachments.map((a, i) => {
          const ext = /\.([a-z0-9]{1,8})$/i.exec(a.name || '')?.[1];
          return { ...a, name: `attachment-${i + 1}${ext ? `.${ext.toLowerCase()}` : ''}` };
        });
      }
      trace('prepared', { uid: message.uid });
    } catch (err) {
      // One body that will not load is not a failed export of the other forty.
      failures.push({ uid: message.uid, subject: message.subject, error: String(err.message || err) });
    }
  }

  if (!prepared.length) return { ok: false, reason: 'body', files: [], failures, stats };

  const ext = format === 'html' ? 'html' : 'png';
  const base = prepared.length === 1
    ? singleName(prepared[0].message, ext)
    : threadName(prepared.map(p => p.message), ext);

  if (format === 'html') {
    const heights = [];
    for (const item of prepared) {
      heights.push(await measureMessageHeight({ message: item.docMessage || item.message, bodyHtml: item.body }));
    }
    const html = buildThreadDocument({
      messages: prepared.map(p => p.docMessage || p.message),
      bodies: prepared.map(p => p.body),
      attachments: prepared.map(p => p.attachments),
      heights, account: docAccount, mailbox: docMailbox, stats,
    });
    // Embedded as download links in the document itself — nothing beside it.
    return {
      ok: true, partial: failures.length > 0, failures, attachmentFailures, stats,
      files: [{ name: base, base64: utf8ToBase64(html) }], sidecars: [],
    };
  }

  const canvases = [];
  const rendered = [];
  for (const item of prepared) {
    try {
      trace('render', { uid: item.message.uid });
      canvases.push(await renderMessageToCanvas({
        message: item.message, bodyHtml: item.body, account: docAccount, mailbox: docMailbox, stats,
        redactStyle: redact?.style, width,
      }));
      rendered.push(item);
      trace('rendered', { uid: item.message.uid });
    } catch (err) {
      failures.push({ uid: item.message.uid, subject: item.message.subject, error: String(err.message || err) });
    }
  }

  if (!canvases.length) return { ok: false, reason: 'render', files: [], failures, stats };

  let files;
  if (layout === 'separate') {
    files = canvases.map((canvas, i) => ({
      name: rendered.length === 1
        ? singleName(rendered[0].message, ext)
        : threadMemberName(rendered[i].message, i, ext),
      base64: toBase64(canvas),
    }));
  } else {
    const plan = planPages(canvases.map(c => ({ width: c.width, height: c.height })));
    const pages = stitchPages(canvases, plan);
    files = pages.map((canvas, i) => ({
      name: pageName(base, i + 1, pages.length),
      base64: toBase64(canvas),
    }));
  }

  // Separate images: each message's attachments belong to ITS file. One tall
  // image: they belong to the thread, not to whichever page it was cut into.
  const sidecars = buildSidecars(rendered, i => stemOf(layout === 'separate' ? files[i].name : base));

  trace('files', { n: files.length, sidecars: sidecars.length });
  return { ok: true, partial: failures.length > 0, failures, attachmentFailures, stats, files, sidecars };
}
