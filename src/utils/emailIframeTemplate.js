import { t } from '../i18n/index.js';
import { linkifyHtml } from './linkify';
import { suppressDarkScheme } from '../shared/darkScheme';
import { revealRootCss } from '../shared/hiddenRoot';
import { CODE_FONT, CODE_LOOK, lookCss } from './codeLook';
// Shared iframe template for rendering HTML email bodies.
//
// Baseline is always LIGHT (white bg, dark text). This gives Dark Reader a
// clean set of colors to invert from when the app is in dark mode. We set
// `color-scheme: light` so UA-painted widgets stay light, and we neutralize the
// mail's own dark-scheme rules (see neutralizeEmailDarkScheme) — together those
// keep Dark Reader the single source of truth for dark mode.
//
// Kept separate from ChatBubbleView's iframe (transparent bg, per-bubble tint).

// Only unwrap when the string really is a whole document. A reply that quotes
// another mail carries the quoted message's <html><body> *inside* a blockquote —
// unwrapping that returns the quote and drops what the sender actually wrote.
// Greedy match so a nested </body> can't truncate a genuine document either.
const REVEAL_STYLE = '<style data-mv-reveal="">';
// Both read the sender's text on the UI thread, so each passes over it once.
function isDocument(html) {
  const part = /\s+|<!doctype[^>]*>|<\?xml[^>]*\?>|<!--|<(?:html|head|body)[\s>]/iy;
  for (let m = part.exec(html); m; m = part.exec(html)) {
    if (m[0] === '<!--') {
      const end = html.indexOf('-->', part.lastIndex);
      if (end < 0) return false;
      part.lastIndex = end + 3;
    } else if (/^<[hb]/i.test(m[0])) return true;
  }
  return false;
}

/** What a whole document's <body> holds, or null without a closed one. */
function insideBody(html) {
  const open = html.search(/<body/i);
  const start = open < 0 ? 0 : html.indexOf('>', open) + 1;
  if (!start) return null;
  let end = -1;
  for (const m of html.matchAll(/<\/body>/gi)) end = m.index;
  return end < start ? null : html.slice(start, end);
}


//
// Every reader takes its body through here, so this is also where a bare
// address in the text becomes a link (linkifyHtml): before the tracker and
// link-safety scans, which then see those links like any other. A mail whose own
// CSS hides the whole page gets the rules that show it again (hiddenRoot.js).
export function getEmailBodyContent(html) {
  if (!html) return '';
  const content = (isDocument(html) ? insideBody(html) : null) ?? html;
  const reveal = content.includes(REVEAL_STYLE) ? '' : revealRootCss(content);
  return linkifyHtml(content) + (reveal ? `${REVEAL_STYLE}${reveal}</style>` : '');
}

// Dark Reader overrides inline styles from a stylesheet rule
// (`[data-darkreader-inline-color] { color: var(--darkreader-inline-color) !important }`).
// An `!important` declaration in the element's own `style` attribute outranks
// that rule — element-attached styles win over style rules of the same origin
// and importance — so a mail shipping `style="color:#000 !important"` keeps
// black text on Dark Reader's dark background and reads as invisible.
//
// Drop the priority from colour-carrying inline declarations only (dark mode
// only), so Dark Reader can win. Layout `!important`s are left alone: emails
// use them to beat webmail stylesheets, and removing them changes light mode.
const IMPORTANT_DECL = /(^|;)(\s*)([-a-zA-Z]+)(\s*:\s*[^;]*?)\s*!\s*important\s*(?=;|$)/g;
const COLOR_PROP = /(?:^|-)color$|^(?:background|fill|stroke)$/i;

export function stripInlineColorImportant(html) {
  if (!html || html.indexOf('!important') === -1) return html;
  const dropPriority = (css) => css.replace(
    IMPORTANT_DECL,
    (decl, sep, pad, prop, value) => (COLOR_PROP.test(prop) ? `${sep}${pad}${prop}${value}` : decl)
  );
  return html
    .replace(/style\s*=\s*"([^"]*)"/gi, (_m, css) => `style="${dropPriority(css)}"`)
    .replace(/style\s*=\s*'([^']*)'/gi, (_m, css) => `style='${dropPriority(css)}'`);
}

// Dark Reader darkens every light background by its own lightness, so a mail
// that layers #ffffff cards on a #f8f9fa page renders as a patchwork of
// slightly different dark boxes. In dark mode a neutral near-white background
// (every channel >= 224, channels within 16 of each other) becomes plain
// white, so Dark Reader paints all of them the one palette background.
// Tinted (#e8f0fe), mid and dark backgrounds keep their colour. Only
// `bgcolor`, and `background`/`background-color` in style attributes and
// <style> blocks, are touched: text that mentions a colour keeps its words.
const NEAR_WHITE_NAMES = new Set(['white', 'whitesmoke', 'snow', 'ghostwhite']);
const COLOR_TOKEN = /#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|\b[a-z]+\b/gi;
const BG_DECL = /(^|[;{\s"'])(background(?:-color)?\s*:\s*)([^;}"'<]*)/gi;

function toRgb(token) {
  const c = token.toLowerCase();
  if (NEAR_WHITE_NAMES.has(c)) return [255, 255, 255];
  if (c[0] === '#') {
    const h = c.slice(1);
    if (h.length === 3) return [...h].map((d) => parseInt(d + d, 16));
    if (h.length === 6) return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    if (h.length === 8 && h.slice(6) === 'ff') return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    return null;
  }
  const m = c.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/);
  if (!m) return null;
  if (m[4] !== undefined && parseFloat(m[4]) < (m[4].endsWith('%') ? 100 : 1)) return null;
  return [m[1], m[2], m[3]].map(Number);
}

function isNearWhite(token) {
  const rgb = toRgb(token);
  if (!rgb) return false;
  return Math.min(...rgb) >= 224 && Math.max(...rgb) - Math.min(...rgb) <= 16;
}

const flattenColor = (token) => (isNearWhite(token) ? '#ffffff' : token);
const flattenCss = (css) => css.replace(
  BG_DECL,
  (_m, lead, prop, value) => `${lead}${prop}${value.replace(COLOR_TOKEN, flattenColor)}`
);

export function flattenNearWhiteBackgrounds(html) {
  if (!html) return html;
  return html
    .replace(/(\sbgcolor\s*=\s*)(["']?)([^"'\s>]+)\2/gi, (_m, attr, q, v) => `${attr}${q}${flattenColor(v)}${q}`)
    .replace(/(style\s*=\s*")([^"]*)"/gi, (_m, open, css) => `${open}${flattenCss(css)}"`)
    .replace(/(style\s*=\s*')([^']*)'/gi, (_m, open, css) => `${open}${flattenCss(css)}'`)
    .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, open, css, close) => `${open}${flattenCss(css)}${close}`);
}

// A mail's own dark-mode CSS must never fire in the reading pane.
//
// `@media (prefers-color-scheme: dark)` reads the OS appearance. Neither
// `<meta name="color-scheme" content="light">` nor `:root { color-scheme:
// light }` changes what it matches — inside the frame it was true on every dark
// Mac, in both email themes. The newsletter shape that breaks on it flips only
// its BACKGROUNDS in dark mode (its text is already white by then, or it trusts
// the client): the card went #171717 while the text stayed #0d0d0d, which is
// black on black rendered light, and a design with no light colours left for
// Dark Reader to invert rendered dark.
//
// Rewriting the feature name leaves an unknown feature, so the query can never
// match, and every declaration inside the block is preserved for anyone reading
// the source. Only `<style>` elements are touched — their CSS and their own
// `media` attribute, which is the other place an ESP puts the query — so a mail
// that TALKS about `prefers-color-scheme: dark` in its prose keeps its words.
const STYLE_BLOCK = /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi;

export function neutralizeEmailDarkScheme(html) {
  if (!html || html.toLowerCase().indexOf('<style') === -1) return html;
  return html.replace(STYLE_BLOCK, (_m, open, css, close) =>
    suppressDarkScheme(open)
    + suppressDarkScheme(css)
    + close);
}

export { attachEmailIframeAutoSize, measureCollapsedEmailIframeHeight } from './emailIframeAutoSize.js';

// A per-render nonce for the frame's own inline scripts.
//
// The reading-pane frames run with `allow-scripts allow-same-origin`, which is
// no sandbox — the frame would run whatever the mail carries and reach the
// parent's IPC bridge. buildEmailIframeHtml pins a `script-src 'nonce-…'` CSP
// on the document, so ONLY scripts we stamp with this exact nonce run (Dark
// Reader, quote/signature folding); the mail's inline handlers and its own
// <script> tags never get it and are inert. A fresh value every render means a
// static email cannot pre-write the nonce into its markup to slip through.
export function emailScriptNonce() {
  const c = globalThis.crypto;
  if (c?.getRandomValues) {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    let s = '';
    for (const b of bytes) s += b.toString(16).padStart(2, '0');
    return s;
  }
  // No WebCrypto (never true in the WKWebView or in vitest's node) — a
  // non-guessable-enough fallback so the document still renders its scripts.
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

// Privacy mode's first-paint gate. The frame arrives with its body hidden and
// only applyPrivacyRedaction (iframePrivacyRedact.js) removes #mv-privacy-gate,
// after masking, so the real text never paints. The `html` opacity is there
// because a descendant's own `visibility: visible` (a responsive mail's
// show/hide rules) beats the body rule; nothing inside can undo an ancestor's
// opacity. Shared with ChatBubbleView, which builds its own document.
//
// Our own <html> also carries the opacity inline (PRIVACY_HTML_ATTR): an inline
// !important beats any !important in the mail's stylesheets, and a nested
// <html style> in the mail cannot replace an attribute that is already there.
// releasePrivacyGate removes both.
export const PRIVACY_GATE_ID = 'mv-privacy-gate';
export const PRIVACY_GATE_CSS = 'body{visibility:hidden!important}html{opacity:0!important}';
export const PRIVACY_GATE_HTML_STYLE = 'opacity:0!important';
export const PRIVACY_HTML_ATTR = ` style="${PRIVACY_GATE_HTML_STYLE}"`;
export const PRIVACY_FRAME_HEAD = `<style id="${PRIVACY_GATE_ID}">${PRIVACY_GATE_CSS}</style>
    <style>.mv-pii{filter:blur(5px);user-select:none}</style>`;

// What a mail body may never do to its frame, beside running script: frame another page (the app's
// own included), load a plugin, post a form, or move the base our own script addresses resolve on.
export const MAIL_FRAME_RULES = `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'">`;

// No CSP stops a document from sending itself elsewhere, and a <meta http-equiv="refresh"> works in
// a body too. Nor does one stop a <link rel="preconnect"> from reaching the sender as soon as the
// mail shows, external content held or not; the app's own policy refuses a mail's stylesheets anyway.
// The start tag becomes another void element that shows nothing, so the markup around it parses as
// before.
export const disarmHeadTags = (html) => (html ? html.replace(/<(?:meta|link)(?=[\s/>])/gi, '<param') : html);

// Build a complete HTML document for an email iframe.
//
// opts:
//   bodyHtml   — inner body HTML (CID-resolved). Any <script> or inline handler
//                the mail carries here is left verbatim and blocked by the CSP
//                below — this function no longer trusts the caller to have
//                stripped it (the old "script-free" precondition was never
//                enforced anywhere).
//   themeTag   — 'dark' | 'light'. Stamped into the document so srcDoc differs
//                per theme (forces iframe reload on theme switch so DR can
//                re-inject cleanly). Does NOT change the baseline colors.
//   extraHead  — optional raw HTML appended inside <head> (e.g. Dark Reader
//                script for standalone popup windows). App-authored scripts here
//                MUST carry `nonce` to run — pass the same value in.
//   extraBody  — optional raw HTML appended inside <body> (e.g. fold scripts).
//                Same nonce rule as extraHead.
//   nonce      — the CSP nonce for our own scripts; defaults to a fresh one.
//                Pass the value you gave getDarkReaderInlineScripts /
//                getQuoteFoldingScript / getSignatureFoldingScript so their
//                <script nonce> matches the policy.
//   tableMode  — 'preserve' (let emails own their table layout, default)
//              | 'clip'    (legacy: table-layout:fixed to clip overflow)
//   privacy    — hide the body until the parent's redaction pass has masked it
//                (useBodyPrivacy). See PRIVACY_FRAME_HEAD.
export function buildEmailIframeHtml({ bodyHtml, themeTag = 'light', extraHead = '', extraBody = '', nonce = emailScriptNonce(), tableMode = 'preserve', privacy = false } = {}) {
  const tableCss = tableMode === 'clip'
    ? 'table { table-layout: fixed; width: 100% !important; overflow: hidden; } td, th { overflow: hidden; text-overflow: ellipsis; }'
    : 'table { max-width: 100% !important; width: auto !important; }';

  // Inline `!important` colours outrank Dark Reader's override sheet — strip
  // their priority when DR is going to run (themeTag 'dark' is the single
  // signal every caller pairs with getDarkReaderInlineScripts()).
  // Neutral near-white backgrounds collapse to one white in dark mode, so Dark
  // Reader gives them one dark shade, not a patchwork.
  // The mail's own dark variant is suppressed in BOTH themes: rendered light it
  // paints black on black, rendered dark it leaves Dark Reader nothing light to
  // invert.
  const body = keepWordsWhole(keepImageProportions(neutralizeEmailDarkScheme(
    themeTag === 'dark' ? flattenNearWhiteBackgrounds(stripInlineColorImportant(disarmHeadTags(bodyHtml))) : disarmHeadTags(bodyHtml)
  )));

  // The CSP <meta> is the FIRST element in <head> so it governs everything that
  // follows — the mail's inline handlers and any <script> it carries in the
  // body. `script-src 'nonce-…'` (no 'unsafe-inline') means only our own nonced
  // scripts run; a nonce source expression also makes any 'unsafe-inline' the
  // parent policy would otherwise contribute inert, so this stands on its own
  // even for the file:// "Open in window" popup, which inherits no CSP at all.
  // MAIL_FRAME_RULES is a second policy. Images and styles are not constrained here — img/style/font stay exactly as the pane
  // rendered them before (the reading-pane frames still inherit the app CSP for
  // those). <meta charset> follows immediately, well inside WKWebView's 1024-byte
  // scan window, so file:// decoding is unaffected.
  return `<!DOCTYPE html>
<html data-mv-theme="${themeTag}"${privacy ? PRIVACY_HTML_ATTR : ''}>
  <head>
    <meta http-equiv="Content-Security-Policy" content="script-src 'nonce-${nonce}'">${MAIL_FRAME_RULES}
    <meta charset="UTF-8">
    <base target="_blank">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="color-scheme" content="light">
    <style>
      :root { color-scheme: light; }
      * { box-sizing: border-box; }
      html, body {
        margin: 0;
        padding: 0;
        background: #ffffff;
        color: #333333;
        /* Nothing here pans sideways: that move is the phone's swipe back. A mail wider than its
           frame does (data-mv-wide, emailIframeAutoSize.js). */
        touch-action: pan-y pinch-zoom;
      }
      body {
        padding: 24px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
        font-size: 14px;
        line-height: 1.6;
        word-wrap: break-word;
        overflow-wrap: break-word;
        overflow-x: hidden;
        max-width: 100%;
      }
      html[data-mv-wide], html[data-mv-wide] body { touch-action: pan-x pan-y pinch-zoom; }
      html[data-mv-wide] body { overflow: visible !important; }
      @media (max-width: 480px) { body { padding: 16px; } }
      img { max-width: 100%; height: auto; }
      * { overflow-wrap: break-word; word-wrap: break-word; }
      ${tableCss}
      pre, code { white-space: pre-wrap; overflow-x: auto; max-width: 100%; overflow-wrap: break-word; }
      /* Code the sender did not style still reads as code. :where() has no
         specificity, so any style the sender wrote wins. */
      :where(code, pre) { font-family: ${CODE_FONT}; font-size: 0.9em; }
      :where(code) { ${lookCss({ backgroundColor: CODE_LOOK.inline.backgroundColor, borderRadius: CODE_LOOK.inline.borderRadius, padding: CODE_LOOK.inline.padding })} }
      :where(pre) { ${lookCss({ backgroundColor: CODE_LOOK.block.backgroundColor, borderRadius: CODE_LOOK.block.borderRadius, padding: CODE_LOOK.block.padding })} }
      :where(pre code) { background-color: transparent; padding: 0; border-radius: 0; }
      blockquote { margin-left: 0; padding-left: 1em; border-left: 3px solid #ddd; overflow: hidden; }
    </style>
    ${extraHead}
    ${privacy ? PRIVACY_FRAME_HEAD : ''}
  </head>
  <body>${body}${extraBody}</body>
</html>`;
}

// Right-click context menu colors. DR's MutationObserver will catch the
// dynamically-appended menu and invert it in dark mode, so we always emit
// light colors here — DR is the single source of truth for theming inside
// the iframe.
export function getContextMenuColors() {
  return {
    menuBg: '#ffffff',
    menuBorder: '#d1d5db',
    menuShadow: '0 4px 12px rgba(0,0,0,.15)',
    itemColor: '#333333',
    itemHoverBg: '#f3f4f6',
  };
}

// Order and invoice templates set `word-break: break-word` (or `break-all`,
// `overflow-wrap: anywhere`) on cells. Each lets a column shrink to one letter,
// and our shrink-to-fit tables then do it ("453,00 €" printed downwards).
// Without them a column is at least as wide as its longest word. A mail with a
// very long word (a bare URL) keeps its rules, or that word would widen the
// table past the pane.
const SQUEEZE_RE = /(word-break\s*:\s*break-(?:word|all)|overflow-wrap\s*:\s*anywhere)(\s*!important)?/gi;
export function keepWordsWhole(html) {
  if (!html || !/break-(?:word|all)|anywhere/i.test(html)) return html;
  const text = html.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>|&nbsp;/g, ' ');
  if (/\S{40}/.test(text)) return html;
  return html.replace(SQUEEZE_RE, (rule) => (/^word-break/i.test(rule) ? 'word-break:normal' : 'overflow-wrap:break-word'));
}

// CSS lengths an aspect ratio can be built from. A relative width (%, em) has
// no fixed ratio to the height, so it is left alone.
const PX_PER = { px: 1, '': 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72, pc: 16 };
const toPx = (value) => {
  const m = String(value ?? '').trim().replace(/\s*!important$/i, '').match(/^(\d*\.?\d+)\s*([a-z]*)$/i);
  const per = m && PX_PER[m[2].toLowerCase()];
  return per ? +m[1] * per : null;
};
const IMG_TAG_RE = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const STYLE_ATTR_RE = /(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)')/i;
const WIDTH_ATTR_RE = /\swidth\s*=\s*["']?([^"'\s>]+)/i;

// An image whose inline style fixes its height keeps its shape when the frame
// narrows it. `img { max-width:100%; height:auto }` clamps the width, but an
// inline height outranks that sheet, so an Outlook or Power BI paste
// (`style="width:12.85in;height:5.9in"`) was squashed sideways. The height
// becomes `auto` and the sender's own width:height becomes the aspect ratio:
// an image the frame does not narrow lays out exactly as before, spacers
// included. An image with no width to pair with (a logo sized by height
// alone) has no ratio to keep and is left as sent.
export function keepImageProportions(html) {
  if (!html || !/<img\b/i.test(html)) return html;
  return html.replace(IMG_TAG_RE, (tag) => {
    const style = tag.match(STYLE_ATTR_RE);
    if (!style) return tag;
    const quote = style[2] !== undefined ? '"' : "'";
    const decls = (style[2] ?? style[3]).split(';');
    const find = (prop) => decls.findIndex(d => d.split(':')[0].trim().toLowerCase() === prop);
    const hi = find('height');
    if (hi < 0) return tag;
    const height = toPx(decls[hi].slice(decls[hi].indexOf(':') + 1));
    const wi = find('width');
    const width = wi >= 0
      ? toPx(decls[wi].slice(decls[wi].indexOf(':') + 1))
      : toPx(tag.match(WIDTH_ATTR_RE)?.[1]);
    if (!height || !width) return tag;
    decls[hi] = 'height:auto';
    while (decls.length && !decls[decls.length - 1].trim()) decls.pop();
    decls.push(`aspect-ratio:${+width.toFixed(2)} / ${+height.toFixed(2)}`);
    return tag.replace(STYLE_ATTR_RE, () => `${style[1]}${quote}${decls.join(';')}${quote}`);
  });
}
