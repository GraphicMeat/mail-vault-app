import {Timeline} from '../components/ui/primitives.js';
// Desktop's date scrubber (components/email/DateScrubber.jsx) on the phone: a rail on the list's
// trailing edge, with a month pill while it is dragged. The months come from the engine
// (`mobile.messages.months`: how many listed rows or conversations each month holds), so a month's
// first row is the sum of the rows above it and the list jumps there at once (the page cache loads
// the pages on the way). Keyboard (iPad): Up and Down step a month, Home and End go to the ends.
// Shown for a list that spans two months or more.
import React, { useEffect, useRef, useState } from 'react';
import { daemonCall } from './transport.js';
import { useT } from './i18n.js';
import { haptic } from './haptics.js';

/** Each month with the list index of its first row. */
export function monthStarts(months) {
  let index = 0;
  return (months || []).map((m) => {
    const out = { ...m, index };
    index += m.count;
    return out;
  });
}

/** The month that holds row `index`, or null. */
export function monthAt(months, index) {
  const starts = monthStarts(months);
  let found = null;
  for (const m of starts) {
    if (m.index > index) break;
    found = m;
  }
  return found;
}

const label = (m) => (m ? new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(new Date(m.year, m.month - 1, 1)) : '');

export default function DateScrubber({ accountId, folder, threads = false, total, rowHeight, scrollRef, version }) {
  const t = useT();
  const [months, setMonths] = useState([]);
  const [drag, setDrag] = useState(null); // { month, top } while dragged
  const [at, setAt] = useState(0); // index of the month in view (keyboard)
  const rail = useRef(null);

  useEffect(() => {
    let live = true;
    daemonCall('mobile.messages.months', { accountId, folder, threads, tzOffsetMinutes: -new Date().getTimezoneOffset() }).then(
      (r) => { if (live) setMonths(Array.isArray(r?.months) ? r.months : []); },
      () => {},
    );
    return () => { live = false; };
  }, [accountId, folder, threads, version]);

  if (!months || months.length < 2 || !total) return null;
  const starts = monthStarts(months);

  const go = (m) => {
    const el = scrollRef?.current;
    if (el) el.scrollTop = m.index * rowHeight;
  };
  const step = (i) => {
    const next = Math.max(0, Math.min(starts.length - 1, i));
    setAt(next);
    go(starts[next]);
  };
  const onKey = (e) => {
    const keys = { ArrowDown: at + 1, ArrowUp: at - 1, PageDown: at + 1, PageUp: at - 1, Home: 0, End: starts.length - 1 };
    if (!(e.key in keys)) return;
    e.preventDefault();
    step(keys[e.key]);
  };
  const scrub = (f) => {
    if (f == null) {setDrag(null); return;}
    const box = rail.current?.getBoundingClientRect();
    if (!box || !box.height) return;
    applyPosition(f,box);
  };
  const pick = (clientY) => {
    const box = rail.current?.getBoundingClientRect();
    if (!box || !box.height) return;
    const f = Math.max(0, Math.min(1, (clientY - box.top) / box.height));
    applyPosition(f,box);
  };
  const applyPosition = (f,box) => {
    const index = Math.min(total - 1, Math.floor(f * total));
    const m = monthAt(months, index);
    if (!m) return;
    if (m.index !== drag?.month?.index) haptic.selection();
    setDrag({ month: m, top: f * box.height });
    setAt(starts.findIndex((s) => s.index === m.index));
    const el = scrollRef?.current;
    if (el) el.scrollTop = index * rowHeight;
  };
  const shown = drag?.month || starts[at];
  const content = <>
      <span className="mv-scrubber__track" aria-hidden="true" />
      {drag && (
        <span className="mv-scrubber__pill" style={{ top: `${drag.top}px` }} aria-hidden="true">{label(drag.month)}</span>
      )}
  </>;
  if (Timeline) return (
    <Timeline ref={rail} className={`mv-scrubber${drag ? ' mv-scrubber--active' : ''}`}
      aria-label={t('list.timeline')} describe={label} currentIdx={at}
      segments={starts.map(m => ({...m, start:m.index/total}))}
      onScrub={scrub} onJump={m => step(starts.findIndex(s=>s.index===m.index))}>
      {content}
    </Timeline>
  );
  return (
    <div
      ref={rail}
      className={`mv-scrubber${drag ? ' mv-scrubber--active' : ''}`}
      role="slider"
      tabIndex={0}
      aria-label={t('list.timeline')}
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={starts.length - 1}
      aria-valuenow={at}
      aria-valuetext={label(shown)}
      onKeyDown={onKey}
      onTouchStart={(e) => pick(e.touches[0].clientY)}
      onTouchMove={(e) => pick(e.touches[0].clientY)}
      onTouchEnd={() => setDrag(null)}
      onTouchCancel={() => setDrag(null)}
    >
      {content}
    </div>
  );
}
