import React from 'react';

/** How long the arc takes to reach a new value. */
export const RING_FILL_MS = 300;

/**
 * A download in the space of an icon: the arc is the share that has arrived
 * (`value`, 0 to 1). With no value yet, or none to be had, a quarter arc turns.
 */
export function ProgressRing({ value = null, size = 16, label, className = '' }) {
  const known = value != null;
  const pct = known ? Math.round(value * 100) : 25;
  const circle = { cx: 8, cy: 8, r: 7, fill: 'none', strokeWidth: 2 };
  return (
    <svg
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={known ? pct : undefined}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className={`shrink-0 ${known ? '' : 'animate-spin'} ${className}`}
    >
      <circle {...circle} stroke="var(--mail-border)" />
      <circle
        {...circle}
        data-arc=""
        stroke="var(--mail-accent)"
        pathLength={100}
        strokeDasharray={`${pct} 100`}
        transform="rotate(-90 8 8)"
        style={{ transition: `stroke-dasharray ${RING_FILL_MS}ms linear` }}
      />
    </svg>
  );
}
