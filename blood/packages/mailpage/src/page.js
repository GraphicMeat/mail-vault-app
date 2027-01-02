// Runs inside the built page: links, folds, height, selection. `mailPageOptions` is the argument build.mjs wraps it in.
/* global mailPageOptions */
import {
  isDarkBackground, quoteFoldTargets, SIGNATURE_TOGGLE_CSS, signatureFoldTargets, styleQuoteToggle,
} from './copied/foldDetection.js';
import { linkifyDocument } from './copied/linkify.js';

const { signature, labels } = mailPageOptions;
const root = document.documentElement;
// A mail element named `body` or `createElement` hides document's own, so they are asked by the prototype.
const call = (name) => (...args) => Document.prototype[name].apply(document, args);
const doc = {
  get body() { return Object.getOwnPropertyDescriptor(Document.prototype, 'body').get.call(document); },
  querySelectorAll: call('querySelectorAll'),
  createElement: call('createElement'),
  createTextNode: call('createTextNode'),
  createDocumentFragment: call('createDocumentFragment'),
  createTreeWalker: call('createTreeWalker'),
};

// In a frame (dist/thread.html) the page around it tells the program.
const host = window.webkit?.messageHandlers?.host;
function post(message) {
  if (window.parent !== window) window.parent.postMessage(message, '*');
  else host?.postMessage?.(message);
}

let posted = 0;
function measure() {
  const body = doc.body;
  if (!body) return;
  // As tall as its content whatever the mail says, so the window's height is not in the measure.
  for (const el of [root, body]) {
    el.style.setProperty('height', 'auto', 'important');
    el.style.setProperty('min-height', '0', 'important');
    el.style.setProperty('max-height', 'none', 'important');
  }
  // The program scrolls. Only a mail wider than the view pans, sideways (4: rounding, a stray border).
  const wide = body.scrollWidth - body.clientWidth > 4;
  root.toggleAttribute('data-mv-wide', wide);
  root.style.setProperty('overflow', wide ? 'auto hidden' : 'hidden', 'important');
  // Not root.scrollHeight: that is never less than the window.
  const box = root.getBoundingClientRect();
  const height = Math.ceil(Math.max(box.height, body.getBoundingClientRect().top - box.top + body.scrollHeight));
  if (height === posted) return;
  posted = height;
  post({ type: 'height', height });
}

function addToggle(el, toggle, draw) {
  const set = (open) => { el.style.display = open ? '' : 'none'; draw(open); };
  set(false);
  toggle.addEventListener('click', () => {
    const open = el.style.display === 'none';
    set(open);
    post({ type: 'fold', open });
    measure();
  });
  el.parentNode.insertBefore(toggle, el);
}

function foldQuotes() {
  for (const el of quoteFoldTargets(doc)) {
    el.dataset.quoteFolded = 'true';
    const toggle = doc.createElement('div');
    toggle.dataset.quoteToggle = 'true';
    styleQuoteToggle(toggle, isDarkBackground(getComputedStyle(doc.body).backgroundColor));
    addToggle(el, toggle, (open) => {
      toggle.textContent = open ? `\u25BE ${labels.hideQuote}` : '\u22EF';
      toggle.title = open ? labels.hideQuote : labels.showQuote;
    });
  }
}

function foldSignatures() {
  if (signature === 'always-show') return;
  for (const el of signatureFoldTargets(doc)) {
    el.dataset.sigFolded = 'true';
    if (signature === 'always-hide') { el.style.display = 'none'; continue; }
    const toggle = doc.createElement('div');
    toggle.dataset.sigToggle = 'true';
    toggle.style.cssText = SIGNATURE_TOGGLE_CSS;
    addToggle(el, toggle, (open) => {
      toggle.textContent = open ? `\u25BE ${labels.hideSignature}` : `\u25B8 ${labels.showSignature}`;
    });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  // One odd mail must not cost the height: without it the page stays closed.
  for (const step of [() => linkifyDocument(doc, doc.body), foldQuotes, foldSignatures]) {
    try { step(); } catch (e) { console.error('[mailpage]', e); }
  }
  measure();
  new ResizeObserver(measure).observe(doc.body);
});
// Capturing, so each picture's load counts too: a covered web view may not run its observers.
window.addEventListener('load', measure, true);
window.addEventListener('resize', measure);

let selected = '';
let timer = 0;
document.addEventListener('selectionchange', () => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const text = String(window.getSelection() || '');
    if (text === selected) return;
    selected = text;
    post({ type: 'selection', text });
  }, 50);
});
