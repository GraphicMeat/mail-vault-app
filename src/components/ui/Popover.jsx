import React, { forwardRef, useCallback, useContext, useEffect, useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { PortalHost } from './PortalHost';
import { motion, AnimatePresence } from 'framer-motion';
import { useViewportShift } from '../../hooks/useViewportShift';
import { hasOpenDialog, registerPopoverLayer } from '../../hooks/useDialogA11y';
import { Z } from './layers';

/**
 * A floating panel anchored to something the caller has already measured.
 *
 * Five places grew their own version of this: portal to `<body>`, a fixed
 * panel, a way to close on an outside click, and a surface that drifted
 * between `bg-mail-bg`/`bg-mail-surface`, `rounded-lg`/`rounded-xl` and
 * `shadow-lg`/`shadow-xl`/`shadow-2xl`. The panel chrome and the closing
 * behaviour live here; the anchor maths stays with the caller, because a
 * row menu clamping to a viewport edge and a submenu opening beside its
 * parent are genuinely different sums.
 *
 * Outside clicks are caught by a transparent layer under the panel rather
 * than by a document listener, so the click that closes the popover does not
 * also land on the row behind it.
 *
 * Whatever the caller's sum says, the panel ends up inside the window: a menu
 * opened on the bottom row used to run off the bottom edge and the only way
 * to its last items was to scroll the list and try again.
 *
 * @param {boolean} open
 * @param {Function} onClose
 * @param {Object} [style]      position, from the caller's own measurement
 * @param {'menu'|'panel'} [variant='menu']
 * @param {string} [role]       'menu' for an action list, else omit
 */
const VARIANTS = {
  menu: 'bg-mail-bg border border-mail-border rounded-lg py-1 min-w-[160px]',
  panel: 'bg-mail-surface border border-mail-border rounded-xl p-4',
};

export const Popover = forwardRef(function Popover({
  open,
  onClose,
  style,
  variant = 'menu',
  role,
  z,
  handlesTab = false,
  className = '',
  children,
  ...rest
}, ref) {
  const panelRef = useRef(null);
  const host = useContext(PortalHost);
  const setPanel = useCallback((node) => {
    panelRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  }, [ref]);
  // Stays armed through the exit animation (the panel is still mounted then),
  // and re-runs when the caller moves the panel after measuring its anchor.
  useViewportShift(panelRef, true, [open, style?.top, style?.left, style?.right, style?.bottom]);

  useEffect(() => open ? registerPopoverLayer(onClose, { handlesTab }) : undefined, [open, onClose, handlesTab]);
  // A panel still fading out takes no clicks: set before paint, as framer
  // would only apply an exit style a frame later.
  useLayoutEffect(() => {
    // Reopened mid-fade, framer may bring the same node back: clickable again.
    if (panelRef.current) panelRef.current.style.pointerEvents = open ? '' : 'none';
  }, [open]);

  const layer = z || (hasOpenDialog() ? Z.dialogPopover : Z.popover);

  // The backdrop lives outside AnimatePresence: it goes the moment the popover
  // closes. Kept through the panel's exit fade it swallowed the next click,
  // the one a person makes right after picking a row. The fading panel stops
  // taking clicks too.
  return createPortal(
    <>
      {open && (
        <div
          className={`fixed inset-0 ${layer}`}
          onClick={(e) => { e.stopPropagation(); onClose?.(); }}
        />
      )}
      <AnimatePresence>
        {open && (
          <motion.div
            ref={setPanel}
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.95 }}
            role={role}
            className={`fixed ${layer} ${VARIANTS[variant]} ${className}`}
            style={style}
            data-capture-exclude=""
            onClick={(e) => e.stopPropagation()}
            {...rest}
          >
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </>,
    host || document.body
  );
});

/**
 * A row in a `variant="menu"` popover. `tone="danger"` for anything that
 * destroys something — the only colour a menu row is allowed to carry.
 */
export function MenuItem({ tone = 'default', className = '', children, ...rest }) {
  const color = tone === 'danger' ? 'text-mail-danger' : 'text-mail-text';
  return (
    <button
      type="button"
      role={rest.role ?? 'menuitem'}
      className={`w-full px-3 py-2 text-left text-sm flex items-center gap-2 hover:bg-mail-surface-hover transition-colors disabled:opacity-50 ${color} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}
