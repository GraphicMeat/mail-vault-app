// The phone's two layouts. One column on a phone (and the closed iPhone Duo): the list, and an
// open message as a full-screen layer over it. On a wide, tall screen (the open iPhone Duo,
// 951x669pt; an iPad) Mail's split: the list in the left third and the open message docked in the
// right two thirds, its actions on its top bar. A phone on its side is wide but short, and keeps
// one column. The split follows the screen live: unfolding docks an open message, folding lifts it
// back into a layer.
//
// The reader's bar fills the room it has (readerRoom, widenBar): the actions the user chose
// (Settings > Appearance > Quick actions), then, where the reader is wider than a phone, Reply and
// the rest in Mail's order, so a wide reader needs More only for what is left.
import { useEffect, useState } from 'react';
import { BAR_LIMIT } from './quickActions.js';

export const SPLIT_QUERY = '(min-width: 700px) and (min-height: 500px)';

/** One bar button's share of the width (pt): five fit a 375pt phone, More among them. */
const TOOL_SLOT = 68;

/** The order extra room brings actions onto the bar: Mail keeps Reply there. */
const EXTRA_ORDER = ['reply', 'replyAll', 'forward', 'toggleRead', 'flag', 'move', 'delete', 'spam'];

const matcher = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(SPLIT_QUERY) : null);

/**
 * How a split screen docks the open message, by desktop's `layoutMode`: `beside` the list
 * (three-column, the default), `below` it (two-column), or null on one column.
 */
export function splitMode(split, prefs) {
  if (!split) return null;
  return prefs?.layoutMode === 'two-column' ? 'below' : 'beside';
}

/** Whether the screen is split now; re-renders when it changes (a fold, a rotation). */
export function useSplit() {
  const [split, setSplit] = useState(() => Boolean(matcher()?.matches));
  useEffect(() => {
    const query = matcher();
    if (!query) return undefined;
    const update = () => setSplit(query.matches);
    update();
    if (query.addEventListener) query.addEventListener('change', update);
    else query.addListener?.(update);
    window.addEventListener('resize', update);
    return () => {
      if (query.removeEventListener) query.removeEventListener('change', update);
      else query.removeListener?.(update);
      window.removeEventListener('resize', update);
    };
  }, []);
  return split;
}

/** The window's width (pt), followed live. */
export function useWidth() {
  const read = () => (typeof window !== 'undefined' ? window.innerWidth || 0 : 0);
  const [width, setWidth] = useState(read);
  useEffect(() => {
    const update = () => setWidth(read());
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return width;
}

/**
 * How many actions a reader `width` pt wide has room for beyond the setting's limit. A 375pt phone
 * has none, so the bar is exactly what the user chose there; wider readers add to it.
 */
export function readerRoom(width) {
  return Math.max(0, Math.floor(width / TOOL_SLOT) - 1 - BAR_LIMIT);
}

/** `bar` with up to `room` more actions from `more`, in Mail's order; what stays in More. */
export function widenBar(bar, more, room) {
  if (room <= 0 || !more.length) return { bar, more };
  const extra = EXTRA_ORDER.filter((a) => more.includes(a)).slice(0, room);
  if (!extra.length) return { bar, more };
  return { bar: [...bar, ...extra], more: more.filter((a) => !extra.includes(a)) };
}
