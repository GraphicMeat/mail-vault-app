import { useLayoutEffect, useRef } from 'react';

export function scrollStrip(el, event) {
  if (event.ctrlKey || event.metaKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientWidth : 1;
  const before = el.scrollLeft;
  el.scrollLeft += event.deltaY * unit * (getComputedStyle(el).direction === 'rtl' ? -1 : 1);
  if (before !== el.scrollLeft) event.preventDefault();
}

export function useHorizontalStrip(onScroll) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => onScroll?.(el);
    let lastActive, lastWidth;
    const ensureVisible = () => {
      const active = el.querySelector(':scope > :is([aria-current=true],[aria-current=page],[aria-selected=true],[data-selected])');
      const identity = active;
      if (active && (lastActive !== identity || lastWidth !== el.clientWidth)) {
        lastActive = identity;
        lastWidth = el.clientWidth;
        const box = el.getBoundingClientRect(),
          item = active.getBoundingClientRect();
        el.scrollLeft += Math.min(0, item.left - box.left) + Math.max(0, item.right - box.right);
      }
      update();
    };
    const wheel = (e) => scrollStrip(el, e);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(ensureVisible);
    observer?.observe(el);
    for (const child of el.children) observer?.observe(child);
    const changes = new MutationObserver(ensureVisible);
    changes.observe(el, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-current', 'aria-selected', 'data-selected'],
    });
    el.addEventListener('wheel', wheel, { passive: false });
    if (onScroll) el.addEventListener('scroll', update);
    ensureVisible();
    return () => {
      observer?.disconnect();
      changes.disconnect();
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('scroll', update);
    };
  }, [onScroll]);
  return ref;
}
