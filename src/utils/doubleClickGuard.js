// ── doubleClickGuard — the second click of a double click never undoes the first ──
//
// The first click opens a menu, a list or a sheet. The second one lands on the layer that closes it,
// on the button that toggles it, or on whatever row came up under the pointer. One rule for all of
// them, here, before any of their own listeners: menus of ours, of React Aria and dialogs alike.

const WINDOW_MS = 400;
const REACH_PX = 6;
const EVENTS = ['pointerdown', 'mousedown', 'touchstart', 'pointerup', 'mouseup', 'touchend', 'click', 'dblclick'];
const CONTROL = 'button, a, input, select, textarea, [role=button], [role=menuitem], [role=option], [contenteditable=true]';

/** Every app window runs this once (main.jsx). Returns the undo. */
export function watchDoubleClicks(target = window) {
  let first = null; // the last click: { button, x, y, at }
  let pressed = null; // the button under the press of that click
  let second = false; // from the press of a second click until its dblclick or the next press

  const undoes = (event) => {
    const { button, x, y, at } = first;
    if (event.timeStamp - at > WINDOW_MS || Math.hypot(event.clientX - x, event.clientY - y) > REACH_PX) return false;
    if (button.hasAttribute('aria-haspopup')) return true;
    // A button that names no popup: only when something opened over it.
    return !button.contains(event.target) && !event.target.closest?.(CONTROL);
  };
  const swallow = (event) => { event.stopImmediatePropagation(); if (event.cancelable) event.preventDefault(); };

  const onEvent = (event) => {
    if (event.type === 'click' && !event.detail) return undefined; // a key or a script presses once
    if (event.type === 'pointerdown') {
      second = !!first && undoes(event);
      // Asked at the press: a list that opens on it is over the button by the time of the click.
      if (!second) pressed = event.target.closest?.('button, [role=button], [aria-haspopup]');
    }
    if (second) return swallow(event);
    if (event.type !== 'click') return undefined;
    first = pressed ? { button: pressed, x: event.clientX, y: event.clientY, at: event.timeStamp } : null;
    return undefined;
  };
  for (const type of EVENTS) target.addEventListener(type, onEvent, { capture: true, passive: false });
  return () => { for (const type of EVENTS) target.removeEventListener(type, onEvent, { capture: true }); };
}
