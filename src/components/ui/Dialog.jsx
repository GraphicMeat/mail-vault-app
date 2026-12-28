import React, { useContext, useId } from 'react';
import { createPortal } from 'react-dom';
import { PortalHost } from './PortalHost';
import { motion, AnimatePresence } from 'framer-motion';
import { X } from 'lucide-react';
import { useDialogA11y } from '../../hooks/useDialogA11y';
import { useBackdropDismiss } from '../../hooks/useBackdropDismiss';
import { Z } from './layers';
import { useT } from '../../i18n';

/**
 * The app's modal dialog.
 *
 * Fourteen modals used to hand-roll this: six different shells, four scrim
 * opacities, four z values, three corner radii — and of the fourteen, three
 * carried `aria-modal` and two trapped focus. A dialog that does not trap
 * focus lets Tab walk into the 17,000-row list underneath it, which is how a
 * confirmation for "delete from server" ends up with the keyboard somewhere
 * else. That behaviour now lives in one place.
 *
 * Depth is scrim and hairline, never shadow (DESIGN.md, The No-Shadow Rule):
 * the app goes behind glass, the panel sits on the ground colour with a 1px
 * border.
 *
 * @param {boolean} open
 * @param {boolean} [keepMounted=false] retain a minimized working surface's
 *                                     forms and scroll containers while inert
 * @param {Function} onClose            backdrop click, Escape, and the X
 * @param {string}   [title]            renders the header and the close button
 * @param {React.ReactNode} [description] sets `aria-describedby`
 * @param {React.ReactNode} [icon]      leading element in the header
 * @param {React.ReactNode} [headerActions] controls at the top right, just
 *                                     left of the X (needs `title`)
 * @param {React.ReactNode} [footer]    action row, laid out by the caller
 * @param {'sm'|'md'|'lg'|'xl'|'full'} [size='md']
 * @param {'dialog'|'alertdialog'} [role='dialog']
 * @param {boolean}  [dismissable=true] false while an operation is in flight
 * @param {boolean}  [padded]          padding and the 8px content rhythm.
 *                                     Defaults to true for the sized dialogs
 *                                     and false for `full`/`custom`, which own
 *                                     their whole layout
 * @param {string}   [panelBg='bg-mail-bg'] the panel's ink step
 * @param {string}   [panelBorder]     a hairline other than `--mail-border`,
 *                                     for a dialog whose whole point is alarm
 * @param {boolean}  [portal=false]    render into the overlay host or `<body>` — for a dialog
 *                                     raised from inside a clipped or
 *                                     transformed subtree
 * @param {string}   [z]                a level from `./layers`, not a number
 * @param {string}   [closeSlot]        the X's own place on a foldable (styles/fold.css), for a
 *                                     dialog that fills a phone's screen
 * @param {string}   [foldSlot]         on a foldable, keeps the panel clear of the status cluster
 *                                     (styles/fold.css); a full-screen surface insets its own content
 */

const SIZES = {
  sm: 'w-full max-w-sm',
  md: 'w-full max-w-md',
  lg: 'w-full max-w-lg',
  xl: 'w-full max-w-2xl',
  full: 'w-full h-full',
  /* The caller sizes the panel itself, via panelClassName — for a working
     surface (Settings, an account form) that is a dialog by behaviour but a
     window by shape. */
  custom: '',
};

export function Dialog({
  open,
  keepMounted = false,
  onClose,
  title,
  description,
  icon,
  headerActions,
  footer,
  size = 'md',
  role = 'dialog',
  dismissable = true,
  padded,
  portal = false,
  panelBg = 'bg-mail-bg',
  panelBorder = 'border-mail-border',
  closeLabel,
  foldSlot = size === 'full' ? undefined : 'sheet',
  closeSlot,
  z = Z.dialog,
  className = '',
  panelClassName = '',
  children,
  ...rest
}) {
  const t = useT();
  const host = useContext(PortalHost);
  const titleId = useId();
  const descId = useId();
  const dismiss = dismissable ? onClose : undefined;
  const panelRef = useDialogA11y(open, dismiss, { preventScroll: keepMounted });
  const backdrop = useBackdropDismiss(dismiss);

  if (!open && !keepMounted) return null;

  const isFull = size === 'full' || size === 'custom';
  // A caller-sized panel lays itself out (Settings is a flex row, the full
  // reader is a flex column); wrapping its children in a padded, spaced box
  // collapses that layout into one column taller than the panel.
  const isPadded = padded ?? !isFull;

  const dialog = (
    <AnimatePresence>
      <div
        data-fold-slot={foldSlot}
        className={`fixed inset-0 ${z} flex items-center justify-center ${isFull ? '' : 'p-4'} ${className}`}
        /* Retain layout as well as React state: display:none can discard
           nested scroll positions. The inactive surface cannot receive input. */
        style={open ? undefined : { visibility: 'hidden', pointerEvents: 'none' }}
        inert={open ? undefined : ''}
        aria-hidden={open ? undefined : true}
        {...backdrop}
      >
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          aria-hidden="true"
          data-backdrop=""
          className="absolute inset-0 bg-black/50 backdrop-blur-sm"
        />

        <motion.div
          ref={panelRef}
          role={open ? role : undefined}
          aria-modal={open ? true : undefined}
          aria-labelledby={title ? titleId : undefined}
          aria-describedby={description ? descId : undefined}
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.95 }}
          /* A sized panel never outgrows the window: it stops at the
             container's padding and scrolls, instead of losing its footer
             below the bottom edge on a short window. */
          className={`mail-dialog relative min-w-0 ${SIZES[size]} ${isFull ? '' : `max-h-full overflow-y-auto rounded-2xl ${isPadded ? 'p-6' : ''}`} ${panelBg} border ${panelBorder} ${panelClassName}`}
          onClick={e => e.stopPropagation()}
          {...rest}
        >
          {title && headerActions && (
            /* Actions and the X share one flex row with the title, so a long
               label or title wraps instead of running under the other. The
               negative margins put the X where the absolute one sits. */
            <div className="flex items-center gap-3 mb-4">
              {icon}
              <h3 id={titleId} className="flex-1 min-w-0 text-lg font-semibold text-mail-text">{title}</h3>
              <div className="flex items-center gap-1 shrink-0 -my-2 -mr-2">
                {headerActions}
                <button
                  type="button"
                  onClick={onClose}
                  disabled={!dismissable}
                  aria-label={closeLabel || t('common.close')}
                  className="p-2 rounded-lg text-mail-text-muted hover:text-mail-text hover:bg-mail-surface-hover transition-colors disabled:opacity-50"
                >
                  <X size={18} />
                </button>
              </div>
            </div>
          )}

          {title && !headerActions && (
            <>
              <button
                type="button"
                data-fold-slot={closeSlot}
                onClick={onClose}
                disabled={!dismissable}
                aria-label={closeLabel || t('common.close')}
                className="absolute top-4 right-4 p-2 rounded-lg text-mail-text-muted hover:text-mail-text hover:bg-mail-surface-hover transition-colors disabled:opacity-50"
              >
                <X size={18} />
              </button>

              <div className="flex items-center gap-3 mb-4">
                {icon}
                <h3 id={titleId} className="text-lg font-semibold text-mail-text pr-8">{title}</h3>
              </div>
            </>
          )}

          {(description || children) && (
            /* A padded dialog stacks its own content on the 8px rhythm; an
               unpadded one draws flush bands and must not get gaps between
               them. */
            <div className={isPadded ? 'space-y-4' : 'contents'}>
              {description && (
                <div id={descId} className="text-sm text-mail-text-muted">
                  {typeof description === 'string' ? <p>{description}</p> : description}
                </div>
              )}
              {children}
            </div>
          )}

          {footer && <div className="flex flex-wrap gap-3 mt-6">{footer}</div>}
        </motion.div>
      </div>
    </AnimatePresence>
  );

  return portal ? createPortal(dialog, host || document.body) : dialog;
}
