import { domToCanvas } from 'modern-screenshot';
import { buildMessageDocument, EXPORT_WIDTH_PX, EXPORT_SCALE } from './exportDocument';
import { trace } from './exportTrace';
import { getActiveBodyRenderer } from '../../components/email/bodyRendererRegistry';
import { collectWords } from './social/wordHits';

// The export frame gets no allow-scripts unless the caller asks (`sandbox`).
// Quotes and signatures are expanded, or already left out of the body (a
// social card's Hide quoted text), by building the document that way, so
// there is nothing left for a script to do, and an email's own script must
// not run just because we are rendering it. The one asker is a dark social
// card, which pins a nonce-only CSP so just Dark Reader's own tags can run.
const SANDBOX = 'allow-same-origin';

// A srcdoc frame that never fires `load` would hang an export with no way
// out, so the wait is bounded. 10 s is far past any inline document — the body
// is already data: URIs by the time it gets here, so nothing is on the network
// — and it is the only reason this function can be driven under jsdom, which
// sets the srcdoc attribute but never navigates the frame at all.
export const FRAME_LOAD_TIMEOUT_MS = 10_000;

// Same reasoning, one step later, and for the same document: an <img> the
// webview cannot resolve — a host that never answers, a cid: whose bytes were
// never filled in — leaves the frame LOADING, and everything that waits on a
// finished document then waits forever. `fonts.ready` does not settle for a
// document that is still loading, and `decode()` never settles for the image
// itself. Both waits are worth making, neither is worth hanging on: an export
// short of one image beats a dialog that never comes back.
export const SETTLE_TIMEOUT_MS = 5_000;

export async function settleDocument(doc, timeoutMs = SETTLE_TIMEOUT_MS) {
  const settled = Promise.all([
    doc.fonts?.ready,
    ...[...doc.images].map(img => (img.decode ? img.decode().catch(() => {}) : null)),
  ]);
  let timer;
  await Promise.race([
    settled,
    new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
}

// `width`: the frame's CSS width, the document's column (buildMessageDocument).
export async function mountExportFrame(html, { loadTimeoutMs = FRAME_LOAD_TIMEOUT_MS, sandbox = SANDBOX, width = EXPORT_WIDTH_PX } = {}) {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', sandbox);
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.cssText =
    `position:fixed;left:-10000px;top:0;width:${width}px;height:1000px;border:0;visibility:hidden`;
  document.body.appendChild(iframe);

  const dispose = () => iframe.remove();

  try {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, loadTimeoutMs);
      iframe.addEventListener('load', () => { clearTimeout(timer); resolve(); }, { once: true });
      iframe.srcdoc = html;
    });

    const doc = iframe.contentDocument;
    trace('frame-loaded', { images: doc.images.length });

    // Whether a scrollbar takes layout space is a property of the MACHINE, not
    // of the mail: on a Mac set to always-show scrollbars the frame's usable
    // width is 15px under EXPORT_WIDTH_PX, the column overflows it, and the
    // scrollbars are rasterized into the PNG along with the cut-off edge.
    // Hidden here so the measurement and the canvas agree everywhere.
    doc.documentElement.style.overflow = 'hidden';

    // Everything that changes layout has to settle before the height is read,
    // or the frame is measured mid-load and the bottom of the mail is cut off.
    await settleDocument(doc);
    trace('images-decoded', { srcs: [...doc.images].map(i => i.currentSrc || i.src).slice(0, 5) });

    // Collapse before measuring. scrollHeight on a frame TALLER than its
    // content returns the frame's own height — the Task 0 probe rasterized
    // 1000 px of padding that way and produced two byte-identical PNGs for two
    // different inputs.
    iframe.style.height = '1px';
    const height = Math.max(
      doc.documentElement.scrollHeight,
      doc.body.scrollHeight,
      1,
    );
    iframe.style.height = `${height}px`;

    return { iframe, doc, height, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

export async function measureMessageHeight({ message, bodyHtml, loadTimeoutMs }) {
  const frame = await mountExportFrame(buildMessageDocument({ message, bodyHtml }), { loadTimeoutMs });
  const { height } = frame;
  frame.dispose();
  return height;
}

// modern-screenshot creates its canvas in the node's own document: the export
// frame's. Blink (WebView2, so every Windows export) drops the backing store
// of a canvas whose frame is removed, and the frame is removed right after
// this returns, so the PNG came out blank. WebKit keeps it, which is why the
// Mac never showed it. Copied into the app's document before the frame goes.
function adopt(canvas) {
  const copy = document.createElement('canvas');
  copy.width = canvas.width;
  copy.height = canvas.height;
  copy.getContext('2d').drawImage(canvas, 0, 0);
  return copy;
}

// `onCloneNode`: handed to the rasterizer, which calls it with the cloned
// tree before drawing (a social card's belt-and-braces redaction pass).
// `part`, `theme`, `extraHead`, `extrasHtml`: see buildMessageDocument. `sandbox`: the
// frame's sandbox tokens. `backgroundColor`: what the canvas is filled with
// behind the document. `beforeCapture(doc)`: awaited once the frame is
// measured, before it is rasterized (a dark card waits for Dark Reader).
// `width`: the column in CSS px (default EXPORT_WIDTH_PX), for the document,
// the frame and the canvas alike. `palette`: the Appearance palette, for an
// alternative renderer's dark body (the frame path gets it through extraHead).
// `wantWords`: the canvas carries `mvWords`, every word's rects (wordHits).
export async function renderMessageToCanvas({
  message, bodyHtml, account, mailbox, stats, redactStyle, loadTimeoutMs, onCloneNode,
  part, theme, extraHead, extrasHtml, sandbox, backgroundColor = '#ffffff', beforeCapture, width, palette, hideTo, wantWords = false,
}) {
  const columnWidth = Number.isFinite(width) && width > 0 ? Math.round(width) : EXPORT_WIDTH_PX;
  const html = buildMessageDocument({
    message, bodyHtml, account, mailbox, stats, redactStyle, part, theme, extraHead, extrasHtml, hideTo,
    ...(columnWidth !== EXPORT_WIDTH_PX ? { width: columnWidth } : {}),
  });
  // An alternative renderer draws the whole document itself. Only the body of a
  // dark card is dark for it; the header's dark is CSS in the document. Null is
  // "could not draw this": the message fails (exportService lists it) and no
  // hidden frame is mounted in this mode (overview A10).
  const alt = getActiveBodyRenderer();
  if (alt?.rasterize) {
    const canvas = await alt.rasterize({
      html, width: columnWidth, scale: EXPORT_SCALE, dark: theme === 'dark' && part === 'body',
      palette, onCloneNode, backgroundColor,
    });
    if (!canvas) throw new Error('blitz_export_failed');
    return canvas;
  }
  const frame = await mountExportFrame(html, { loadTimeoutMs, width: columnWidth, ...(sandbox ? { sandbox } : {}) });
  try {
    if (beforeCapture) await beforeCapture(frame.doc);
    // Where each word sits, measured on the laid-out frame (the alternative renderer has no frame: no words).
    const words = wantWords ? collectWords(frame.doc, EXPORT_SCALE) : null;
    const withWords = (canvas) => { if (words) canvas.mvWords = words; return canvas; };
    // font:false and a short timeout are load-bearing, not tuning: the Task 0
    // probe measured 30,277 ms with the defaults versus 3,887 ms with these,
    // for byte-identical output. The export document uses system fonts only,
    // so there is nothing for font embedding to contribute.
    const options = {
      scale: EXPORT_SCALE, backgroundColor,
      width: columnWidth, height: frame.height,
      font: false, timeout: 3000,
      // The rasterizer drops the root's own margin, and a <body> without one gets the browser's 8px:
      // the mail sat 8px in, cut at the far edges, beside a strip nothing painted (WebKit).
      style: { margin: '0' },
      ...(onCloneNode ? { onCloneNode } : {}),
    };
    trace('dom-to-canvas', { visibility: document.visibilityState });
    try {
      const canvas = await domToCanvas(frame.doc.body, options);
      trace('canvas', { w: canvas.width, h: canvas.height });
      return withWords(adopt(canvas));
    } catch (first) {
      trace('canvas-retry', { error: String(first?.message || first) });
      // Known WebKit flake: the first foreignObject rasterize of a document can
      // come back empty or throw. One retry, then it is a real failure.
      return withWords(adopt(await domToCanvas(frame.doc.body, options)));
    }
  } finally {
    frame.dispose();
  }
}
