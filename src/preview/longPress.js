// Right click by finger, for the whole phone. The shared UI opens some menus on `contextmenu` (a
// folder's Rename, Move, Pin and Delete, a notes account chip), and iOS's web view never sends one
// for a finger held still. This sends it. Android's web view sends its own, so it is not watched there.
import { createLongPress } from '../mobile/gestures/recognizers.js';

// A mail row and an account row have a hold of their own (350 ms) that ends the press: they come first.
const DELAY = 500;
// iOS's own hold there: the text loupe, the selection callout.
const FIELD = 'input, textarea, select, [contenteditable="true"]';

/** Returns the stop function. */
export function watchLongPress() {
  let from = null;
  let swallow = false;
  const press = createLongPress({
    delay: DELAY,
    onFire: ({ x, y }) => {
      const { target, pointerId } = from;
      const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y });
      target.dispatchEvent(menu);
      if (!menu.defaultPrevented) return;
      // The finger is still down. Its lift must not also press what it held.
      swallow = true;
      const cancel = new (window.PointerEvent || MouseEvent)('pointercancel', { bubbles: true, pointerId, pointerType: 'touch', isPrimary: true });
      target.dispatchEvent(cancel);
    },
  });
  const listeners = {
    pointerdown(event) {
      press.cancel();
      swallow = false;
      if (event.pointerType !== 'touch' || !event.isPrimary || event.target.closest?.(FIELD)) return;
      from = event;
      press.down(event.clientX, event.clientY);
    },
    pointermove: (event) => press.move(event.clientX, event.clientY),
    contextmenu: () => press.cancel(),
    click(event) {
      if (!swallow) return;
      swallow = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
  for (const type in listeners) window.addEventListener(type, listeners[type], true);
  return () => {
    press.cancel();
    for (const type in listeners) window.removeEventListener(type, listeners[type], true);
  };
}
