// The iPhone Duo, told apart by its outer screen: 466pt wide (466x678), which no other iPhone or
// iPad has (the widest iPhone is 440pt, the smallest iPad 744pt). WebKit's window.screen keeps
// reporting that outer screen even unfolded, so open or closed is read from the page: open, it
// is larger than the outer screen (867x635 of the 951x669 open screen, past its safe areas). A
// screen that does report the open size (951x669) reads open too.
//
// This file is the only one that knows the device. The styles and the hooks read what it writes
// on the root, never the device's name (duo.test.js fails on one):
//   data-fold="closed|open"  a foldable, and its posture
//   data-rail                the status cluster holds a rail on the right edge now: folded upright
//                            and open on its side. Open and upright the clock runs across the top,
//                            folded on its side there is none
//   --mv-rail, --mv-rail-top, --mv-corner  the rail's width, where its buttons start under the
//                            cluster, and the least top inset that clears the rounded corners
//   --mv-edge, --mv-edge-top  the workspace's action strip in that rail (fold.css `edge`): its
//                            width and where it starts while the rail is there
//   --mv-hole                what the camera takes of its corner on the folded screen's side, from
//                            both edges (fold.css --hole-start, --hole-end)
// While the rail is there, Back, an open email's close and compose are pills
// in it. The rail is not measured: the folded phone can report no right safe area while the clock
// still sits there.

const CLOSED_SHORT = 466;
const OPEN = [669, 951];
// 84pt rail (the simulator's right safe area, both postures). Its buttons start 230pt down: with a
// live activity (Now Playing) the cluster reaches about 227pt on the folded phone (device, 12-16),
// and so does the strip's first one, an open email's Back.
// ponytail: one foldable, one set; key it by model when a second one exists.
const LAYOUT = {
  '--mv-rail': '84px', '--mv-rail-top': '230px', '--mv-corner': '16px',
  '--mv-edge': '72px', '--mv-edge-top': '230px',
  // Measured on the simulator (iOS 27.3): 37pt across, its middle 48pt from both edges.
  '--mv-hole': '72px',
};
const near = (a, b) => Math.abs(a - b) <= 2;
const sides = ({ width, height }) => [Math.min(width, height), Math.max(width, height)];

/** Model identifiers of the iPhone Duo (`uname` machine, the shell's `mobile_device_model`). */
const DUO_MODELS = new Set(['iPhone19,4']);
let deviceModel = null;
const watchers = new Set();

/** The device's model identifier, once the shell has told it: from then on it alone says whether
 *  this is a Duo, and the screen size only whether it is open. */
export function setDeviceModel(model) {
  deviceModel = typeof model === 'string' && model ? model : null;
  watchers.forEach((update) => update());
}

/** `'open'`, `'closed'`, or `null` (not a Duo), from the screen's and the window's sizes in pt,
 *  and the model when known. */
export function duoState(screen, inner, model = deviceModel) {
  if (model) {
    if (!DUO_MODELS.has(model)) return null;
    const [, long] = sides(screen);
    const [, innerLong] = sides(inner);
    return (near(sides(screen)[0], OPEN[0]) && near(long, OPEN[1])) || innerLong > Math.max(long, 700) + 2 ? 'open' : 'closed';
  }
  const [short, long] = sides(screen);
  if (near(short, OPEN[0]) && near(long, OPEN[1])) return 'open';
  if (!near(short, CLOSED_SHORT)) return null;
  return sides(inner)[1] > long + 2 ? 'open' : 'closed';
}

/** Keeps `root`'s fold attributes and sizes in step with `win` (a fold, a rotation). Returns a stop. */
export function watchDuo(win, root) {
  const update = () => {
    const screen = win.screen ?? {};
    // The page's size, not the window's: WebKit's first resize of an unfold still gives the folded
    // window, the next one is not certain, and it shortens the window while the keyboard pans it.
    const page = { width: root.clientWidth || win.innerWidth || 0, height: root.clientHeight || win.innerHeight || 0 };
    const state = duoState({ width: screen.width || 0, height: screen.height || 0 }, page);
    if (state) root.dataset.fold = state;
    else delete root.dataset.fold;
    for (const [name, value] of Object.entries(LAYOUT)) {
      if (state) root.style.setProperty(name, value);
      else root.style.removeProperty(name);
    }
    // The status cluster's rail: on the right of the folded screen upright and of the open one on its
    // side. Open and upright the clock is above (safe area at the top, none at the right); folded on
    // its side it is gone and only the camera needs room.
    const upright = page.height >= page.width;
    root.toggleAttribute('data-rail', state === 'open' ? !upright : state === 'closed' && upright);
  };
  update();
  watchers.add(update);
  win.addEventListener('resize', update);
  return () => {
    watchers.delete(update);
    win.removeEventListener('resize', update);
  };
}
