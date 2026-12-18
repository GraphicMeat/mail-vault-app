// The iPhone Duo, told apart by its outer screen: 466pt wide (466x678), which no other iPhone or
// iPad has (the widest iPhone is 440pt, the smallest iPad 744pt). WebKit's window.screen keeps
// reporting that outer screen even unfolded, so open or closed is read from the window: open, it
// is larger than the outer screen (867x635 of the 951x669 open screen, past its safe areas). A
// screen that does report the open size (951x669) reads open too. The root carries `mv-duo`, and
// `mv-duo-open` while unfolded, for mobile.css: folded or open, the screen keeps an 84pt rail on its
// right for the status cluster, and Back, an open email's close and compose are pills in it; the
// edges clear the rounded corners, and Import from computer sits in the right half. The rail is
// not measured: the folded phone can report no right safe area while the clock still sits there.

const CLOSED_SHORT = 466;
const OPEN = [669, 951];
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

/** Keeps `root`'s Duo classes in step with `win` (a fold, a rotation). Returns a stop. */
export function watchDuo(win, root) {
  const update = () => {
    const screen = win.screen ?? {};
    const state = duoState(
      { width: screen.width || 0, height: screen.height || 0 },
      { width: win.innerWidth || 0, height: win.innerHeight || 0 },
    );
    root.classList.toggle('mv-duo', state !== null);
    root.classList.toggle('mv-duo-open', state === 'open');
    // The status cluster's rail: on the right of the open screen and of the folded one upright.
    // Folded on its side the clock is gone and only the camera's side needs room.
    const upright = (win.innerHeight || 0) >= (win.innerWidth || 0);
    root.classList.toggle('mv-duo-rail', state === 'open' || (state === 'closed' && upright));
  };
  update();
  watchers.add(update);
  win.addEventListener('resize', update);
  return () => {
    watchers.delete(update);
    win.removeEventListener('resize', update);
  };
}
