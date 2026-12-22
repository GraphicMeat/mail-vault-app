import { useRef } from 'react';

/**
 * Click-outside for a modal whose backdrop wraps its panel. Spread the result
 * on the backdrop. A click dismisses unless:
 * - the press began inside the panel. `click` fires on the common ancestor of
 *   press and release, so a text selection swept past the panel's edge lands
 *   on the backdrop.
 * - it is the second click of a double click. The opener took the first one,
 *   and the modal would vanish as soon as it opened.
 */
export function useBackdropDismiss(onDismiss) {
  const pressedInside = useRef(false);
  const onBackdrop = e => e.target === e.currentTarget || 'backdrop' in e.target.dataset;
  return {
    onMouseDown: e => { pressedInside.current = !onBackdrop(e); },
    onClick: e => { if (onBackdrop(e) && !pressedInside.current && e.detail < 2) onDismiss?.(); },
  };
}
