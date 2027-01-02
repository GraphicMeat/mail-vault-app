// From MailVault src/utils/linkify.js and splitAddresses of src/utils/mailto.js (see README).
// Changed: linkifyDocument works on the page itself, not on a DOMParser copy of the mail.
import { hasAddressBody, hrefForUrl, trimUrl } from './linkUrls.js';

const ADDRESS_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}/g;

function splitAddresses(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(ADDRESS_RE)) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), address: null });
    out.push({ text: m[0], address: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), address: null });
  return out;
}

// Only these starts are ever linked, so a new link can only be http, https or mailto.
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'`]+/gi;
const SKIP = 'a,code,pre,style,script,textarea,title,noscript,button,select,option';

/** Text as runs `{ text, href }`, `href` null for plain text. Joined, the runs are the input. */
export function linkifyText(text) {
  if (typeof text !== 'string' || !text) return [];
  const out = [];
  const plain = (chunk) => {
    for (const seg of splitAddresses(chunk)) out.push({ text: seg.text, href: seg.address ? `mailto:${seg.address}` : null });
  };
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const url = trimUrl(m[0]);
    if (!hasAddressBody(url)) continue;
    if (m.index > last) plain(text.slice(last, m.index));
    out.push({ text: url, href: hrefForUrl(url) });
    last = m.index + url.length;
  }
  if (last < text.length) plain(text.slice(last));
  return out;
}

function soleHref(text) {
  const runs = linkifyText(text.trim());
  return runs.length === 1 ? runs[0].href : null;
}

/** Bare web and mail addresses under `body` become links, and an <a> with no href whose text is one gets it. */
export function linkifyDocument(doc, body) {
  for (const a of body.querySelectorAll('a:not([href])')) {
    const href = soleHref(a.textContent || '');
    if (href) a.setAttribute('href', href);
  }
  const walker = doc.createTreeWalker(body, 4 /* NodeFilter.SHOW_TEXT */);
  const nodes = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (/https?:\/\/|www\.|@/i.test(node.nodeValue) && !node.parentElement?.closest(SKIP)) nodes.push(node);
  }
  for (const node of nodes) {
    const runs = linkifyText(node.nodeValue);
    if (!runs.some((run) => run.href)) continue;
    const fragment = doc.createDocumentFragment();
    for (const run of runs) {
      if (!run.href) { fragment.append(doc.createTextNode(run.text)); continue; }
      const a = doc.createElement('a');
      a.setAttribute('href', run.href);
      a.textContent = run.text;
      fragment.append(a);
    }
    node.replaceWith(fragment);
  }
}
