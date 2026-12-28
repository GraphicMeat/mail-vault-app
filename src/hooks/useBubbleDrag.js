import { useRef } from 'react';
import { useSettingsStore } from '../stores/settingsStore';
import { haptic } from '../mobile/haptics';

const LIFT = '--bubbles-lift';
const HOLD_MS = 300;
const SLOP = 8;
const KEY_STEP = 0.05;
// The click a drag can still end in is not a tap: swallowed for this long.
const CLICK_SWALLOW_MS = 400;

/** How far up the stack is drawn, as a share of the window: the CSS keeps it on screen (ui/mail/workspace.css). */
function drawnLift(stack) {
  const kept = stack.style.getPropertyValue(LIFT);
  const { top } = stack.getBoundingClientRect();
  stack.style.setProperty(LIFT, '0');
  const rest = stack.getBoundingClientRect().top;
  stack.style.setProperty(LIFT, kept);
  return (rest - top) / window.innerHeight;
}

/**
 * Moves the minimized windows up and down: at once by a bubble's grip (components/ui/BubbleGrip.jsx),
 * after a short hold or a vertical move anywhere on them. The height is a setting of this device.
 * Returns the props of the stack.
 */
export function useBubbleDrag() {
  const lift = useSettingsStore(s => s.bubblesLift);
  const drag = useRef(null);
  const swallowUntil = useRef(0);

  const store = (stack, value) => {
    useSettingsStore.getState().setBubblesLift(value);
    // React rewrites the style only when the setting changed.
    stack.style.setProperty(LIFT, useSettingsStore.getState().bubblesLift);
  };

  const onPointerDownCapture = event => {
    if (event.button !== 0 || event.isPrimary === false) return;
    drag.current?.end(false);
    swallowUntil.current = 0;
    const stack = event.currentTarget;
    const id = event.pointerId;
    let y = event.clientY;
    let from = null; // set once the stack is lifted: { y, lift }
    let moved = false;

    const grab = () => {
      clearTimeout(timer);
      from = { y, lift: drawnLift(stack) };
      stack.setAttribute('data-lifting', '');
      haptic.selection();
      // Over the mail's frame the page would stop getting the pointer.
      try { stack.setPointerCapture?.(id); } catch { end(false); }
    };
    const move = e => {
      if (e.pointerId !== id) return;
      if (e.buttons === 0) { end(true); return; }
      if (!from) {
        if (Math.abs(e.clientY - y) < SLOP) return;
        y = e.clientY;
        grab();
        return;
      }
      moved = true;
      stack.style.setProperty(LIFT, Math.min(1, Math.max(0, from.lift + (from.y - e.clientY) / window.innerHeight)));
    };
    const up = e => { if (e.pointerId === id) end(true); };
    const cancel = () => end(false);
    const listeners = { pointermove: move, pointerup: up, pointercancel: cancel };
    const end = commit => {
      clearTimeout(timer);
      for (const type in listeners) window.removeEventListener(type, listeners[type], true);
      drag.current = null;
      stack.removeAttribute('data-lifting');
      if (!from) return;
      if (commit) swallowUntil.current = Date.now() + CLICK_SWALLOW_MS;
      if (commit && moved && stack.isConnected) store(stack, drawnLift(stack));
      else stack.style.setProperty(LIFT, useSettingsStore.getState().bubblesLift);
    };
    const timer = setTimeout(grab, HOLD_MS);
    for (const type in listeners) window.addEventListener(type, listeners[type], true);
    drag.current = { end };
    if (event.target.closest?.('[data-bubble-grip]')) grab();
  };

  return {
    style: { [LIFT]: lift },
    'data-raised': lift ? '' : undefined,
    onPointerDownCapture,
    onClickCapture: event => {
      if (Date.now() >= swallowUntil.current) return;
      swallowUntil.current = 0;
      event.preventDefault();
      event.stopPropagation();
    },
    onKeyDown: event => {
      const step = { ArrowUp: KEY_STEP, ArrowDown: -KEY_STEP }[event.key];
      if (!step || !event.target.closest?.('[data-bubble-grip]')) return;
      event.preventDefault();
      event.stopPropagation();
      store(event.currentTarget, drawnLift(event.currentTarget) + step);
    },
  };
}
