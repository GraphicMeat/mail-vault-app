import { useEffect, useRef, useState } from 'react';
import { useMailStore } from '../../stores/mailStore';
import { backfillTrackerVerdicts } from '../../services/rowVerdicts';
import { currentListView, useViewStore } from '../../stores/viewStore';
import { useSearchStore } from '../../stores/searchStore';
import { emailKey } from '../../stores/slices/unifiedHelpers';
import { shouldPrefetch } from '../../services/cachePressure';

export function useListScrollEffects({ loading, rowCount, scrollContainerRef, activeMailbox, activeAccountId, viewMode, isExplorer, grouped = false, searchActive, loadingMore, hasMoreEmails, virtualizer, threadedDisplay, loadMoreEmails, ROW_HEIGHT_DEFAULT }) {
  // Diagnostic: trace loading spinner condition
  useEffect(() => {
    if (loading && rowCount === 0) {
      const state = useMailStore.getState();
      console.log('[EmailList] SPINNER VISIBLE — loading=%s, rowCount=%d, emails=%d, sortedEmails=%d, viewMode=%s, activeMailbox=%s',
        loading, rowCount, state.emails.length, state.sortedEmails.length, state.viewMode, state.activeMailbox);
    }
  }, [loading, rowCount]);

  // Reset scroll position when switching mailbox, account, or view mode
  useEffect(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  }, [activeMailbox, activeAccountId, viewMode]);

  // The message a clicked notification opened, brought into sight in its view.
  const reveal = useViewStore(s => s.reveal);
  useEffect(() => {
    if (!reveal || isExplorer) return;
    const index = threadedDisplay.findIndex(row => (row.type === 'thread' ? row.thread.emails : [row.email])
      .some(email => email && emailKey(email) === reveal));
    if (index < 0) return;
    virtualizer.scrollToIndex(index, { align: 'auto' });
    useViewStore.setState({ reveal: null });
  }, [reveal, isExplorer, virtualizer, threadedDisplay]);

  // Auto-load more emails when approaching the end of the loaded list
  useEffect(() => {
    if (isExplorer || searchActive || loadingMore || !hasMoreEmails || viewMode === 'local') return;
    const items = virtualizer.getVirtualItems();
    const lastVisible = items[items.length - 1];
    if (lastVisible && lastVisible.index >= threadedDisplay.length - 20) {
      const timer = setTimeout(() => { loadMoreEmails(); }, 100);
      return () => clearTimeout(timer);
    }
  }, [isExplorer, virtualizer, threadedDisplay.length, hasMoreEmails, loadingMore, searchActive, viewMode, loadMoreEmails]);

  // A saved view pages on its own cursor. The explorer has no end to scroll
  // to (its folders are built from the rows), and under recipient headings
  // (`grouped`) older mail belongs above the end, so both ask for all of them.
  // A page that did not come is asked for again, less often each time: no
  // scroll would ask for it there.
  const viewCursor = useViewStore(s => (s.activeViewId ? s.moreCursor : null));
  const viewPaging = useViewStore(s => s.loadingMore);
  const [failed, setFailed] = useState({ cursor: null, times: 0 });
  useEffect(() => {
    if (!searchActive || !viewCursor || viewPaging) return;
    const last = virtualizer.getVirtualItems().at(-1);
    if (isExplorer || grouped || (last ? last.index : 0) >= rowCount - 20) {
      const times = failed.cursor === viewCursor ? failed.times : 0;
      const timer = setTimeout(async () => {
        if (!await useViewStore.getState().loadMore()) setFailed({ cursor: viewCursor, times: times + 1 });
      }, times ? Math.min(1000 * 2 ** (times - 1), 30_000) : 100);
      return () => clearTimeout(timer);
    }
  }, [isExplorer, grouped, virtualizer, rowCount, searchActive, viewCursor, viewPaging, failed]);

  // Tracker verdicts for rows nobody has opened. The scan needs a body and the
  // header cache has none, so the glyph used to appear only on messages that
  // had been read — invisible on a list of a thousand tracked newsletters.
  // Bodies already in the vault answer for free; this reads only what is on
  // screen, and only once per message.
  useEffect(() => {
    if (isExplorer) return;
    const container = scrollContainerRef.current;
    let timer = null;
    const run = () => {
      const headers = [];
      for (const item of virtualizer.getVirtualItems()) {
        const row = threadedDisplay[item.index];
        if (!row) continue;
        if (row.type === 'thread') headers.push(...row.thread.emails);
        else if (row.email) headers.push(row.email);
      }
      backfillTrackerVerdicts(headers, useMailStore.getState());
    };
    // Settle, then read. Mid-fling the visible window is a different set every
    // frame, and each one would cost a vault read per row.
    const arm = () => { clearTimeout(timer); timer = setTimeout(run, 400); };
    arm();
    container?.addEventListener('scroll', arm, { passive: true });
    return () => { clearTimeout(timer); container?.removeEventListener('scroll', arm); };
  }, [isExplorer, virtualizer, threadedDisplay]);

  // Idle memory trim — after scrolling settles, check pressure and trim if needed
  const scrollIdleTimerRef = useRef(null);
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const handleScroll = () => {
      // Re-arm pagination from the real scroll position. The auto-load effect
      // above cannot fire on scroll — the virtualizer instance is referentially
      // stable, so that effect's deps only change when the DATA changes. It
      // keeps a running load chain going but can never restart a dead one,
      // which left the list permanently stuck when the chain died silently
      // (offline blip, aborted probe). loadMoreEmails self-guards against
      // double-entry via `loadingMore`.
      if (currentListView() !== 'explorer'
        && container.scrollTop + container.clientHeight >= container.scrollHeight - 20 * ROW_HEIGHT_DEFAULT) {
        void useViewStore.getState().loadMore();
        const { hasMoreEmails, loadingMore, viewMode, loadMoreEmails } = useMailStore.getState();
        if (hasMoreEmails && !loadingMore && viewMode !== 'local' && !useSearchStore.getState().searchActive) {
          loadMoreEmails();
        }
      }
      if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current);
      scrollIdleTimerRef.current = setTimeout(() => {
        if (!shouldPrefetch()) {
          const { evictPrefetchEntries } = useMailStore.getState();
          if (evictPrefetchEntries) evictPrefetchEntries();
        }
      }, 1500);
    };
    container.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      container.removeEventListener('scroll', handleScroll);
      if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current);
    };
  }, []);
}
