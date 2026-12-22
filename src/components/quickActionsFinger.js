// A finger on the quick action wheel. A long press opens the wheel with the finger still down;
// a touch never hovers (its pointer stays with the element it started on), so this follows the
// finger itself: it finds the wedge under it (`wedgeAt`) and tells the wheel what a pointer
// entering and leaving would, by dispatching the mouse events React turns into onMouseEnter and
// onMouseLeave (`hotWedge`), so the centre label, the category arcs and their hover intent behave
// exactly as with a mouse. `data-hot` is the lit look (quick-actions.css).
//
// Lifting on a wedge runs it. Once the finger has moved off the press point, lifting anywhere but
// a wedge (back on the centre, or past the rim) picks nothing and closes the wheel (`onDismiss`).
// A lift that never moved leaves the wheel open for taps, and runs nothing even where the wheel,
// held off the screen's edge, already has a wedge under the finger (it is lit). A finger put on the
// open wheel later is followed the same way (`tap`, QuickActionsWheel.jsx). Shared by the desktop UI's rows
// (ui/workspace/MailGrid.jsx) and the phone's own lists (mobile/quickActions/RowWheel.jsx).

/** How far the finger travels before a lift off the wedges means "nothing". */
const STRAY_PX = 24;
/** How long after the lift the click the browser follows it with is still the hold's. */
export const CLICK_SHADOW_MS = 700;

/** Reach (px) over the hairline gaps between wedges and rings, so no spot on a ring lights nothing. */
const GAP_PX = 6;
const AROUND = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.7, 0.7], [-0.7, 0.7], [0.7, -0.7], [-0.7, -0.7]];

/** The wedge (or arc item) under a point, or null. A wedge's clip-path is its hit area; in a gap
 *  it is the one beside it, `current` before another. */
export function wedgeAt(x, y, doc = document, current = null) {
  if (!doc.elementFromPoint) return null;
  const hit = (dx, dy) => doc.elementFromPoint(x + dx, y + dy);
  const el = hit(0, 0);
  const wedge = el?.closest?.('.quick-action-radial-item');
  if (wedge || !el?.closest?.('.quick-actions-radial')) return wedge || null;
  const near = AROUND.map(([dx, dy]) => hit(dx * GAP_PX, dy * GAP_PX)?.closest?.('.quick-action-radial-item')).filter(Boolean);
  return near.includes(current) ? current : near[0] || null;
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
 * would open the message, or to the wedge under it by then), once, for `CLICK_SHADOW_MS`. The
 * click that runs the lifted-on wedge is a script's, and goes through.
 */
export function shadowNextClick(win = window, ms = CLICK_SHADOW_MS) {
  const done = () => {
    win.removeEventListener('click', onClick, true);
    clearTimeout(timer);
  };
  const onClick = (e) => {
    if (!e.isTrusted && e.target?.closest?.('.quick-action-radial-item')) return;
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
// blocks only while a wheel follows one. In capture, so the list's own handlers (pull to refresh)
// see that the touch is taken.
// ponytail: page-wide, so every touch scroll waits on this one-line handler; scope it to the list scrollers if scroll start ever lags.
let following = 0;
if (typeof document !== 'undefined') {
  document.addEventListener('touchmove', (e) => { if (following && e.cancelable) e.preventDefault(); }, { passive: false, capture: true });
}

/**
 * Follows the primary pointer, still down at `{x, y}`, until it lifts. `onHot(wedge)` on each new
 * wedge under it (a haptic tick); `onDismiss()` when it lifts off the wedges after moving. While it
 * is down nothing under the wheel scrolls or swipes. `tap`: what a finger put on the open wheel
 * landed on; its lift always counts, and following ends with it. Returns a stop function.
 */
export function followFinger({ x, y, onDismiss, onHot, tap = null, win = window }) {
  const doc = win.document;
  let hot = null;
  let down = true;
  let strayed = !!tap;
  let at = [x, y];
  let frame = 0;
  const root = doc.documentElement;
  root.classList.add('mv-wheel-open');
  /** Lights the wedge under the finger; true when that is another one. */
  const look = () => {
    const next = wedgeAt(...at, doc, hot);
    if (next === hot) return false;
    hot = hotWedge(hot, next);
    return !!hot;
  };
  const move = (e) => {
    if (!down || !e.isPrimary) return;
    e.stopPropagation();
    if (Math.hypot(e.clientX - x, e.clientY - y) > STRAY_PX) strayed = true;
    at = [e.clientX, e.clientY];
    if (look()) onHot?.(hot);
  };
  // The wheel is drawn after the press that opens it: light what is already under the finger then.
  const first = (tries) => {
    if (!down) return;
    if (tries && !doc.querySelector('.quick-actions-radial')) frame = win.requestAnimationFrame(() => first(tries - 1));
    else look();
  };
  const release = () => {
    if (down) following--;
    down = false;
  };
  const lift = (e, run) => {
    if (!down || !e.isPrimary) return;
    release();
    e.stopPropagation();
    if (!tap) shadowNextClick(win);
    const el = hot;
    hot = hotWedge(hot, null);
    if (tap) stop();
    if (!strayed) return;
    if (run && el) el.click();
    else onDismiss?.();
  };
  const up = (e) => lift(e, true);
  const cancel = (e) => lift(e, false);
  win.addEventListener('pointermove', move, true);
  win.addEventListener('pointerup', up, true);
  win.addEventListener('pointercancel', cancel, true);
  following++;
  // The lift runs the wedge itself: the browser's own click after it would be a second one.
  tap?.addEventListener('touchend', (e) => { if (e.cancelable) e.preventDefault(); }, { once: true, passive: false });
  function stop() {
    release();
    win.cancelAnimationFrame?.(frame);
    win.removeEventListener('pointermove', move, true);
    win.removeEventListener('pointerup', up, true);
    win.removeEventListener('pointercancel', cancel, true);
    root.classList.remove('mv-wheel-open');
    hot = hotWedge(hot, null);
  }
  if (tap) look();
  else frame = win.requestAnimationFrame(() => first(10));
  return stop;
}
