// A modal panel over the list: a bottom sheet or a leading-edge drawer, with a backdrop that
// closes it on tap. Focus moves into the panel on open and back to where it was on close.
// A sheet is dragged down to dismiss, the drawer toward its edge (gestures/useSheetDrag.js).
// `still` skips the entrance animation (the edge swipe pulls the drawer out by hand); `className`
// joins the panel's own.
import React, { useEffect, useRef } from 'react';
import { useSheetDrag } from './gestures/useSheetDrag.js';

export default function Sheet({ kind = 'sheet', label, onClose, still = false, className = '', children }) {
  const panel = useRef(null);
  useEffect(() => {
    const before = document.activeElement;
    panel.current?.focus();
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (before && typeof before.focus === 'function') before.focus();
    };
  }, [onClose]);
  useSheetDrag(panel, { kind, onClose });
  return (
    <div className={`mv-overlay mv-overlay--${kind}${still ? ' mv-overlay--still' : ''}`}>
      <div className="mv-overlay__backdrop" onClick={onClose} aria-hidden="true" />
      <div ref={panel} className={`mv-${kind}${className ? ` ${className}` : ''}`} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}
