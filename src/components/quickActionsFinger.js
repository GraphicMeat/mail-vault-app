// A finger on the quick action wheel. A long press opens the wheel with the finger still down;
// a touch never hovers (its pointer stays with the element it started on), so this follows the
// finger itself: it finds the wedge under it (`wedgeAt`) and tells the wheel what a pointer
// entering and leaving would, by dispatching the mouse events React turns into onMouseEnter and
// onMouseLeave (`hotWedge`), so the centre label, the category arcs and their hover intent behave
// exactly as with a mouse. `data-hot` is the lit look (quick-actions.css).
//
// Lifting on a wedge runs it. Once the finger has moved off the press point, lifting anywhere but
// a wedge (back on the centre, or past the rim) picks nothing and closes the wheel (`onDismiss`).
// A lift that never moved leaves the wheel open for taps. Shared by the desktop UI's rows
// (ui/workspace/MailGrid.jsx) and the phone's own lists (mobile/quickActions/RowWheel.jsx).

/** How far the finger travels before a lift off the wedges means "nothing". */
const STRAY_PX = 24;
/** How long after the lift the click the browser follows it with is still the hold's. */
export const CLICK_SHADOW_MS = 700;

/** The wedge (or arc item) under a point, or null. A wedge's clip-path is its hit area. */
export function wedgeAt(x, y, doc = document) {
  const el = doc.elementFromPoint ? doc.elementFromPoint(x, y) : null;
  return el && el.closest ? el.closest('.quick-action-radial-item') : null;
}

/** Moves the hot wedge from `prev` to `next` (either may be null); returns `next`. */
export function hotWedge(prev, next) {
  if (prev === next) return next;
  if (prev) prev.removeAttribute('data-hot');
  if (next) next.setAttribute('data-hot', '');
  const MouseEventCtor = (prev || next).ownerDocument.defaultView.MouseEvent;
  // React derives enter and leave from mouseout (its relatedTarget is where the pointer went) and
  // from a mouseover that comes from nowhere.
  if (prev) prev.dispatchEvent(new MouseEventCtor('mouseout', { bubbles: true, relatedTarget: next }));
  else next.dispatchEvent(new MouseEventCtor('mouseover', { bubbles: true, relatedTarget: null }));
  return next;
}

/**
 * Swallows the click that follows the finger lifting (the browser sends it to the row, which
 * would open the message), once, for `CLICK_SHADOW_MS`. The lifted-on wedge's own click goes
 * through.
 */
export function shadowNextClick(win = window, ms = CLICK_SHADOW_MS) {
  const done = () => {
    win.removeEventListener('click', onClick, true);
    clearTimeout(timer);
  };
  const onClick = (e) => {
    if (e.target?.closest?.('.quick-action-radial-item')) return;
    e.stopPropagation();
    e.preventDefault();
    done();
  };
  const timer = setTimeout(done, ms);
  win.addEventListener('click', onClick, true);
  return done;
}

// A touch's scroll is decided when it lands: with no blocking touchmove listener then, the
// browser sends the rest of that touch uncancelable, scrolls the list under the wheel and cancels
// the pointer, so the finger stops following. One listener, in place before any finger lands,
// blocks only while a wheel follows one.
// ponytail: page-wide, so every touch scroll waits on this one-line handler; scope it to the list scrollers if scroll start ever lags.
let following = 0;
if (typeof document !== 'undefined') {
  document.addEventListener('touchmove', (e) => { if (following && e.cancelable) e.preventDefault(); }, { passive: false });
}

/**
 * Follows the primary pointer, still down at `{x, y}`, until it lifts. `onHot(wedge)` on each new
 * wedge under it (a haptic tick); `onDismiss()` when it lifts off the wedges after moving. While it
 * is down nothing under the wheel scrolls or swipes. Returns a stop function.
 */
export function followFinger({ x, y, onDismiss, onHot, win = window }) {
  const doc = win.document;
  let hot = null;
  let down = true;
  let strayed = false;
  const root = doc.documentElement;
  root.classList.add('mv-wheel-open');
  const move = (e) => {
    if (!down || !e.isPrimary) return;
    e.stopPropagation();
    if (Math.hypot(e.clientX - x, e.clientY - y) > STRAY_PX) strayed = true;
    const next = wedgeAt(e.clientX, e.clientY, doc);
    if (next !== hot) {
      hot = hotWedge(hot, next);
      if (hot) onHot?.(hot);
    }
  };
  const release = () => {
    if (down) following--;
    down = false;
  };
  const lift = (e, run) => {
    if (!down || !e.isPrimary) return;
    release();
    e.stopPropagation();
    shadowNextClick(win);
    const el = hot;
    hot = hotWedge(hot, null);
    if (run && el) el.click();
    else if (strayed) onDismiss?.();
  };
  const up = (e) => lift(e, true);
  const cancel = (e) => lift(e, false);
  win.addEventListener('pointermove', move, true);
  win.addEventListener('pointerup', up, true);
  win.addEventListener('pointercancel', cancel, true);
  following++;
  return () => {
    release();
    win.removeEventListener('pointermove', move, true);
    win.removeEventListener('pointerup', up, true);
    win.removeEventListener('pointercancel', cancel, true);
    root.classList.remove('mv-wheel-open');
    hot = hotWedge(hot, null);
  };
}
