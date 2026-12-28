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
// ponytail: an animated picture in a mail left open in a VISIBLE window still leaves its threads: there is
// no way to stop one and keep it on screen. It takes hours at over 1.5 GB; the cure is a smaller page.

const ATTR = 'data-offscreen';
let away = false;
let captures = 0;
// What was hidden by hand, with the inline value to give back.
const hiddenByUs = new Map();

const hideOne = (el) => {
  if (hiddenByUs.has(el)) return;
  hiddenByUs.set(el, [el.style.getPropertyValue('visibility'), el.style.getPropertyPriority('visibility')]);
  el.style.setProperty('visibility', 'hidden', 'important');
};

function apply() {
  const hide = away && !captures;
  document.documentElement.toggleAttribute(ATTR, hide);
  if (!hide) {
    for (const [el, [value, priority]] of hiddenByUs) el.style.setProperty('visibility', value, priority);
    hiddenByUs.clear();
    return;
  }
  for (const frame of document.querySelectorAll('iframe')) {
    // An export's frame is hidden itself and is being drawn into a file.
    if (frame.style.visibility === 'hidden') continue;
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
  const onChange = () => { away = document.hidden; apply(); };
  // A mail opened, or drawn again, while the window is hidden: load does not bubble, but it is captured.
  const onLoad = (event) => { if (away && event.target?.nodeName === 'IFRAME') apply(); };
  document.addEventListener('visibilitychange', onChange);
  document.addEventListener('load', onLoad, true);
  return () => { document.removeEventListener('load', onLoad, true); document.removeEventListener('visibilitychange', onChange); away = false; apply(); };
}

/** Runs a capture of the window with its pictures shown: the export dialog may cover the window it draws. */
export async function showPicturesDuring(run) {
  captures += 1;
  apply();
  try { return await run(); } finally { captures -= 1; apply(); }
}
