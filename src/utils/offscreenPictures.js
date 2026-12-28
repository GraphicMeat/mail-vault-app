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

const ATTR = 'data-offscreen';
let away = false;
let captures = 0;

function apply() {
  const hide = away && !captures;
  document.documentElement.toggleAttribute(ATTR, hide);
  for (const frame of document.querySelectorAll('iframe')) {
    // An export's frame is hidden itself and is being drawn into a file. Never the reader's frame
    // element: hiding that takes the focus, and with it Copy, from the mail.
    if (frame.style.visibility === 'hidden') continue;
    const root = frame.contentDocument?.documentElement;
    if (root) root.style.visibility = hide ? 'hidden' : '';
  }
}

/** Every desktop window runs this once (main.jsx). Returns the undo. */
export function watchOffscreenPictures() {
  const onChange = () => { away = document.hidden; apply(); };
  document.addEventListener('visibilitychange', onChange);
  return () => { document.removeEventListener('visibilitychange', onChange); away = false; apply(); };
}

/** Runs a capture of the window with its pictures shown: the export dialog may cover the window it draws. */
export async function showPicturesDuring(run) {
  captures += 1;
  apply();
  try { return await run(); } finally { captures -= 1; apply(); }
}
