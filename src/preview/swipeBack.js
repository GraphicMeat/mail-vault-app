// Back by gesture, for the whole phone: a swipe back, and Android's system Back.
// Neither keeps a list of open screens. Every Back button carries `data-nav-back`; the gesture
// presses the one on screen, so it does exactly what the button does (a thread selection is
// cancelled first, settings go up one level) and works wherever there is a Back button.
//
// An open mail lies over the list it came from, so it is dragged as iOS does it: from anywhere in
// the mail, 1:1 with the finger, the list moving in underneath, and it leaves at the finger's speed
// or comes home. Other screens have nothing under them to show: there the swipe starts at the
// leading edge and a chevron follows it.
import { AXIS_SLOP, backOutcome, createAxisLock, createVelocityTracker, findScrollableX, inEdgeZone } from '../mobile/gestures/recognizers.js';
import { isRtl, settle } from '../mobile/gestures/motion.js';

const LAYER = 'dialog, [role="dialog"], [role="alertdialog"]';
const MODAL = 'dialog[open], [aria-modal="true"]';
const FIELD = 'input, textarea, select, audio, video, [contenteditable="true"]';
const OPEN_MAIL = '[data-mail-pane=reading]:not([hidden], [data-split-mail]) > [data-mail-reader]';
/** How far the list starts off to the side, as a share of the width (UIKit's is about this). */
const PARALLAX = 0.3;
const SETTLE_RANGE = [150, 320];

const drawn = (el) => el.getClientRects().length > 0 && !el.closest('[aria-hidden="true"], [inert]')
  && getComputedStyle(el).visibility !== 'hidden';

/** The Back button of the dialog `from` is in (else of the top open one, else of the page), or null.
 *  A screen's header comes before its content, so the last one drawn is the innermost level. */
export function findBack(from = null) {
  const layer = from?.closest?.(LAYER) || [...document.querySelectorAll(MODAL)].filter(drawn).pop() || null;
  return [...document.querySelectorAll('[data-nav-back]')]
    .filter((el) => !el.disabled && el.closest(LAYER) === layer && drawn(el)).pop() || null;
}

/** The open mail and the list under it, when `back` is the button that closes that mail. */
function findSlide(back, rtl) {
  const reader = back.closest(LAYER) ? null : document.querySelector(OPEN_MAIL);
  if (!reader || reader.contains(back) || !drawn(reader)) return null;
  const pane = reader.parentElement;
  return {
    pane, reader, rtl, dx: 0, list: pane.querySelector(':scope > [data-mail-list]'),
    width: reader.getBoundingClientRect().width || window.innerWidth,
  };
}

const shifts = ({ rtl, width }, dx) => {
  const sign = rtl ? -1 : 1;
  return [`translate3d(${sign * dx}px, 0, 0)`, `translate3d(${sign * (dx - width) * PARALLAX}px, 0, 0)`];
};

function place(slide, dx) {
  slide.dx = dx;
  slide.pane.setAttribute('data-swiping', '');
  [slide.reader, slide.list].forEach((el, i) => {
    if (!el) return;
    el.style.transition = 'none';
    el.style.transform = shifts(slide, dx)[i];
  });
}

function clear(slide) {
  slide.stop?.();
  slide.pane.removeAttribute('data-swiping');
  for (const el of [slide.reader, slide.list]) {
    if (el) Object.assign(el.style, { transition: '', transform: '' });
  }
}

/** Carries on to `dx` at the finger's speed. */
function glide(slide, dx, velocity, done) {
  slide.stop?.();
  const left = Math.abs(dx - slide.dx);
  // settle's curve starts four times as fast as its average: this duration starts it at `velocity`.
  const speed = Math.max(0, velocity * Math.sign(dx - slide.dx));
  const ms = Math.min(SETTLE_RANGE[1], Math.max(SETTLE_RANGE[0], speed ? 4 * left / speed : SETTLE_RANGE[1]));
  const [reader, list] = shifts(slide, dx);
  const stopList = settle(slide.list, list, undefined, ms);
  const stopReader = settle(slide.reader, reader, done, ms);
  slide.stop = () => { stopList?.(); stopReader?.(); };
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
  // The mail let go of and still moving: `leaving` once it is on its way out.
  let moving = null;
  // Speed is measured between the touches' own times: a busy page delivers them late and in bunches.
  let time = 0;
  const strays = new WeakSet();

  const outcome = () => backOutcome({ dx: g.dx, width: g.slide?.width || window.innerWidth, velocity: g.velocity.velocity() });

  const goHome = (slide, velocity = 0) => {
    if (!slide.dx) { clear(slide); return; }
    moving = slide;
    slide.leaving = false;
    glide(slide, 0, velocity, () => { moving = null; clear(slide); });
  };
  const leave = (slide) => {
    moving = null;
    slide.stop?.();
    findBack(slide.from)?.click();
    // React has drawn the list by the next frame. A mail still there was not closed: Back
    // cancelled its selection instead.
    requestAnimationFrame(() => {
      if (g?.slide?.reader === slide.reader) return;
      if (slide.reader.isConnected && slide.pane.dataset.mailPane === 'reading') goHome(slide);
      else clear(slide);
    });
  };

  const release = (commit) => {
    if (!g) return;
    const { slide, hint, from, claimed, velocity } = g;
    const speed = velocity.velocity();
    g = null;
    hint?.remove();
    if (!slide) {
      if (commit) findBack(from)?.click();
    } else if (commit) {
      moving = slide;
      Object.assign(slide, { from, leaving: true });
      glide(slide, slide.width, speed, () => leave(slide));
    } else if (claimed || slide.dx) goHome(slide, speed);
  };

  // `frame`: the mail body's iframe. Its touches never reach the page, and count from its own
  // corner, which moves with the mail: every point is taken to the page's.
  const watch = (doc, frame = null) => {
    const point = (e) => {
      const { clientX, clientY } = e.touches[0];
      const corner = frame?.getBoundingClientRect();
      return { x: clientX + (corner?.left || 0), y: clientY + (corner?.top || 0) };
    };
    const selecting = () => doc.getSelection?.()?.isCollapsed === false;
    // Whether a swipe may start in the middle of the mail, on `el`.
    const free = (el) => {
      if (el.closest?.(FIELD) || (window.visualViewport?.scale || 1) > 1.01) return false;
      const wide = findScrollableX(el, null, (n) => doc.defaultView.getComputedStyle(n));
      return !wide || Math.abs(wide.scrollLeft) < 1;
    };

    const start = (e) => {
      time = e.timeStamp;
      release(false);
      if (e.touches.length !== 1) return;
      if (moving?.leaving) leave(moving);
      const { x, y } = point(e);
      const rtl = isRtl();
      const from = frame || e.target;
      const back = findBack(from);
      if (!back) return;
      // Caught on its way home: it stays under the finger, from where it is.
      const caught = moving;
      if (caught) {
        moving = null;
        caught.stop?.();
        const off = caught.reader.getBoundingClientRect().left - caught.pane.getBoundingClientRect().left;
        place(caught, Math.max(0, rtl ? -off : off));
      }
      const slide = caught || findSlide(back, rtl);
      const edge = inEdgeZone(x, window.innerWidth, rtl);
      if (!edge && !caught && !(slide?.reader.contains(from) && free(e.target))) return;
      const lock = createAxisLock();
      lock.down(x, y);
      const velocity = createVelocityTracker(() => time);
      velocity.add(0);
      g = { from, rtl, edge, slide, caught: !!caught, base: slide?.dx || 0, lock, velocity, x, y, raw: 0, dx: 0, claimed: false, hint: null };
      // What the finger landed on can be replaced under it (a body arriving): its later touches
      // still go to the removed element, and no longer pass through the document.
      const { target } = e;
      const stray = (type, fn) => target.addEventListener(type, (ev) => { if (!target.isConnected) fn(ev); }, { passive: false });
      if (!strays.has(target)) {
        strays.add(target);
        stray('touchmove', move);
        stray('touchend', end);
        stray('touchcancel', cancel);
      }
    };
    const move = (e) => {
      if (!g) return;
      if (e.touches.length !== 1) { release(false); return; }
      time = e.timeStamp;
      const { x, y } = point(e);
      const axis = g.lock.move(x, y);
      g.raw = (g.rtl ? -1 : 1) * (x - g.x);
      if (!g.claimed) {
        // The browser is scrolling with this touch, or it is not a swipe back.
        if (!e.cancelable || axis === 'y' || (axis && ((g.raw < 0 && !g.caught) || (!g.edge && selecting())))) {
          release(false);
          return;
        }
        // At the edge before the axis is certain too: once WebKit starts a scroll, the touch is no
        // longer ours. Inside the mail `touch-action` keeps sideways moves for us (responsive.css).
        if (g.edge && g.raw > Math.abs(y - g.y)) e.preventDefault();
        if (!axis) return;
        g.claimed = true;
        if (!g.slide) g.hint = createHint(g.rtl);
        // The finger landed on a row or a button: that press is off.
        e.target.dispatchEvent(new (doc.defaultView.PointerEvent || Event)('pointercancel', { bubbles: true, pointerType: 'touch' }));
      }
      if (e.cancelable) e.preventDefault();
      g.velocity.add(g.raw);
      // Less the slop, so it starts from rest instead of jumping to the finger.
      g.dx = Math.max(0, g.base + g.raw - Math.sign(g.raw) * Math.min(AXIS_SLOP, Math.abs(g.raw)));
      if (g.slide) {
        g.dx = Math.min(g.slide.width, g.dx);
        place(g.slide, g.dx);
        return;
      }
      g.hint.style.setProperty('--pull', String(Math.min(1, g.dx / (window.innerWidth / 3))));
      g.hint.toggleAttribute('data-ready', outcome() === 'commit');
    };
    const end = (e) => {
      if (!g) return;
      time = e.timeStamp;
      // Where it is now, so a finger that stopped before lifting has no speed left.
      g.velocity.add(g.raw);
      release(g.claimed && outcome() === 'commit');
    };
    const cancel = () => release(false);
    const add = (type, fn) => {
      doc.addEventListener(type, fn, { capture: true, passive: false });
      // A frame's listeners go with its document; holding them would keep every mail read.
      if (!frame) stops.push(() => doc.removeEventListener(type, fn, true));
    };
    add('touchstart', start);
    add('touchmove', move);
    add('touchend', end);
    add('touchcancel', cancel);
  };

  watch(document);
  // A new mail is a new document in the frame.
  const seen = new WeakSet();
  const watchFrame = (frame) => {
    const doc = frame.contentDocument;
    if (!doc || seen.has(doc)) return;
    seen.add(doc);
    // The mail the finger was on is gone, and its touches with it.
    if (g?.from === frame) release(false);
    watch(doc, frame);
  };
  // A frame's load does not bubble, but it is captured.
  const loaded = ({ target }) => { if (target.tagName === 'IFRAME') watchFrame(target); };
  document.addEventListener('load', loaded, true);
  // Load waits for every image in the mail, and the mail can be read long before.
  // ponytail: a slow poll; nothing in the parent says when a frame's document has been created.
  const early = setInterval(() => {
    for (const frame of document.getElementsByTagName('iframe')) {
      if (frame.contentDocument?.URL === 'about:srcdoc') watchFrame(frame);
    }
  }, 250);
  return () => {
    g?.hint?.remove();
    const slide = g?.slide || moving;
    g = null;
    moving = null;
    if (slide) clear(slide);
    clearInterval(early);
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
