import React from 'react';
import { Slider, SliderTrack, SliderThumb } from 'react-aria-components';
import './timeline.css';
export const Timeline = React.forwardRef(function Timeline(
  {
    segments,
    onScrub,
    currentIdx,
    onJump,
    describe,
    children,
    style,
    className,
    onPointerMove,
    onPointerLeave,
    'aria-label': label,
  },
  ref,
) {
  const [drag, setDrag] = React.useState(null);
  const last = segments.length - 1;
  const step = 10000;
  const indexAt = (value) =>
    Math.max(
      0,
      segments.findLastIndex((s) => s.start <= 1 - value / step + 0.00005),
    );
  const value = drag ?? Math.round((1 - (segments[currentIdx]?.start || 0)) * step);
  return (
    <Slider
      className={className}
      style={style}
      orientation="vertical"
      aria-label={label}
      minValue={0}
      maxValue={step}
      value={value}
      onChange={(v) => {
        setDrag(v);
        if (onScrub) {
          onScrub(1 - v / step);
          return;
        }
        const s = segments[indexAt(v)];
        if (s?.kind === 'loaded') onJump(s);
      }}
      onChangeEnd={(v) => {
        setDrag(null);
        if (onScrub) {
          onScrub(null);
          return;
        }
        const s = segments[indexAt(v)];
        if (s && s.kind !== 'loaded') onJump(s);
      }}
    >
      <SliderTrack
        ref={ref}
        className="review-timeline"
        data-testid="date-scrubber-rail"
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
      >
        {children}
        <SliderThumb
          aria-label={label}
          getValueLabel={() => describe(segments[indexAt(value)])}
          onKeyDownCapture={(e) => {
            const idx = Math.max(0, currentIdx);
            const next = {
              ArrowDown: idx + 1,
              ArrowUp: idx - 1,
              PageDown: idx + 1,
              PageUp: idx - 1,
              Home: 0,
              End: last,
            }[e.key];
            if (next == null || last < 0) return;
            e.preventDefault();
            e.stopPropagation();
            onJump(segments[Math.max(0, Math.min(last, next))]);
          }}
        />
      </SliderTrack>
    </Slider>
  );
});
