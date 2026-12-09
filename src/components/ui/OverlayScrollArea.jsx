import React, { forwardRef, useCallback, useLayoutEffect, useRef, useState } from 'react';

const MIN_THUMB = 24;

/** The thumb's height and top for a scroller's metrics; null when nothing overflows. */
export function thumbGeometry({ scrollTop, scrollHeight, clientHeight }, min = MIN_THUMB) {
  if (!(clientHeight > 0) || !(scrollHeight > clientHeight + 1)) return null;
  const size = Math.min(clientHeight, Math.max(min, Math.round((clientHeight * clientHeight) / scrollHeight)));
  const progress = Math.min(1, Math.max(0, scrollTop / (scrollHeight - clientHeight)));
  return { size, offset: Math.round((clientHeight - size) * progress) };
}

const same = (a, b) => a === b || (!!a && !!b && a.size === b.size && a.offset === b.offset);

/**
 * A vertical scroller whose bar floats over the content, as macOS overlay scrollbars do, whatever the
 * system's scrollbar setting: the native bar is hidden (it would take layout width and push rows off
 * centre) and a see-through thumb is drawn on top. The frame takes the scroller's place in the layout
 * (`frameClassName`); everything else goes to the scroller itself, which `ref` points at.
 */
export const OverlayScrollArea = forwardRef(function OverlayScrollArea({ className = '', frameClassName = '', children, ...rest }, ref) {
  const scrollerRef = useRef(null);
  const [geometry, setGeometry] = useState(null);
  const [scrolling, setScrolling] = useState(false);
  const setRefs = useCallback(node => {
    scrollerRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  }, [ref]);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return undefined;
    let frame = 0;
    let idle = 0;
    const measure = () => { frame = 0; const next = thumbGeometry(el); setGeometry(prev => (same(prev, next) ? prev : next)); };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const onScroll = () => {
      schedule();
      setScrolling(true);
      clearTimeout(idle);
      idle = setTimeout(() => setScrolling(false), 800);
    };
    measure();
    el.addEventListener('scroll', onScroll, { passive: true });
    // The scroller's own box, and its direct children for content that grows or shrinks inside it.
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    const watch = () => { if (!resize) return; resize.disconnect(); resize.observe(el); for (const child of el.children) resize.observe(child); schedule(); };
    watch();
    const mutations = typeof MutationObserver === 'function' ? new MutationObserver(watch) : null;
    mutations?.observe(el, { childList: true });
    return () => {
      el.removeEventListener('scroll', onScroll);
      resize?.disconnect();
      mutations?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      clearTimeout(idle);
    };
  }, []);

  // Dragging the thumb scrolls by the same share of the content.
  const onThumbDown = event => {
    const el = scrollerRef.current;
    if (!el || !geometry || event.button !== 0) return;
    event.preventDefault();
    const thumb = event.currentTarget;
    thumb.setPointerCapture?.(event.pointerId);
    const startY = event.clientY;
    const startTop = el.scrollTop;
    const ratio = (el.scrollHeight - el.clientHeight) / Math.max(1, el.clientHeight - geometry.size);
    const move = e => { el.scrollTop = startTop + (e.clientY - startY) * ratio; };
    const up = () => { thumb.removeEventListener('pointermove', move); thumb.removeEventListener('pointerup', up); thumb.removeEventListener('pointercancel', up); };
    thumb.addEventListener('pointermove', move);
    thumb.addEventListener('pointerup', up);
    thumb.addEventListener('pointercancel', up);
  };

  return (
    <div className={`overlay-scroll-frame ${frameClassName}`.trim()} data-scrolling={scrolling || undefined}>
      <div ref={setRefs} className={`overlay-scroll ${className}`.trim()} {...rest}>{children}</div>
      {geometry && <div className="overlay-scroll-thumb" aria-hidden="true" onPointerDown={onThumbDown}
        style={{ height: `${geometry.size}px`, transform: `translateY(${geometry.offset}px)` }} />}
    </div>
  );
});
