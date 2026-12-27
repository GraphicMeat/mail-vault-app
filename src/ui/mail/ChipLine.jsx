import React, { useLayoutEffect, useRef, useState } from 'react';
import { MoreHorizontal, X } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { Sheet } from './Sheet';
import { deskText } from './translate.js';

// Chips on one line. The ones past its end wrap out of sight, and a … button opens a sheet that
// lists them all (`items`: their labels), each with its own remove, and Clear all.
export function ChipLine({ title, items, onRemove, onClear, children }) {
  const t = useT();
  const fit = useRef(null);
  const list = useRef(null);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState(false);
  const measure = () => setMore(fit.current.scrollHeight > fit.current.clientHeight + 2);
  // The line keeps its size as chips come and go, so every render measures it.
  useLayoutEffect(measure);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(fit.current);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      {/* The arrow keys scroll to a chip out of sight; leaving the line shows its start again. */}
      <div ref={fit} className="chip-line-fit" onBlur={() => { fit.current.scrollTop = 0; }}>
        {children}
      </div>
      {more && (
        <button type="button" className="chip-line-more" aria-haspopup="dialog" aria-label={title} title={title}
          onClick={() => setOpen(true)}>
          <MoreHorizontal size={18} aria-hidden="true" />
        </button>
      )}
      {open && items.length > 0 && (
        <Sheet title={title} onClose={() => setOpen(false)}
          footer={<button type="button" onClick={() => { setOpen(false); onClear(); }}>{t('search.clearAll')}</button>}>
          <ul ref={list} tabIndex={-1} className="desk-group chip-line-list">
            {items.map((label, i) => (
              <li key={i}>
                <span>{label}</span>
                <button type="button" className="desk-icon" aria-label={deskText('Clear {label}', { label })}
                  onClick={() => { list.current.focus(); onRemove(i); }}>
                  <X size={16} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </Sheet>
      )}
    </>
  );
}
