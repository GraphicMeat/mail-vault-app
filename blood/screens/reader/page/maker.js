// The reader's hidden page: it turns a mail's HTML into the document of the mail's own web view. The HTML is only ever a
// string here. `make(order)` posts {type:"made", id, html}, or {type:"unmade", id} when it could not.
import { replaceCidRefs } from './copied/cidRefs.js';
// Text made by build.mjs, already safe inside a <script>.
import extras from 'text:extras';

// Today's LINK_ALERT_STYLE (src/services/bodyScan.js).
const LINKS = `a[data-link-alert]::before{display:inline!important;margin-right:3px!important;font-size:.9em!important;cursor:help!important;content:"\\26A0"!important}
a[data-link-alert="red"]::before{color:#ef4444!important}a[data-link-alert="yellow"]::before{color:#f59e0b!important}
a[data-link-alert]{outline-offset:2px!important;border-radius:2px!important}
a[data-link-alert="red"]{outline:2px solid rgba(239,68,68,.3)!important}a[data-link-alert="yellow"]{outline:2px solid rgba(245,158,11,.3)!important}`;
const OURS = 'mark.mv-search-hit{background:#ffd54f;color:#000;border-radius:2px;padding:0 1px}.mv-pii{filter:blur(5px);user-select:none}';
// A picture of the mail itself that isn't here (its bytes can't be had, or no part has that id): a quiet tint in its place, as
// large as the mail wants it, and no broken picture.
const empty = (w, h) => `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" rx="6" fill="#888" fill-opacity=".14"/></svg>`)}`;
const side = (tag, name) => Number(new RegExp(`\\s${name}\\s*=\\s*["']?(\\d{1,4})["'\\s/>]`, 'i').exec(tag)?.[1]) || 0;
const MISSING = /((?:src|background)\s*=\s*["']?\s*|url\(\s*["']?\s*)cid:[^"'\s)>]+/gi;
const quiet = (html) => html
  .replace(/<img\b[^>]*>/gi, (tag) => tag.replace(MISSING, (_, before) => before + empty(side(tag, 'width') || side(tag, 'height') || 48, side(tag, 'height') || side(tag, 'width') || 48)))
  .replace(MISSING, (_, before) => before + empty(48, 48));
const json = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

/** `order`: what mailPage.build takes, and id, parts (Content-ID to data: URL), privacy, names, terms. */
export function makePage({ id, parts = {}, privacy = false, names = [], terms = [], css = '', ...order }) {
  const html = quiet(replaceCidRefs(order.html || '', (cid) => parts[cid]));
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const built = globalThis.mailPage.build({ ...order, html, nonce });
  // The first script is ours and in the head, before anything of the mail.
  const at = built.indexOf(`<script nonce="${nonce}">`);
  const mine = `<style>${LINKS}\n${OURS}\n${css}</style><script nonce="${nonce}">(${extras})(${json({ privacy, names, terms })})</script>`;
  return built.slice(0, at) + mine + built.slice(at);
}
globalThis.make = (order) => {
  const post = (message) => window.webkit?.messageHandlers?.host?.postMessage?.(message);
  try { post({ type: 'made', id: order.id, html: makePage(order) }); } catch (e) { post({ type: 'unmade', id: order.id, why: String(e) }); }
};
globalThis.makePage = makePage;
