import React, { useEffect, useRef, useState } from 'react';
import { animate, motion, useMotionTemplate, useMotionValue, useReducedMotion } from 'motion/react';
import { useT } from '../i18n/index.js';
import { useSettingsStore } from '../stores/settingsStore';
import { swipeSnap } from '../utils/swipeGesture';
import { SWIPE_ACTION_LABELS } from './SwipeBackdrop';

/**
 * What the user's swipe `action` for a side does to a note from MailVault, which can only be read
 * or deleted. The left side deletes for every other action, so a note can always be swiped away.
 */
function noteAction(action, side, onRead, onRemove) {
  if (action === 'none') return null;
  if (action === 'toggleRead') return onRead ? { name: 'toggleRead', run: onRead } : null;
  if (side === 'left' || action === 'delete') return { name: 'delete', run: onRemove };
  return null;
}

/**
 * The row of a note from MailVault, swiped as a mail row is (IOSListItem, which only a grid's own
 * rows can be): a swipe opens its action, one past 80% of the row runs it, a click on an open row
 * closes it. By finger, mouse, or two fingers on a trackpad where that is on. `onRead` is missing
 * on a read note.
 */
export function NoteSwipe({ onRemove, onRead, onClick, onKeyDown, className = '', style, children, ...props }) {
  const t = useT();
  const left = noteAction(useSettingsStore((s) => s.swipeLeftAction), 'left', onRead, onRemove);
  const right = noteAction(useSettingsStore((s) => s.swipeRightAction), 'right', onRead, onRemove);
  const trackpad = useSettingsStore((s) => s.trackpadSwipeEnabled);
  const reduce = useReducedMotion();
  const x = useMotionValue(0);
  const xPx = useMotionTemplate`${x}px`;
  const ref = useRef(null);
  const start = useRef(0);
  const dragged = useRef(false);
  const [open, setOpen] = useState(false);

  const settle = (to) => {
    setOpen(to !== 0);
    if (reduce) x.set(to);
    else animate(x, to, { type: 'spring', stiffness: 300, damping: 40 });
  };
  const run = (action) => { settle(0); action.run(); };

  // One open row at a time: a press anywhere else closes it.
  useEffect(() => {
    if (!open) return undefined;
    const close = (event) => { if (!ref.current?.contains(event.target)) settle(0); };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  });

  const button = (action, side) => action && (
    <button type="button" tabIndex={-1} aria-hidden={!open} data-testid={`note-swipe-${side}`} data-action={action.name} className="ios-delete"
      style={{ background: `var(--swipe-${action.name})`, ...(side === 'left'
        ? { width: 'calc(-1 * var(--x))' }
        : { left: 'auto', right: '100%', width: 'var(--x)', justifyContent: 'flex-end' }) }}
      onClick={(event) => { event.stopPropagation(); run(action); }}>
      <span className="ios-action">{t(SWIPE_ACTION_LABELS[action.name])}</span>
    </button>
  );

  return (
    <motion.div {...props} ref={ref} className={`touch-pan-y ${className}`} style={{ ...style, x, '--x': xPx }}
      drag={left || right ? 'x' : false}
      dragConstraints={{ left: left ? undefined : 0, right: right ? undefined : 0 }}
      // A lesson is drawn inside a mail's row: that row must not take the press, or it opens its mail
      // over the lesson.
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        onKeyDown?.(event);
      }}
      onPointerDownCapture={() => { start.current = x.get(); dragged.current = false; }}
      // The browser's own drag, which `onDragStart` no longer names on a motion element.
      onDragStartCapture={(event) => event.preventDefault()}
      onDragStart={() => {
        dragged.current = true;
        // A press begun on the arrow or the actions ends here (react-aria).
        document.dispatchEvent(new PointerEvent('pointercancel'));
      }}
      onDragEnd={() => {
        const full = (ref.current?.offsetWidth ?? 0) * 0.8;
        if (left && x.get() < -full) run(left);
        else if (right && x.get() > full) run(right);
        else settle(swipeSnap({ start: start.current, pos: x.get(), leading: !!right, trailing: !!left }));
      }}
      onWheel={(event) => {
        if (!trackpad || Math.abs(event.deltaX) < Math.max(4, Math.abs(event.deltaY))) return;
        const next = event.deltaX > 0 ? (left ? -100 : 0) : right ? 100 : 0;
        // An open row closes before the other side can open.
        settle(Math.sign(next) === -Math.sign(x.get()) ? 0 : next);
      }}
      // The click that ends a drag opens nothing, and one on an open row only closes it.
      onClick={(event) => {
        event.stopPropagation();
        if (dragged.current) { dragged.current = false; return; }
        if (open) settle(0);
        else onClick?.(event);
      }}>
      {children}
      {button(left, 'left')}
      {button(right, 'right')}
    </motion.div>
  );
}
