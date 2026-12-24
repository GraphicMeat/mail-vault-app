import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { anchorShift } from '../../utils/listAnchor';

// A gesture has ended once nothing moved for this long: a flick scrolls on after the finger is up.
const REST_MS = 150;

/**
 * True in `gesture.current.active` from a touch, a turn of the wheel or a press on the scrollbar until
 * the list came to rest; then `onRest`. Scrolling alone starts none: the list's own scrolling must not count as one.
 */
function useScrollGesture(getElement, enabled, onRest) {
  const gesture = useRef({ active: false, down: false, timer: null });
  useEffect(() => {
    const el = enabled ? getElement() : null;
    if (!el) return undefined;
    const g = gesture.current;
    const settle = () => {
      clearTimeout(g.timer);
      g.timer = setTimeout(() => { g.active = false; onRest(); }, REST_MS);
    };
    const touches = new AbortController();
    const up = (event) => {
      if (event.touches?.length) return;
      g.down = false;
      settle();
    };
    const down = (event) => {
      g.active = g.down = true;
      clearTimeout(g.timer);
      // On what was touched: a row scrolled far out leaves the page, and its touch then ends unheard here.
      for (const type of ['touchend', 'touchcancel']) event.target.addEventListener(type, up, { passive: true, signal: touches.signal });
    };
    const wheel = () => { g.active = true; if (!g.down) settle(); };
    const scroll = () => { if (g.active && !g.down) settle(); };
    // The scrollbar is the box itself: a press on anything in the list lands on a row. The box may
    // never hear the button come up, so any move of the mouse without it says so too.
    const LET_GO = ['pointerup', 'pointercancel', 'pointermove'];
    const letGo = (event) => {
      if (event.type === 'pointermove' && event.buttons) return;
      for (const type of LET_GO) window.removeEventListener(type, letGo, true);
      g.down = false;
      settle();
    };
    const pointerdown = (event) => {
      if (event.target !== el || event.pointerType === 'touch') return;
      g.active = g.down = true;
      clearTimeout(g.timer);
      for (const type of LET_GO) window.addEventListener(type, letGo, true);
    };
    const listeners = { touchstart: down, wheel, scroll, pointerdown };
    for (const [type, listener] of Object.entries(listeners)) el.addEventListener(type, listener, { passive: true });
    return () => {
      clearTimeout(g.timer);
      touches.abort();
      Object.assign(g, { active: false, down: false });
      for (const type of LET_GO) window.removeEventListener(type, letGo, true);
      for (const [type, listener] of Object.entries(listeners)) el.removeEventListener(type, listener);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
  return gesture;
}

/**
 * `useVirtualizer(options)` for a list of mail. While it is scrolled away from its top, the row being
 * read stays where it is on screen whatever comes or goes around it; at the top, new mail shows on top.
 *
 * `scope`: which list this is; another one starts at its top. `rowId(index)`: what the row is, unique
 * in the list, and another once the row moved to where its new mail puts it (a conversation that got
 * a reply): a row that jumped is not followed.
 *
 * Nothing is measured on a scroll. The scroll offset is read as rows that were placed anew render,
 * before the page changes, and written after. During a gesture it is not written at all: `held` moves
 * the rows instead (the virtualizer's padding), and goes over to the scroll offset once at rest.
 */
export function useAnchoredVirtualizer(options, { scope, rowId }) {
  const { enabled = true, getScrollElement } = options;
  const [held, setHeld] = useState(0);
  const [, redraw] = useReducer(n => n + 1, 0);
  const virtualizer = useVirtualizer({ ...options, paddingStart: held });
  const gesture = useScrollGesture(getScrollElement, enabled, () => setHeld(0));

  virtualizer.getTotalSize(); // places the rows
  const items = virtualizer.measurementsCache || null;
  const seen = useRef(null);
  const seenScope = useRef(scope);
  const top = useRef(0);
  if (enabled && seen.current && seen.current.items !== items) top.current = getScrollElement()?.scrollTop ?? 0;

  useLayoutEffect(() => {
    const moveTo = (offset) => {
      const el = getScrollElement();
      if (el.scrollTop === offset) return;
      el.scrollTop = offset;
      // The browser tells the virtualizer a frame later: draw the rows of the new place now.
      virtualizer.scrollOffset = el.scrollTop;
      redraw();
    };
    const was = seen.current;
    const now = { items, rowId, held };
    const replaced = seenScope.current !== scope;
    seenScope.current = scope;
    if (!enabled || !items || !getScrollElement()) { seen.current = null; return; }
    if (replaced) {
      // The rows held up for the list before go back first; what that moves is not anchored.
      seen.current = held ? null : now;
      setHeld(0);
      moveTo(0);
      return;
    }
    if (was?.items === items) return;
    seen.current = now;
    // Rows held up by a gesture are not at the top of their list, though the box is.
    if (!was || (top.current < 1 && top.current - was.held < 1)) return;
    const moved = anchorShift(was, now, top.current);
    if (Math.abs(moved) < 0.5) return;
    if (gesture.current.active) {
      // Until they stand where they stood, the rows are compared with that place.
      seen.current = was;
      setHeld(held - moved);
    } else moveTo(top.current + moved);
  });

  return virtualizer;
}
