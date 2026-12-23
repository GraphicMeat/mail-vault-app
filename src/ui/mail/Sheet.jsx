import React, { useContext, useLayoutEffect, useRef } from 'react';
import { PortalHost } from '../../components/ui/PortalHost';
import { useBackdropDismiss } from '../../hooks/useBackdropDismiss';
import { useT } from '../../i18n/index.js';
import { useSheetDrag } from '../../mobile/gestures/useSheetDrag.js';
import { createPortal } from 'react-dom';
import { ChevronLeft, X } from 'lucide-react';

// Where workspace.css draws it as a bottom sheet.
const atBottom = () => window.matchMedia?.('(pointer: coarse) and (max-width: 520px)').matches === true;

export function Sheet({ title, onClose, onBack, footer, children, role = 'dialog', describedBy }) {
  const t = useT();
  const host = useContext(PortalHost);
  const ref = useRef(null);
  const body = useRef(null);
  const backdrop = useBackdropDismiss(onClose);
  useSheetDrag(ref, { kind: 'sheet', onClose, when: atBottom });
  useLayoutEffect(() => {
    const el = ref.current;
    if (typeof el.showModal === 'function') el.showModal();
    else el.setAttribute('open', '');
    return () => el.close?.();
  }, []);
  useLayoutEffect(() => {
    body.current.scrollTop = 0;
    const initial = ref.current.querySelector('[data-initial-focus]') || ref.current;
    initial.focus({ preventScroll: true });
  }, [title]);
  return createPortal(
    <dialog
      ref={ref}
      role={role}
      className="desk-sheet"
      data-fold-slot="sheet"
      aria-label={title}
      aria-describedby={describedBy}
      tabIndex={-1}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') {
          e.preventDefault();
          (onBack || onClose)();
        }
      }}
      onCancel={(e) => {
        e.preventDefault();
        (onBack || onClose)();
      }}
      onMouseDown={backdrop.onMouseDown}
      onClick={(e) => {
        e.stopPropagation();
        backdrop.onClick(e);
      }}
    >
      <div className="desk-sheet-page">
        <header data-mv-sheet-handle="">
          {onBack && (
            <button data-nav-back="" aria-label={t('common.back')} onClick={onBack}>
              <ChevronLeft size={19} />
            </button>
          )}
          <h2>{title}</h2>
          <button type="button" aria-label={t('common.close')} onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <div className="desk-sheet-body" ref={body}>
          {children}
        </div>
        {footer && <footer>{footer}</footer>}
      </div>
    </dialog>,
    host || document.body,
  );
}
