// Two-finger trackpad swipes on a message row, as a pure reducer over wheel
// samples. WKWebView, WebView2 and WebKitGTK all deliver the gesture as
// `wheel` events with a deltaX and no phase, so "released" can only mean "no
// wheel event for a while": the caller's timer sends `release` after
// SWIPE_RELEASE_MS of silence, and `quiet` after SWIPE_QUIET_MS while the
// macOS momentum tail after a swipe is being swallowed.
//
// Phases: idle -> pending (not sure yet) -> tracking (horizontal, the event is
// ours) or passthrough (a scroll, never touched) -> swallow -> idle.

export const SWIPE_RELEASE_MS = 150;
export const SWIPE_QUIET_MS = 250;
export const SWIPE_THRESHOLD_PX = 120;
const LOCK_RATIO = 1.5;
const LOCK_MIN_PX = 8;
const LOCK_SAMPLES = 5;
const RUBBER = 0.3;
/** How far past its start a swipe turning back rests at no action before the other side shows. */
export const SWIPE_DETENT_PX = 48;

export const idleSwipe = Object.freeze({
  phase: 'idle', sumX: 0, sumY: 0, samples: 0, fingers: 0, raw: 0, dir: 0, offset: 0, side: null, preventDefault: false, outcome: null,
});

/** How far a row must travel to commit: 35% of it, at most 120px. */
export function swipeThreshold(width) {
  return width > 0 ? Math.min(SWIPE_THRESHOLD_PX, width * 0.35) : SWIPE_THRESHOLD_PX;
}

/**
 * Where a row sits for a finger at `raw` in a swipe that began towards `dir` (1 or -1): turning
 * back past the start it rests at 0 for SWIPE_DETENT_PX, then follows towards the other side.
 */
export function detent(raw, dir) {
  if (!dir || Math.sign(raw) !== -dir) return raw;
  return Math.abs(raw) <= SWIPE_DETENT_PX ? 0 : raw + dir * SWIPE_DETENT_PX;
}

function track(state, fingers, threshold) {
  const dir = state.dir || Math.sign(fingers);
  const raw = detent(fingers, dir);
  const abs = Math.abs(raw);
  return {
    ...state,
    phase: 'tracking',
    fingers,
    dir,
    raw,
    // Past the threshold the row keeps moving, only slower: the commit point is felt.
    offset: abs <= threshold ? raw : Math.sign(raw) * (threshold + (abs - threshold) * RUBBER),
    side: raw < 0 ? 'left' : raw > 0 ? 'right' : state.side,
    preventDefault: true,
    outcome: null,
  };
}

/**
 * One step. `input` is `{type:'wheel', deltaX, deltaY}`, `{type:'release'}`
 * or `{type:'quiet'}`. The result carries `preventDefault` for the wheel
 * event and `outcome` ('commit' | 'cancel') on the step that ends a swipe.
 */
export function swipeStep(state, input, { width = 0 } = {}) {
  const threshold = swipeThreshold(width);
  const quiet = { preventDefault: false, outcome: null };
  if (input.type === 'quiet') return { ...idleSwipe };
  if (input.type === 'release') {
    if (state.phase === 'tracking') {
      return { ...idleSwipe, phase: 'swallow', side: state.side, outcome: Math.abs(state.raw) >= threshold ? 'commit' : 'cancel' };
    }
    return state.phase === 'swallow' ? { ...state, ...quiet } : { ...idleSwipe };
  }

  const deltaX = input.deltaX || 0;
  const deltaY = input.deltaY || 0;
  if (state.phase === 'swallow') return { ...state, preventDefault: true, outcome: null };
  if (state.phase === 'passthrough') return { ...state, ...quiet };
  // The row follows the fingers: fingers left scroll right (deltaX > 0).
  if (state.phase === 'tracking') return track(state, state.fingers - deltaX, threshold);

  const sumX = state.sumX + deltaX;
  const sumY = state.sumY + deltaY;
  const samples = state.samples + 1;
  if (Math.abs(sumX) >= LOCK_MIN_PX && Math.abs(sumX) > Math.abs(sumY) * LOCK_RATIO) {
    return track({ ...state, sumX, sumY, samples }, -sumX, threshold);
  }
  if (Math.abs(sumY) > Math.abs(sumX) || samples >= LOCK_SAMPLES) return { ...idleSwipe, phase: 'passthrough' };
  return { ...state, phase: 'pending', sumX, sumY, samples, ...quiet };
}

/**
 * Where a dragged workspace row (IOSListItem) settles, as its x: -100, 0 or 100. `start` is x
 * when the drag began, `pos` x when it let go. A row open on one side reaches the other only
 * past the rest gap; short of it, it closes.
 */
export function swipeSnap({ start, pos, leading, trailing }) {
  const dir = Math.sign(start);
  if (dir && Math.sign(pos) === -dir) {
    if (Math.abs(pos) <= SWIPE_DETENT_PX) return 0;
    return pos < 0 ? (trailing ? -100 : 0) : (leading ? 100 : 0);
  }
  // Still on its open side: pushed back it closes, never flips.
  if (dir) return (start - pos) * dir > 20 ? 0 : start;
  const off = pos - start;
  return off < -20 && trailing ? -100 : off > 20 && leading ? 100 : 0;
}
