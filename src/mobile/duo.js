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

/** `'open'`, `'closed'`, or `null` (not a Duo), from the screen's and the window's sizes in pt. */
export function duoState(screen, inner) {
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
  };
  update();
  win.addEventListener('resize', update);
  return () => win.removeEventListener('resize', update);
}
