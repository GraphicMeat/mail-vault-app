import { useEffect, useLayoutEffect, useRef } from 'react';

// Keep the query mounted while scrolling, including its draft and selected tags.
// Only the list's own scroll moves the controls, never a sheet or the reader.
export function useSearchScroll(rowsRef, scope, { searchRun, activeViewId } = {}) {
  const controlsRef = useRef(null);
  useEffect(() => {
    if ((searchRun || activeViewId) && rowsRef.current) rowsRef.current.scrollTop = 0;
  }, [rowsRef, searchRun, activeViewId]);

  useLayoutEffect(() => {
    const rows = rowsRef.current;
    const controls = controlsRef.current;
    if (scope == null || !rows || !controls) return;

    let away = false;
    let anchor = rows.scrollTop;
    const reveal = () => {
      away = false;
      anchor = Math.max(0, rows.scrollTop);
      controls.removeAttribute('data-search-away');
    };
    const scroll = () => {
      // When the keyboard or controls leave, the larger viewport can clamp
      // scrollTop at the end of the list. That isn't a change of direction.
      const end = Math.max(0, rows.scrollHeight - rows.clientHeight);
      const top = Math.max(0, Math.min(end, rows.scrollTop));
      if (away) {
        anchor = Math.min(end, Math.max(top, anchor));
        if (anchor - top >= 6 || (top === 0 && anchor > 0)) reveal();
      } else {
        anchor = Math.min(top, anchor);
        if (top - anchor < 12 || controls.querySelector('[data-testid="save-view-form"]')) return;
        away = true;
        anchor = top;
        controls.setAttribute('data-search-away', '');
        if (controls.contains(document.activeElement)) document.activeElement.blur();
      }
    };

    // When every result now fits, a reverse gesture produces no scroll event.
    let startY;
    const start = event => { startY = event.touches[0]?.clientY; };
    const move = event => {
      if (away && event.touches[0]?.clientY - startY >= 8) reveal();
    };
    const wheel = event => { if (away && event.deltaY < 0) reveal(); };
    const listeners = { scroll, wheel, touchstart: start, touchmove: move };
    for (const [type, handler] of Object.entries(listeners)) rows.addEventListener(type, handler, { passive: true });
    controls.addEventListener('focusin', reveal);
    return () => {
      for (const [type, handler] of Object.entries(listeners)) rows.removeEventListener(type, handler);
      controls.removeEventListener('focusin', reveal);
      reveal();
    };
  }, [rowsRef, scope]);
  return controlsRef;
}
