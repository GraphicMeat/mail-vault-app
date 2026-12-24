import { useCallback, useEffect } from 'react';
import { emailKey } from '../../stores/slices/unifiedHelpers';
import { useAnchoredVirtualizer } from './useAnchoredVirtualizer';

// The rows of the list by date (and under recipient headings): one per mail or conversation, with
// the month header and the tips that stand above it in its slot.
export function useMailRowsVirtualizer({ scope, threadedDisplay, rowKeyOf, scrollContainerRef, enabled, rowHeight, headerHeight, monthHeaders, tipBandPx, tipPlacement }) {
  const getItemKey = useCallback((index) => {
    const item = threadedDisplay[index];
    if (!item) return index;
    if (item.type === 'thread') return `th-${item.thread.threadId}`;
    // A Sent copy can share its uid with a message of this folder in the same thread.
    if (item.type === 'thread-member') return `tm-${item.threadId}-${emailKey(item.email)}`;
    return `em-${item.email._accountId || ''}:${item.email.uid}`;
  }, [threadedDisplay]);

  const virtualizer = useAnchoredVirtualizer({
    count: threadedDisplay.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (i) => (monthHeaders.has(i) ? rowHeight + headerHeight : rowHeight) + tipBandPx(i),
    getItemKey,
    overscan: 5,
    enabled,
  }, {
    scope,
    rowId: (i) => {
      const item = threadedDisplay[i];
      // A conversation goes by its newest message, so one that got a reply is not followed to the
      // top; a message being read in an unfolded one is.
      return item.type === 'thread-member' ? `m-${emailKey(item.email)}` : rowKeyOf(item);
    },
  });

  useEffect(() => { virtualizer.measure(); }, [virtualizer, rowHeight, monthHeaders, tipPlacement]);

  return { virtualizer, getChronoItemKey: getItemKey };
}
