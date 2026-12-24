import { useVirtualizer } from '@tanstack/react-virtual';

/**
 * `useVirtualizer(options)` for rows that measure themselves (`measureElement`).
 *
 * `scrollToIndex` looks again a frame later, and for measured rows one more frame after that: it
 * asks for that one without checking that the list is still there (virtual-core 3.13.18,
 * dist/esm/index.js:737), and threw when it had closed. A list that is gone has no rows to wait
 * for: it then takes the other branch, which stops.
 */
export function useMeasuredVirtualizer(options) {
  const virtualizer = useVirtualizer(options);
  virtualizer.isDynamicMode = () => !!virtualizer.targetWindow && virtualizer.elementsCache.size > 0;
  return virtualizer;
}
