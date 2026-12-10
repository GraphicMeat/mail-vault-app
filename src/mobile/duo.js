// The iPhone Duo, told apart by its screens: closed 466pt wide, open 951x669pt. No other iPhone or
// iPad has either (the widest iPhone is 440pt, the smallest iPad 744x1133pt). The root carries
// `mv-duo` on it, and `mv-duo-open` while unfolded, for mobile.css: the back control moves to the
// right side, the edges clear the rounded corners, and Import from computer sits in the right half.

const CLOSED_WIDTH = 466;
const OPEN = [669, 951];
const near = (a, b) => Math.abs(a - b) <= 2;

/** `'open'`, `'closed'`, or `null` (not a Duo) for a screen `width` x `height` pt, either way round. */
export function duoState({ width, height }) {
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  if (near(short, OPEN[0]) && near(long, OPEN[1])) return 'open';
  if (near(short, CLOSED_WIDTH)) return 'closed';
  return null;
}

/** Keeps `root`'s Duo classes in step with `win`'s screen (a fold, a rotation). Returns a stop. */
export function watchDuo(win, root) {
  const update = () => {
    const screen = win.screen ?? {};
    const state =
      duoState({ width: screen.width || 0, height: screen.height || 0 })
      ?? duoState({ width: win.innerWidth || 0, height: win.innerHeight || 0 });
    root.classList.toggle('mv-duo', state !== null);
    root.classList.toggle('mv-duo-open', state === 'open');
  };
  update();
  win.addEventListener('resize', update);
  return () => win.removeEventListener('resize', update);
}
