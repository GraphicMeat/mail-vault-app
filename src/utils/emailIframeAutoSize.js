// Sizing an email iframe to its document (no desktop imports: the phone's
// reader uses it too, and its bundle must not reach desktop modules).
import { watchSelectionDrag } from './selectionAutoscroll.js';

// Content height of an email iframe document, VALID ONLY WITH THE FRAME
// COLLAPSED. That precondition is the whole contract — see
// attachEmailIframeAutoSize, the only caller.
//
// At its real height the frame cannot be measured against itself. The root box
// is never smaller than the frame's own viewport, and a body sized in `%` or
// `vh` (`html, body { height: 100% }` is standard email boilerplate) is not
// either: both report the number we last wrote, so every pass adds `pad` again
// and the frame grows without end.
//
// What breaks that loop is measuring at a height we did NOT derive from the
// content — not reaching zero. The caller writes `1px`, but the frame's own
// inline `min-height` (100 in the viewer and in a thread) floors it there, so
// a `%` body reports that same floor on every pass instead of the number we
// just wrote, and the height settles. Don't "fix" the floor away on the
// strength of the word collapsed: a real 1px frame would be a much larger
// shrink for the pane's scroll position to survive, and that is measured
// behaviour, not theory.
//
// Read the ROOT box, not the body box. Half the page inset sits on `html`, and
// a first child's margin collapses through a mail's own `body{margin:0}` and
// out of the body box entirely — both are inside the root box and outside the
// body's, and both left the document taller than the frame it was sized to.
//
// One content height is in neither root number: a body held to the frame
// (`html, body { height: 100% }`) scrolls the rest inside itself, as the locked
// root leaves it its own scroller. Its scroll height, from where it starts, is
// counted too; for any other body that ends inside the root box.
export function measureCollapsedEmailIframeHeight(doc) {
  const root = doc?.documentElement;
  if (!root) return 0;
  const box = root.getBoundingClientRect?.();
  const bodyTop = (doc.body?.getBoundingClientRect?.().top || 0) - (box?.top || 0);
  return Math.ceil(Math.max(
    box?.height || 0,
    bodyTop + (doc.body?.scrollHeight || 0),
    root.scrollHeight || 0,
    root.offsetHeight || 0
  ));
}

// Keep an email frame exactly as tall as its document, for its whole life.
//
// The reading pane is the one scroller. A frame that is shorter than its own
// document scrolls internally — a scrollbar inside the pane's scrollbar. Load
// events and a couple of timers can't hold that: images finishing decode,
// remote images, web fonts and Dark Reader all change the height seconds after
// the last timer would have fired. A ResizeObserver on the body follows all of
// them, so the timers are gone.
//
// Every measure collapses the frame first, so the document is never measured
// against a height we wrote ourselves — see measureCollapsedEmailIframeHeight.
//
// A mail wider than the frame (a table that will not fold) is marked `data-mv-wide` on its root:
// its root then scrolls sideways (emailIframeTemplate.js too), and only there, as the same move on
// any other mail is the phone's swipe back.
//
// Returns a detach function. `pad` covers sub-pixel rounding in the measure.
// `scrollX` locks only the vertical axis: a mail wider than a phone's screen
// still pans sideways inside its frame while the page scrolls it down.
const WIDE_SLACK = 4; // rounding, a stray border
const isWide = (body) => !!body && body.scrollWidth - body.clientWidth > WIDE_SLACK;

export function attachEmailIframeAutoSize(iframe, { minHeight = 0, pad = 8, scrollX = false } = {}) {
  if (!iframe) return () => {};
  let observer = null;
  let applied = -1;
  let measuring = false;
  let watched = null; // the document whose selection drags scroll the pane

  const docOf = () => {
    try {
      return iframe.contentDocument || iframe.contentWindow?.document || null;
    } catch {
      return null; // frame detached or not same-origin yet
    }
  };

  // Collapse, measure, apply — one synchronous block. Reading layout forces
  // style and layout, not a paint, so nothing renders at the collapsed height
  // and there is no flicker. Same trick the HTML export uses
  // (services/export/exportHtml.js). The frame's inline `min-height` floors
  // the collapse — see measureCollapsedEmailIframeHeight for why that is the
  // property that matters, and why it is fine.
  const measure = () => {
    // The collapse resizes the body we observe. A synchronous delivery would
    // re-enter here with the frame still collapsed and never come back out.
    if (measuring) return;
    const doc = docOf();
    if (!doc?.documentElement) return;
    measuring = true;
    lockRoot(doc);
    const was = iframe.style.height;
    // A pane that shrinks clamps its own scrollTop: the reader was thrown to the
    // top of the message every time a late image resized the frame. The frame's
    // box keeps its height meanwhile. Writing scrollTop back instead ends the
    // scroll under a finger on iOS.
    const box = iframe.parentElement;
    const boxMin = box?.style.minHeight;
    if (box) box.style.minHeight = `${box.offsetHeight}px`;
    try {
      iframe.style.height = '1px';
      const height = measureCollapsedEmailIframeHeight(doc);
      const next = height ? Math.max(height + pad, minHeight) : 0;
      // Only write on a real change; otherwise put back exactly what we
      // collapsed from.
      if (!next || next === applied) {
        iframe.style.height = was;
      } else {
        applied = next;
        iframe.style.height = next + 'px';
      }
    } finally {
      if (box) box.style.minHeight = boxMin;
      measuring = false;
    }
  };

  // The frame is sized to its document, so the document must never scroll on
  // its own. A mail whose content tracks the frame (`min-height: 100vh`, `%`
  // heights) lands a few px taller than the frame it was measured against;
  // without this lock that overflow is a scrollbar inside the pane's scrollbar.
  // Locked on the root, `!important`, so the mail's own `html { overflow }`
  // cannot undo it. Per document: a reload brings a fresh root.
  // A wide mail pans sideways on the root: WebKit gives the finger to no other box in a frame.
  const lockRoot = (doc) => {
    const root = doc?.documentElement;
    if (!root?.style) return;
    const wide = isWide(doc.body);
    root.toggleAttribute?.('data-mv-wide', wide);
    if (scrollX) root.style.setProperty('overflow-y', 'hidden', 'important');
    else root.style.setProperty('overflow', wide ? 'auto hidden' : 'hidden', 'important');
  };

  // Re-point the observer at whichever document the frame is showing now.
  const observe = () => {
    const doc = docOf();
    lockRoot(doc);
    const body = doc?.body;
    if (!body) return;
    if (watched !== doc) { watched = doc; watchSelectionDrag(iframe, doc); }
    observer?.disconnect();
    const Observer = globalThis.ResizeObserver;
    if (!Observer) return;
    observer = new Observer(measure);
    observer.observe(body);
  };

  const onLoad = () => { applied = -1; observe(); measure(); };

  // The quote/signature fold scripts post from inside the frame when the user
  // folds something. The height they report is their own body box, taken at
  // the frame's current height — take the message as a signal and measure it
  // ourselves. Without the source check, one message's fold resized every
  // other frame on screen: thread view mounts one per message.
  const onMessage = (e) => {
    if (e.source !== iframe.contentWindow) return;
    if (e.data?.type === 'iframe-resize') measure();
  };

  iframe.addEventListener('load', onLoad);
  window.addEventListener('message', onMessage);
  observe();
  measure();

  return () => {
    iframe.removeEventListener('load', onLoad);
    window.removeEventListener('message', onMessage);
    observer?.disconnect();
    observer = null;
  };
}
