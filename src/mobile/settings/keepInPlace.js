// A settings change keeps the control that made it where the finger left it. WebKit has no scroll
// anchoring (overflow-anchor), so a change that reflows the page above the control (a font that
// resizes the samples, a section that opens, a stored value that arrives with the engine's reply)
// slid the control up or down the screen. For a short while after a tap or a change, the body
// takes any shift of that control back from its scroll; the next touch lets go at once, so the
// user's own scrolling is never fought.

/** How long (ms) a shift is still taken back: the engine's reply and the render after it land well inside. */
const HOLD_MS = 900;
const STEP_MS = 16;

/** Starts holding controls in place in `scroller`; returns the stop. */
export function keepInPlace(scroller) {
  let timer = null;
  const release = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const hold = (event) => {
    const el = event.target;
    if (!el?.getBoundingClientRect || !scroller.contains(el)) return;
    release();
    const top = el.getBoundingClientRect().top;
    const until = Date.now() + HOLD_MS;
    const step = () => {
      timer = null;
      if (!el.isConnected) return;
      const shift = el.getBoundingClientRect().top - top;
      if (Math.abs(shift) >= 1) scroller.scrollTop += shift;
      if (Date.now() < until) timer = setTimeout(step, STEP_MS);
    };
    timer = setTimeout(step, STEP_MS);
  };
  const opts = { capture: true, passive: true };
  scroller.addEventListener('click', hold, true);
  scroller.addEventListener('change', hold, true);
  scroller.addEventListener('touchstart', release, opts);
  scroller.addEventListener('pointerdown', release, opts);
  scroller.addEventListener('wheel', release, opts);
  return () => {
    release();
    scroller.removeEventListener('click', hold, true);
    scroller.removeEventListener('change', hold, true);
    scroller.removeEventListener('touchstart', release, opts);
    scroller.removeEventListener('pointerdown', release, opts);
    scroller.removeEventListener('wheel', release, opts);
  };
}
