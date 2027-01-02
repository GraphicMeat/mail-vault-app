// The page of the export dialog: it makes the files and shows them, the reader's own answer to today's
// src/services/export/exportService.js and src/components/export/ExportPreview.jsx. Nothing of a mail runs here: what is
// drawn lies in frames without scripts, and this page may load nothing by itself. A picture from outside is asked of the
// program ({type:'fetch'}), which asks the helper program.
import { buildThreadDocument } from './copied/export/exportHtml.js';
import { singleName, threadName, threadMemberName, pageName, attachmentFileName, dedupeNames } from './copied/export/exportNaming.js';
import { redactBodyForExport, redactLabel, redactMessageForExport, barText } from './copied/export/exportRedact.js';
import { sanitizeForExport } from './copied/export/exportSanitize.js';
import { mirrorRemoteAssets } from './copied/export/mirrorRemoteAssets.js';
import { measureMessageHeight, renderMessageToCanvas } from './copied/export/renderMessageToCanvas.js';
import { planPages, stitchPages } from './copied/export/imagePacker.js';
import { buildNameDictionary, maskText } from './copied/piiDetector.js';
import { replaceCidRefs } from './copied/cidRefs.js';
import { mailContent } from '../../../packages/mailpage/src/copied/htmlFixes.js';
import { esc } from './copied/export/exportDocument.js';
import { setWords } from './words.js';
import { forgetCard, socialCard } from './social.js';

const post = (message) => window.webkit?.messageHandlers?.host?.postMessage?.(message);
// ---- Pictures from outside, each asked for once ----
const assets = new Map();
const waiting = new Map();
let asked = 0;
const fetchAsset = (url, account) => {
  const key = `${account} ${url}`;
  if (!assets.has(key)) assets.set(key, new Promise((resolve, reject) => { const n = (asked += 1); waiting.set(n, { resolve, reject }); post({ type: 'fetch', n, url, account }); }));
  return assets.get(key);
};
function fetched(n, asset) {
  const one = waiting.get(n);
  waiting.delete(n);
  if (asset) one?.resolve(asset); else one?.reject(new Error('not there'));
}

const utf8 = (text) => { const bytes = new TextEncoder().encode(text); let out = ''; for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(out); };
const png = (canvas) => { const url = canvas.toDataURL('image/png'); return url.slice(url.indexOf(',') + 1); };
const plain = (text) => `<div style="white-space: pre-wrap; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; margin: 0;">${esc(text || '')}</div>`;
// No Google Fonts: the exported page would fetch them when it is opened.
const noFonts = (html) => (/fonts\.(?:googleapis|gstatic)\.com/i.test(html) ? html.replace(/<link\b[^>]*fonts\.(?:googleapis|gstatic)\.com[^>]*>/gi, '').replace(/@import\s+[^;]*fonts\.(?:googleapis|gstatic)\.com[^;]*;/gi, '') : html);
const stemOf = (name) => name.replace(/\.[^.]+$/, '');
const end = (name) => { const ext = /\.([a-z0-9]{1,8})$/i.exec(name || '')?.[1]; return ext ? `.${ext.toLowerCase()}` : ''; };

/** `order`: format, layout, mirror, redact ({style, names} or null), width, account, mailbox, words, messages; `social` for a picture to post. */
export async function build({ format, layout = 'single', mirror, redact, width, account, mailbox, words, messages, social, show }) {
  setWords(words);
  const bar = format === 'html';
  const stats = { mirrored: 0, failed: 0, pixelsRemoved: 0, bytes: 0 };
  for (const m of messages) stats.pixelsRemoved += m.removed || 0;
  const dict = redact && buildNameDictionary({ names: redact.names || [] });
  const all = messages.map((m) => ({ ...m, date: Object.assign(new Date(m.date), { stamp: m.stamp }) })).sort((a, b) => a.date - b.date);
  const ready = [];
  for (const m of all) {
    const { body: inside, reveal } = mailContent(replaceCidRefs(m.html || plain(m.text), (cid) => m.parts?.[cid]));
    const raw = noFonts(reveal ? `<style>${reveal}</style>${inside}` : inside);
    let body = sanitizeForExport(raw);
    if (mirror) { const done = await mirrorRemoteAssets(body, { fetchAsset: (url) => fetchAsset(url, m.accountEmail) }); body = done.html; for (const k in stats) stats[k] += done.stats[k] || 0; }
    const names = dedupeNames((m.files || []).map((f, i) => attachmentFileName({ filename: f.name, contentType: f.kind }, i)));
    const one = { message: m, doc: m, body, files: (m.files || []).map((f, i) => ({ name: redact ? `attachment-${i + 1}${end(f.name)}` : names[i], contentType: f.kind, base64: f.base64 })) };
    if (redact) {
      one.doc = redactMessageForExport(m, dict, { bar });
      one.message = redactMessageForExport(m, dict);
      one.body = redactBodyForExport(body, dict, { format });
    }
    ready.push(one);
  }
  const who = redact ? account && (bar ? barText : maskText)(account) : account;
  const where = redact ? mailbox && redactLabel(mailbox, dict, { bar }) : mailbox;
  const ext = bar ? 'html' : 'png';
  const base = ready.length === 1 ? singleName(ready[0].message, ext) : threadName(ready.map((r) => r.message), ext);
  if (bar) {
    const heights = [];
    for (const r of ready) heights.push(await measureMessageHeight({ message: r.doc, bodyHtml: r.body }));
    const html = buildThreadDocument({ messages: ready.map((r) => r.doc), bodies: ready.map((r) => r.body), attachments: ready.map((r) => r.files), heights, account: who, mailbox: where, stats });
    return { html, files: [{ name: base, base64: utf8(html) }], sidecars: [], lost: [] };
  }
  if (social) {
    const canvas = await socialCard(ready[0], social, { width, redact, dict, show });
    return { files: [{ name: base.replace(/\.png$/, ' - social.png'), base64: png(canvas) }], sidecars: [], lost: [], social: social.background?.type === 'transparent' ? 'clear' : 'card' };
  }
  const canvases = [];
  const drawn = [];
  const lost = [];
  for (const r of ready) {
    try { canvases.push(await renderMessageToCanvas({ message: r.doc, bodyHtml: r.body, account: who, mailbox: where, stats, redactStyle: redact?.style, width })); drawn.push(r); } catch { lost.push(r.message.subject); }
  }
  if (!canvases.length) throw new Error('render');
  const files = layout === 'separate'
    ? canvases.map((c, i) => ({ name: drawn.length === 1 ? singleName(drawn[0].message, ext) : threadMemberName(drawn[i].message, i, ext), base64: png(c) }))
    : stitchPages(canvases, planPages(canvases.map((c) => ({ width: c.width, height: c.height })))).map((c, i, pages) => ({ name: pageName(base, i + 1, pages.length), base64: png(c) }));
  const sidecars = [];
  const groups = new Map();
  drawn.forEach((r, i) => { const stem = stemOf(layout === 'separate' ? files[i].name : base); groups.set(stem, [...(groups.get(stem) || []), ...r.files]); });
  for (const [stem, list] of groups) dedupeNames(list.map((f) => f.name)).forEach((name, i) => sidecars.push({ stem, name, base64: list[i].base64 }));
  return { files, sidecars, lost };
}

// ---- The preview ----
const box = () => document.getElementById('box');
function show(made) {
  const into = box();
  into.replaceChildren();
  if (made.html != null) {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', '');
    frame.srcdoc = made.html;
    into.append(frame);
    return;
  }
  for (const f of made.files) { const img = new Image(); img.alt = ''; if (made.social) img.className = made.social; img.src = `data:image/png;base64,${f.base64}`; into.append(img); }
}
// One build at a time; what was asked for last wins.
let running = null;
let next = null;
// What is shown names people: it goes as soon as a masked one is asked for.
let bare = false;
async function run(order) {
  if (order.show && order.redact && bare) { box().replaceChildren(); bare = false; }
  if (running) { next = order.show ? order : next; if (!order.show) queued.push(order); return; }
  running = order;
  try {
    const made = await build(order);
    if (!order.show) post({ type: 'built', id: order.id, files: made.files, sidecars: made.sidecars, lost: made.lost });
    else if (!next) { show(made); bare = !order.redact; post({ type: 'shown', id: order.id }); }
  } catch (e) { if (!order.show || !next) { if (order.show) box().replaceChildren(); post({ type: 'unmade', id: order.id, show: !!order.show, why: String(e?.message || e) }); } }
  running = null;
  const after = queued.shift() || next;
  if (after === next) next = null;
  if (after) run(after);
}
const queued = [];
globalThis.exporter = { run, fetched, clear: () => { forgetCard(); box().replaceChildren(); } };
globalThis.exportBuild = build;
