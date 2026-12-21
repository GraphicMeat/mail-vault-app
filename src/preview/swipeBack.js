// Back by gesture, for the whole phone: a swipe from the leading edge, and Android's system Back.
// Neither keeps a list of open screens. Every Back button carries `data-nav-back`; the gesture
// presses the one on screen, so it does exactly what the button does (a thread selection is
// cancelled first, settings go up one level) and works wherever there is a Back button.
import { backOutcome, createAxisLock, createVelocityTracker, inEdgeZone } from '../mobile/gestures/recognizers.js';
import { isRtl } from '../mobile/gestures/motion.js';

const LAYER = 'dialog, [role="dialog"], [role="alertdialog"]';
const MODAL = 'dialog[open], [aria-modal="true"]';

const drawn = (el) => el.getClientRects().length > 0 && !el.closest('[aria-hidden="true"], [inert]')
  && getComputedStyle(el).visibility !== 'hidden';

/** The Back button of the dialog `from` is in (else of the top open one, else of the page), or null.
 *  A screen's header comes before its content, so the last one drawn is the innermost level. */
export function findBack(from = null) {
  const layer = from?.closest?.(LAYER) || [...document.querySelectorAll(MODAL)].filter(drawn).pop() || null;
  return [...document.querySelectorAll('[data-nav-back]')]
    .filter((el) => !el.disabled && el.closest(LAYER) === layer && drawn(el)).pop() || null;
}

/** The chevron that follows the finger; `data-ready` once letting go would go back. */
function createHint(rtl) {
  const el = document.createElement('div');
  el.className = 'swipe-back-hint';
  el.setAttribute('aria-hidden', 'true');
  el.dataset.side = rtl ? 'right' : 'left';
  document.body.appendChild(el);
  // The top layer, so it also shows over an open <dialog>.
  if (el.showPopover) {
    el.popover = 'manual';
    el.showPopover();
  }
  return el;
}

/** Watches the page and every mail frame in it. Returns the function that stops it. */
export function watchSwipeBack() {
  const stops = [];
  let g = null;

  const reset = () => {
    g?.hint?.remove();
    g = null;
  };
  const outcome = () => backOutcome({ dx: g.dx, width: window.innerWidth, velocity: g.velocity.velocity() });

  // `frame`: the mail body's iframe. Its touches never reach the page, and count from its own corner.
  const watch = (doc, frame = null) => {
    const start = (e) => {
      reset();
      if (e.touches.length !== 1) return;
      const { clientX, clientY } = e.touches[0];
      const rtl = isRtl();
      if (!inEdgeZone(clientX + (frame?.getBoundingClientRect().left || 0), window.innerWidth, rtl)) return;
      const from = frame || e.target;
      if (!findBack(from)) return;
      const lock = createAxisLock();
      lock.down(clientX, clientY);
      g = { from, rtl, lock, velocity: createVelocityTracker(), x: clientX, y: clientY, dx: 0, hint: null };
    };
    const move = (e) => {
      if (!g) return;
      const { clientX, clientY } = e.touches[0];
      const axis = g.lock.move(clientX, clientY);
      if (axis === 'y' || e.touches.length !== 1) { reset(); return; }
      // Before the axis is certain too: once WebKit starts a scroll, the touch is no longer ours.
      if (e.cancelable && Math.abs(clientX - g.x) > Math.abs(clientY - g.y)) e.preventDefault();
      if (axis !== 'x') return;
      if (!g.hint) {
        g.hint = createHint(g.rtl);
        // The finger landed on a row or a button: that press is off.
        e.target.dispatchEvent(new (doc.defaultView.PointerEvent || Event)('pointercancel', { bubbles: true, pointerType: 'touch' }));
      }
      g.dx = Math.max(0, (g.rtl ? -1 : 1) * (clientX - g.x));
      g.velocity.add(g.dx);
      g.hint.style.setProperty('--pull', String(Math.min(1, g.dx / (window.innerWidth / 3))));
      g.hint.toggleAttribute('data-ready', outcome() === 'commit');
    };
    const end = () => {
      if (!g) return;
      const back = g.hint && outcome() === 'commit' ? findBack(g.from) : null;
      reset();
      back?.click();
    };
    const add = (type, fn) => {
      doc.addEventListener(type, fn, { capture: true, passive: false });
      // A frame's listeners go with its document; holding them would keep every mail read.
      if (!frame) stops.push(() => doc.removeEventListener(type, fn, true));
    };
    add('touchstart', start);
    add('touchmove', move);
    add('touchend', end);
    add('touchcancel', reset);
  };

  watch(document);
  // A frame's load does not bubble, but it is captured. A new mail is a new document in the frame.
  const seen = new WeakSet();
  const loaded = ({ target }) => {
    const doc = target.tagName === 'IFRAME' && target.contentDocument;
    if (!doc || seen.has(doc)) return;
    seen.add(doc);
    watch(doc, target);
  };
  document.addEventListener('load', loaded, true);
  return () => {
    reset();
    document.removeEventListener('load', loaded, true);
    stops.forEach((off) => off());
  };
}

/**
 * Android's Back (button or gesture) walks the WebView's history and leaves the app when there is
 * none. One spare entry is kept while a Back button is on screen, so Back presses that instead.
 * ponytail: sheets without a Back button are not covered; mark their close button if they should be.
 */
export function watchSystemBack() {
  let spare = false;
  let queued = 0;
  const check = () => {
    queued = 0;
    if (spare || !findBack()) return;
    window.history.pushState({ mvBack: true }, '');
    spare = true;
  };
  const queue = () => { queued ||= setTimeout(check, 100); };
  const back = () => {
    spare = false;
    findBack()?.click();
    queue();
  };
  const observer = new MutationObserver(queue);
  observer.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('popstate', back);
  queue();
  return () => {
    observer.disconnect();
    clearTimeout(queued);
    window.removeEventListener('popstate', back);
  };
}
