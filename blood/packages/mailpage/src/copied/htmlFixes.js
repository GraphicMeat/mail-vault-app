// Pure string work on a mail's HTML, copied from MailVault src/utils/emailIframeTemplate.js (see README).
// No DOM: runs in any JS engine.
import { suppressDarkScheme } from './darkScheme.js';
import { revealRootCss } from './hiddenRoot.js';

// Only unwrap when the string really is a whole document. A reply that quotes
// another mail carries the quoted message's <html><body> *inside* a blockquote —
// unwrapping that returns the quote and drops what the sender actually wrote.
// Greedy match so a nested </body> can't truncate a genuine document either.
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

// Changed from getEmailBodyContent: the page links bare addresses itself (linkify.js needs a DOM), and
// the rules that show a hidden page are given apart, for the head: after an unclosed comment they are lost.
export function mailContent(html) {
  if (!html) return { body: '', reveal: '' };
  const body = (isDocument(html) ? insideBody(html) : null) ?? html;
  return { body, reveal: revealRootCss(body) };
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

// No CSP stops a document from sending itself elsewhere, and a <meta http-equiv="refresh"> works in
// a body too. The start tag becomes another void element that shows nothing, so the markup around
// it parses as before.
export const disarmMeta = (html) => (html ? html.replace(/<meta(?=[\s/>])/gi, '<param') : html);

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
