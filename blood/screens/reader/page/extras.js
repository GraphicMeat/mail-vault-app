// What the reader adds inside a mail's own page, before packages/mailpage's script: the cover of private mode, the marks
// of a search, and what a right click or a double click landed on. `readerOptions` is the argument build.mjs wraps it in.
/* global readerOptions */
import { buildNameDictionary } from './copied/piiDetector.js';
import { PII_CLASS, redactTree } from './copied/redactDom.js';

const root = document.documentElement;
const bodyOf = () => Object.getOwnPropertyDescriptor(Document.prototype, 'body').get.call(document);
const host = window.webkit?.messageHandlers?.host;
const post = (message) => host?.postMessage?.(message);

// ---- Private mode: today's src/utils/iframePrivacyRedact.js. The originals live here, never in the page. ----
let texts = new Map();
let attrs = new Map();
const cover = () => root.style.setProperty('opacity', '0', 'important');
function unmask() {
  for (const [span, original] of texts) {
    const parent = span.parentNode;
    if (!parent) continue;
    parent.replaceChild(Document.prototype.createTextNode.call(document, original), span);
    parent.normalize();
  }
  for (const [el, saved] of attrs) for (const [name, value] of saved) el.setAttribute(name, value);
  texts = new Map();
  attrs = new Map();
}
/** Fails closed: what could not be masked stays covered. */
function privacy(on, names) {
  cover();
  clearMarks();
  unmask();
  if (on) {
    try {
      redactTree(bodyOf(), buildNameDictionary({ names }), {
        onText: (span, original) => texts.set(span, original),
        onAttr: (el, name, original) => {
          const saved = attrs.get(el) || new Map();
          if (!saved.has(name)) saved.set(name, original);
          attrs.set(el, saved);
        },
      });
    } catch (e) { console.error('[reader] masking', e); return; }
  }
  root.style.removeProperty('opacity');
  mark(terms);
  post({ type: 'masked', on });
}

// ---- The words searched for: today's src/utils/iframeSearchHighlight.js ----
let terms = readerOptions.terms || [];
const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA']);
function clearMarks() {
  for (const m of document.querySelectorAll('mark.mv-search-hit')) {
    const parent = m.parentNode;
    parent.replaceChild(Document.prototype.createTextNode.call(document, m.textContent), m);
    parent.normalize();
  }
}
function mark(next) {
  terms = next;
  clearMarks();
  const body = bodyOf();
  if (!body || !terms.length || root.style.opacity === '0') return 0;
  const re = new RegExp(terms.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
  const walker = Document.prototype.createTreeWalker.call(document, body, 4, {
    acceptNode: (n) => (n.data.trim() && !SKIP.has(n.parentNode?.nodeName) && !n.parentNode?.closest?.(`.${PII_CLASS}`) ? 1 : 2),
  });
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  let hits = 0;
  for (const node of nodes) {
    const parts = [];
    let last = 0;
    for (const m of node.data.matchAll(re)) {
      if (m.index > last) parts.push(node.data.slice(last, m.index));
      const el = Document.prototype.createElement.call(document, 'mark');
      el.className = 'mv-search-hit';
      el.textContent = m[0];
      parts.push(el);
      last = m.index + m[0].length;
      hits += 1;
    }
    if (!parts.length) continue;
    if (last < node.data.length) parts.push(node.data.slice(last));
    node.replaceWith(...parts);
  }
  return hits;
}

// ---- As wide as its words: a bubble of plain text (`.mv-fit`) ----
let fitted = 0;
function fit() {
  const width = Math.ceil(document.querySelector('.mv-fit')?.getBoundingClientRect().width || 0);
  if (width === fitted) return;
  fitted = width;
  post({ type: 'width', width });
}
// Listened to before the page folds anything, so it looks once that is done.
const soon = () => setTimeout(fit, 0);
addEventListener('load', soon, true);
addEventListener('resize', soon);
addEventListener('click', soon);

// ---- Selecting past the edge: the program scrolls, and the selection goes on under the pointer, which rests ----
let drag = null;
let pulls = 0;
const letGo = () => { drag = null; clearInterval(pulls); };
addEventListener('mousedown', (e) => {
  letGo();
  if (e.button !== 0) return;
  drag = { x: e.clientX, y: e.clientY };
  pulls = setInterval(() => { if (drag && !getSelection().isCollapsed) post({ type: 'pull', y: drag.y }); }, 50);
}, true);
addEventListener('mousemove', (e) => { if (!drag) return; if (e.buttons & 1) drag = { x: e.clientX, y: e.clientY }; else letGo(); }, true);
addEventListener('mouseup', letGo, true);
function pulled(by) {
  if (!drag) return;
  drag.y += by;
  const to = Document.prototype.caretRangeFromPoint?.call(document, drag.x, Math.min(Math.max(drag.y, 1), innerHeight - 1));
  if (to) getSelection().extend(to.startContainer, to.startOffset);
}

// ---- What the program asks for and hears ----
Object.defineProperty(window, 'readerPage', { value: Object.freeze({ privacy, mark, pulled, all: () => { getSelection().selectAllChildren(bodyOf()); } }) });
if (readerOptions.privacy) cover();
document.addEventListener('DOMContentLoaded', () => {
  if (readerOptions.privacy) privacy(true, readerOptions.names || []);
  else mark(terms);
  soon();
});
// Only the mail's own pictures: one from outside would have to be fetched again, around what decided whether it may load.
const pictureAt = (target) => {
  const src = target?.closest?.('img')?.getAttribute('src') || '';
  return /^data:image\/[a-z0-9.+-]+;base64,/i.test(src) ? src : '';
};
addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const link = e.target?.closest?.('a[href]');
  post({ type: 'menu', x: e.clientX, y: e.clientY, link: link ? link.href : '', image: pictureAt(e.target), text: String(getSelection() || '') });
}, true);
addEventListener('dblclick', (e) => {
  const image = e.target?.closest?.('a[href]') ? '' : pictureAt(e.target);
  if (image) post({ type: 'picture', image });
  else if (fitted && !String(getSelection() || '').trim()) post({ type: 'open' });
}, true);
