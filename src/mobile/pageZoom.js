// The page's pinch zoom (WKWebView zooms the whole web view, the mail frame with it). A page left
// zoomed after a message closes is put back to its own scale: the viewport is capped at 1 for a
// moment, which makes WebKit snap back, then the page's own viewport returns so a pinch works again.
// The page's own viewport is read once, before any cap, so a second reset while one is under way
// can never keep the cap.

const SETTLE_MS = 300;
let own = null;
let ownOf = null;
let pending = null;

/** Snaps a zoomed page back to scale 1. `viewport`: the visual viewport (its `scale`). */
export function resetPageZoom(viewport = typeof window !== 'undefined' ? window.visualViewport : null) {
  if (pending) return pending;
  const meta = typeof document !== 'undefined' ? document.querySelector('meta[name="viewport"]') : null;
  if (!meta || !viewport || !(viewport.scale > 1.001)) return Promise.resolve();
  if (ownOf !== meta) {
    ownOf = meta;
    own = meta.getAttribute('content') || '';
  }
  meta.setAttribute('content', `${own}, maximum-scale=1`);
  pending = new Promise((done) => {
    setTimeout(() => {
      meta.setAttribute('content', own);
      pending = null;
      done();
    }, SETTLE_MS);
  });
  return pending;
}
