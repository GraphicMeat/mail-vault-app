// Pure helpers of the compose screen: recipient lists as chips, the fields a draft or a send
// carries, and the send error codes each to its translated message.

import { splitRecipientList } from '../shared/recipientTokens.js';

/** `mobile.compose.send` refusals, each to its message. Literal keys for the catalog tests. */
export const SEND_ERROR_KEYS = Object.freeze({
  TOO_LARGE: 'mobile.compose.error.TOO_LARGE',
  ATTACHMENT_MISSING: 'mobile.compose.error.ATTACHMENT_MISSING',
  INVALID: 'mobile.compose.error.INVALID',
  INTERNAL: 'mobile.compose.error.INTERNAL',
  PREMIUM_REQUIRED: 'mobile.compose.error.PREMIUM_REQUIRED',
  SCHEDULE_TOO_FAR: 'mobile.compose.error.SCHEDULE_TOO_FAR',
});

export function sendErrorKey(code) {
  return Object.hasOwn(SEND_ERROR_KEYS, code) ? SEND_ERROR_KEYS[code] : SEND_ERROR_KEYS.INTERNAL;
}

/**
 * A refused send as what Compose shows: a catalog key, with `vars` when the engine named the
 * account's attachment limit (`TOO_LARGE` with `data.limitBytes`; a Microsoft account's is about
 * 2 MB, others 25 MB).
 */
export function sendError(err) {
  const limit = err?.data?.limitBytes;
  if (err?.code === 'TOO_LARGE' && Number.isFinite(limit) && limit > 0) {
    const mb = limit / (1024 * 1024);
    const size = mb >= 10 ? String(Math.floor(mb)) : String(Math.floor(mb * 10) / 10);
    return { key: 'mobile.compose.error.TOO_LARGE_LIMIT', vars: { size } };
  }
  return { key: sendErrorKey(err?.code) };
}

/**
 * A comma-separated list (`a@x, "Doe, John" <j@x>`) as its entries, raw and trimmed. A comma
 * inside quotes or angle brackets belongs to the entry.
 */
export const splitList = (text) => splitRecipientList(String(text ?? ''));

/**
 * What the user typed, as entries: commas, semicolons and white space all separate (a typed
 * entry is a bare address). Quoted or angled text keeps its spaces.
 */
export function splitTyped(text) {
  return splitList(text).flatMap((entry) => (/[<"]/.test(entry) ? [entry] : entry.split(/\s+/).filter(Boolean)));
}

/** The address of an entry: the part in angle brackets, else the entry itself. */
export function addressOf(entry) {
  const m = /<([^<>]*)>\s*$/.exec(entry);
  return (m ? m[1] : entry).trim();
}

/** The display name of an entry (`"Doe, John" <j@x>` -> `Doe, John`), or ''. */
export function nameOf(entry) {
  const m = /^(.*?)<[^<>]*>\s*$/.exec(entry);
  return m ? m[1].trim().replace(/^"(.*)"$/, '$1').trim() : '';
}

const ADDRESS = /^[^\s@<>,;"()[\]\\]+@[^\s@<>,;"()[\]\\]+\.[^\s@<>,;"()[\]\\.]{2,}$/;

/** Whether an entry has an address that reads (`x@y.zz`). The engine checks it again on send. */
export function isValidEntry(entry) {
  return ADDRESS.test(addressOf(entry)) && !/\.\./.test(addressOf(entry));
}

/** Entries back to the list the engine takes. */
export function joinList(entries) {
  return entries.join(', ');
}

/** The message fields a draft save or a send carries (without the account or draft id). */
export function fieldsOf({ to, cc, bcc, subject, text, inReplyTo, references, attachments, from, formatted, signatureText, signatureHtml }) {
  return {
    // A signature with pictures and the block compose placed (engine compose.rs `Fields::html`).
    ...(signatureHtml && signatureText ? { signatureText, signatureHtml } : {}),
    // The body carries the toolbar's marks: the engine adds an HTML part (core compose_markup.rs).
    ...(formatted ? { formatted: true } : {}),
    // The From picked in compose, only when the account has more than one (else its default).
    ...(from ? { from } : {}),
    to: joinList(to),
    cc: joinList(cc),
    bcc: joinList(bcc),
    subject,
    text,
    inReplyTo: inReplyTo || '',
    references: references || '',
    attachments: attachments.map((a) => ({ handle: a.handle })),
  };
}

/**
 * The addresses an account sends from, for compose's From picker: the login (under the account's
 * name), then each alias (under its own name), then a `sendAs` that is neither. `label` is what
 * the picker shows: `Name <address>`, or the bare address when there is no name.
 */
export function identitiesOf(login, settings) {
  const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const label = (address, name) => (name && !same(name, address) ? `${name} <${address}>` : address);
  const out = [{ address: login, label: label(login, settings?.displayName) }];
  for (const a of Array.isArray(settings?.aliases) ? settings.aliases : []) {
    if (a?.address && !out.some((o) => same(o.address, a.address))) out.push({ address: a.address, label: label(a.address, a.name) });
  }
  const sendAs = settings?.sendAs;
  if (sendAs && !out.some((o) => same(o.address, sendAs))) out.push({ address: sendAs, label: sendAs });
  return out;
}

/** The From a new message starts with: the account's `sendAs` when it is one of `list`, else the login. */
export function defaultFrom(list, settings) {
  const sendAs = String(settings?.sendAs || '').trim().toLowerCase();
  return (sendAs && list.find((i) => i.address.toLowerCase() === sendAs)?.address) || list[0]?.address || '';
}

/**
 * `body` with a template's text put in: at `caret` (the body's last caret position) when known,
 * else at the top, above the room a new message or reply starts with (its signature and quote stay
 * below).
 */
export function insertTemplate(body, text, caret) {
  if (caret != null && caret >= 0 && caret <= body.length) return body.slice(0, caret) + text + body.slice(caret);
  if (!body.trim()) return text;
  return body.startsWith('\n') ? text + body : `${text}\n\n${body}`;
}

/** Nothing a draft would keep. */
export function isEmpty({ to, cc, bcc, subject, text, attachments }) {
  return !to.length && !cc.length && !bcc.length && !subject.trim() && !text.trim() && !attachments.length;
}

/** The body a reply or forward starts with: room to write, then the quote. */
export function initialText(quoteText) {
  return quoteText ? `\n\n${quoteText}` : '';
}

/**
 * The compose toolbar's marks (desktop's rich text toolbar, RichTextEditor.jsx, as light marks the
 * engine turns into the HTML part): `bold` and `italic` wrap the selection `start..end` in `**` or
 * `_`; `bullets` and `numbers` turn the lines the selection touches into `- ` or `1. ` items, or
 * back when they all are already; `link` makes `[selection](url)` (the address itself with nothing
 * selected). Answers the new text and the selection to put back.
 */
export function applyMark(text, start, end, kind, url = '') {
  const s = Math.min(start, end);
  const e = Math.max(start, end);
  const picked = text.slice(s, e);
  if (kind === 'bold' || kind === 'italic') {
    const m = kind === 'bold' ? '**' : '_';
    return { text: `${text.slice(0, s)}${m}${picked}${m}${text.slice(e)}`, start: s + m.length, end: e + m.length };
  }
  if (kind === 'link') {
    const label = picked || url;
    const link = `[${label}](${url})`;
    return { text: `${text.slice(0, s)}${link}${text.slice(e)}`, start: s + link.length, end: s + link.length };
  }
  const from = text.lastIndexOf('\n', s - 1) + 1;
  const nl = text.indexOf('\n', Math.max(e - 1, from));
  const to = e > s && text[e - 1] === '\n' ? e - 1 : (nl === -1 ? text.length : nl);
  const lines = text.slice(from, to).split('\n');
  const marker = kind === 'bullets' ? /^- / : /^\d+\. /;
  const off = lines.every((l) => marker.test(l));
  const next = lines.map((l, i) => (off ? l.replace(marker, '') : `${kind === 'bullets' ? '- ' : `${i + 1}. `}${l}`)).join('\n');
  return { text: `${text.slice(0, from)}${next}${text.slice(to)}`, start: from, end: from + next.length };
}
