// Copyright Adobe. Apache-2.0, see Adobe-LICENSE.txt.
// https://github.com/adobe/react-spectrum/blob/1f14b1aa861b0450fb4b8cba40021249d18d1e0f/packages/dev/s2-docs/pages/react-aria/examples/ios-list.mdx
// Adapted for JSX, MailVault theme, reduced motion, trackpads and confirmed deletion.
import React, { useEffect, useRef, useState } from 'react';
import { Button, GridListItem } from 'react-aria-components';
import { swipeSnap } from '../../utils/swipeGesture.js';
import {
  motion,
  animate,
  useMotionValue,
  useIsPresent,
  useMotionTemplate,
  useMotionValueEvent,
  useReducedMotion,
} from 'motion/react';

const MotionItem = motion.create(GridListItem);
const inertiaTransition = {
  type: 'inertia',
  bounceStiffness: 300,
  bounceDamping: 40,
  timeConstant: 300,
};

export function ListItem({
  id,
  children,
  textValue,
  onRemove,
  deleteLabel,
  shown,
  reveal,
  header,
  hover,
  trackpad,
  leading,
  trailingClass,
  onLeading,
  initialSwipe,
  style,
  checked,
  faceRef,
  underlay,
  ...props
}) {
  let ref = useRef(null);
  const dragStart = useRef(0);
  let x = useMotionValue(initialSwipe === 'leading' ? 100 : initialSwipe === 'trailing' ? -100 : 0);
  const reduce = useReducedMotion();
  useEffect(() => {
    if ((!shown || (!onRemove && !onLeading)) && x.get() !== 0)
      animate(x, 0, { duration: reduce ? 0 : 0.18 });
  }, [shown, !!onRemove, !!onLeading, x, reduce]);
  let isPresent = useIsPresent();
  let xPx = useMotionTemplate`${x}px`;

  // Align the text in the remove button to the left if the
  // user has swiped at least 80% of the width.
  let [align, setAlign] = useState('end');
  useMotionValueEvent(x, 'change', (x) => {
    let width = ref.current?.offsetWidth ?? 0;
    let a = x < -width * 0.8 ? 'start' : 'end';
    setAlign(a);
  });

  return (
    <MotionItem
      {...props}
      id={id}
      textValue={textValue}
      className="ios-row"
      layout={!reduce && !style}
      transition={{ duration: reduce ? 0 : 0.25 }}
      exit={{ opacity: 0 }}
      // Take item out of the flow if it is being removed.
      style={{ position: isPresent ? 'relative' : 'absolute', ...style }}
    >
      {({ selectionMode, isSelected }) => (
        <>
          {header}
          {/* Content of the item can be swiped to reveal the delete button, or fully swiped to delete. */}
          <motion.div
            ref={(node) => {
              ref.current = node;
              if (faceRef) faceRef.current = node;
            }}
            {...hover}
            style={{ x, '--x': xPx }}
            className="ios-face"
            onWheel={(e) => {
              if (
                !trackpad ||
                (!onRemove && !onLeading) ||
                Math.abs(e.deltaX) < Math.max(4, Math.abs(e.deltaY))
              )
                return;
              let next = e.deltaX > 0 ? (onRemove ? -100 : 0) : onLeading ? 100 : 0;
              // An open row closes before the other side can open.
              if (Math.sign(next) === -Math.sign(x.get())) next = 0;
              reveal(next ? id : null);
              x.set(next);
            }}
            drag={(onRemove || onLeading) && checked == null && selectionMode === 'none' ? 'x' : undefined}
            dragConstraints={{ right: onLeading ? undefined : 0, left: onRemove ? undefined : 0 }}
            onDragEnd={() => {
              // If the user dragged past 80% of the width, remove the item
              // otherwise animate back to the nearest snap point.
              // ponytail: the rest gap applies where the row settles, not while framer drags it; hold x at 0 in onDrag if that shows.
              let v = swipeSnap({
                start: dragStart.current,
                pos: x.get(),
                leading: !!onLeading,
                trailing: !!onRemove,
              });
              let width = ref.current?.offsetWidth ?? 0;
              if (onLeading && width * 0.8 < x.get()) {
                v = 0;
                onLeading();
              } else if (onRemove && x.get() < -width * 0.8) {
                // MailVault confirms before deleting. Restore the row if canceled.
                v = 0;
                onRemove();
              }
              reveal(v ? id : null);
              if (reduce) x.set(v);
              else animate(x, v, { ...inertiaTransition, min: v, max: v });
            }}
            // Where the row sat when the finger landed. By onDragStart the first move is
            // already applied, and a row seen as open there kept that offset on release.
            onPointerDownCapture={() => {
              dragStart.current = x.get();
            }}
            onDragStart={() => {
              // Cancel react-aria press event when dragging starts.
              document.dispatchEvent(new PointerEvent('pointercancel'));
            }}
          >
            {/* Drawn on the face's own edges (MailVault: account marks), so
                the checkmark does not move them. */}
            {underlay}
            {(selectionMode === 'multiple' || checked != null) &&
              (props['data-partial'] ? (
                <svg
                  className="w-6 h-6 shrink-0 ml-4 text-mail-accent-text"
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                >
                  <circle cx="12" cy="12" r="9" stroke="currentColor" fill="none" strokeWidth="1.5" />
                  <path d="M8 12H16" stroke="currentColor" strokeLinecap="round" strokeWidth="2" />
                </svg>
              ) : (
                <SelectionCheckmark isSelected={checked ?? isSelected} />
              ))}
            {onLeading && (
              <Button
                className={'ios-delete ' + leading.className}
                style={{ left: 'auto', right: '100%', width: 'calc(var(--x))', justifyContent: 'flex-end' }}
                onPress={() => {
                  reveal(null);
                  onLeading();
                }}
                onFocus={() => x.set(100)}
                onBlur={() => x.set(0)}
              >
                <span className="ios-action">
                  {leading.icon}
                  {leading.label}
                </span>
              </Button>
            )}
            <motion.div
              layout={!reduce && !style}
              layoutDependency={selectionMode}
              transition={{ duration: reduce ? 0 : 0.25 }}
              className="ios-content"
            >
              {children}
            </motion.div>
            {onRemove && selectionMode === 'none' && (
              <Button
                className={('ios-delete ' + (trailingClass || '')).trim()}
                style={{
                  // The button fills the gap the swipe opened (stored in a CSS
                  // variable above), so its label shows inside it.
                  width: 'calc(-1 * var(--x))',
                  justifyContent: align,
                }}
                onPress={() => {
                  reveal(null);
                  onRemove();
                }}
                // Move the button into view when it is focused with the keyboard
                // (e.g. via the arrow keys).
                onFocus={() => x.set(-100)}
                onBlur={() => x.set(0)}
              >
                <motion.span
                  initial={false}
                  className="ios-action"
                  animate={{
                    // Whenever the alignment changes, perform a keyframe animation
                    // between the previous position and new position. This is done
                    // by calculating a transform for the previous alignment and
                    // animating it back to zero.
                    transform:
                      align === 'start'
                        ? ['translateX(calc(-100% - var(--x)))', 'translateX(0)']
                        : ['translateX(calc(100% + var(--x)))', 'translateX(0)'],
                  }}
                >
                  {deleteLabel}
                </motion.span>
              </Button>
            )}
          </motion.div>
        </>
      )}
    </MotionItem>
  );
}

function SelectionCheckmark({ isSelected }) {
  const reduce = useReducedMotion();
  return (
    <motion.svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="currentColor"
      className="w-6 h-6 shrink-0 ml-4"
      initial={{ x: reduce ? 0 : -40 }}
      animate={{ x: 0 }}
      transition={{ duration: reduce ? 0 : 0.25 }}
    >
      {!isSelected && (
        <circle
          r={9}
          cx={12}
          cy={12}
          stroke="currentColor"
          fill="none"
          strokeWidth={1}
          className="text-mail-text-muted"
        />
      )}
      {isSelected && (
        <path
          className="text-mail-accent-text"
          fillRule="evenodd"
          d="M2.25 12c0-5.385 4.365-9.75 9.75-9.75s9.75 4.365 9.75 9.75-4.365 9.75-9.75 9.75S2.25 17.385 2.25 12zm13.36-1.814a.75.75 0 10-1.22-.872l-3.236 4.53L9.53 12.22a.75.75 0 00-1.06 1.06l2.25 2.25a.75.75 0 001.14-.094l3.75-5.25z"
          clipRule="evenodd"
        />
      )}
    </motion.svg>
  );
}
