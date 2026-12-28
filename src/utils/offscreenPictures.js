// ── offscreenPictures: no animated picture runs in a window nobody can see ──
//
// WebKit leaves one blocked thread behind for an animated picture (WebP, GIF) every time it frees
// memory, and a page over about 1.5 GB is asked to every 30 seconds. At 512 threads the page stops for
// good, and the window opens black (2026-12-28: a lesson's art, in a window hidden overnight). A picture
// with `visibility: hidden` leaves none. Nothing tells an animated picture from a still one, so all are
// hidden: the app's by the rule in controls.css, a mail's through the root of its frame.
//
// Only a window that goes out of sight is acted on: one that starts hidden never began to animate.
// Desktop only: iOS suspends the page itself, and takes the app switcher's picture on this same event.
//
// A window left open on screen piles them up too. After ten minutes without input, a still copy is laid
// over each picture of the open mail and the picture itself hidden; the first input undoes it. The app's
// own art rests by itself (components/tips/TipArt.jsx).

const ATTR = 'data-offscreen';
let away = false;
let captures = 0;
// What was hidden by hand, with the inline value to give back.
const hiddenByUs = new Map();
const IDLE_MS = 10 * 60_000;
const INPUT = ['pointermove', 'pointerdown', 'keydown', 'wheel'];
const stills = []; // the undo of each still copy
let lastInput = 0;

const hideOne = (el) => {
  if (hiddenByUs.has(el)) return;
  hiddenByUs.set(el, [el.style.getPropertyValue('visibility'), el.style.getPropertyPriority('visibility')]);
  el.style.setProperty('visibility', 'hidden', 'important');
};

// An export's frame is hidden itself and is being drawn into a file.
const frames = () => [...document.querySelectorAll('iframe')].filter((frame) => frame.style.visibility !== 'hidden');

function rest() {
  for (const frame of frames()) {
    const doc = frame.contentDocument;
    if (!doc?.documentElement) continue;
    const { scrollX, scrollY, devicePixelRatio: scale = 1 } = doc.defaultView;
    const { top: frameTop } = frame.getBoundingClientRect();
    for (const img of [...doc.images]) {
      const { left, top, width, height } = img.getBoundingClientRect();
      if (!img.complete || !img.naturalWidth || !width || !height) continue;
      // WebKit does not run a picture out of view, and a copy of each in a long mail costs memory.
      if (frameTop + top >= innerHeight || frameTop + top + height <= 0) continue;
      const still = doc.createElement('canvas');
      still.width = Math.ceil(width * scale);
      still.height = Math.ceil(height * scale);
      still.style.cssText = `position:absolute;pointer-events:none;left:${left + scrollX}px;top:${top + scrollY}px;width:${width}px;height:${height}px`;
      try { still.getContext('2d').drawImage(img, 0, 0, still.width, still.height); } catch { continue; }
      doc.documentElement.append(still);
      hideOne(img);
      stills.push(() => still.remove());
    }
    for (const type of INPUT) doc.addEventListener(type, onInput, { capture: true, passive: true });
    stills.push(() => { for (const type of INPUT) doc.removeEventListener(type, onInput, true); });
  }
}

function onInput() {
  lastInput = Date.now();
  if (stills.length) apply();
}

function apply() {
  for (const undo of stills.splice(0)) undo();
  const hide = away && !captures;
  document.documentElement.toggleAttribute(ATTR, hide);
  if (!hide) {
    for (const [el, [value, priority]] of hiddenByUs) el.style.setProperty('visibility', value, priority);
    hiddenByUs.clear();
    return;
  }
  for (const frame of frames()) {
    const doc = frame.contentDocument;
    // Never the reader's frame element: hiding that takes the focus, and with it Copy, from the mail.
    // A frame that cannot be read (the export preview) has no focus to lose.
    if (!doc) { hideOne(frame); continue; }
    if (doc.documentElement) hideOne(doc.documentElement);
    // A mail may give a picture a visibility of its own, which the root's does not reach.
    for (const img of doc.images) hideOne(img);
  }
}

/** Every desktop window runs this once (main.jsx). Returns the undo. */
export function watchOffscreenPictures() {
  const onChange = () => { away = document.hidden; lastInput = Date.now(); apply(); };
  // A mail opened, or drawn again, while hidden or resting: load does not bubble, but it is captured.
  const onLoad = (event) => {
    if (event.target?.nodeName !== 'IFRAME' || !(away || stills.length)) return;
    apply();
    if (!away) rest();
  };
  lastInput = Date.now();
  const idle = setInterval(() => { if (!away && !stills.length && Date.now() - lastInput >= IDLE_MS) rest(); }, 60_000);
  const listeners = [['visibilitychange', onChange], ['load', onLoad], ...INPUT.map((type) => [type, onInput])];
  for (const [type, listener] of listeners) document.addEventListener(type, listener, { capture: true, passive: true });
  window.addEventListener('resize', onInput);
  return () => {
    clearInterval(idle);
    window.removeEventListener('resize', onInput);
    for (const [type, listener] of listeners) document.removeEventListener(type, listener, true);
    away = false;
    apply();
  };
}

/** Runs a capture of the window with its pictures shown: the export dialog may cover the window it draws. */
export async function showPicturesDuring(run) {
  captures += 1;
  apply();
  try { return await run(); } finally { captures -= 1; apply(); }
}
