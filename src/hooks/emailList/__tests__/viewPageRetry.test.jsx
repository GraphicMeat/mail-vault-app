// @vitest-environment jsdom
// The explorer has no end to scroll to, so nothing but the list itself asks for a view's next page:
// one page that failed used to leave the view cut short for good.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import '../../../services/workflows/bindStoreActions';
import { useViewStore } from '../../../stores/viewStore';
import { useListScrollEffects } from '../useListScrollEffects';

vi.mock('../../../services/rowVerdicts', () => ({ backfillTrackerVerdicts: vi.fn() }));
const { loadMore } = useViewStore.getState();
const virtualizer = { getVirtualItems: () => [], scrollToIndex: vi.fn() };
const props = { scrollContainerRef: { current: null }, virtualizer, threadedDisplay: [], rowCount: 9, searchActive: true, isExplorer: true, ROW_HEIGHT_DEFAULT: 50 };
// In steps: a render waits for its `act` to end.
const pass = async ms => { for (let at = 0; at < ms; at += 200) await act(() => vi.advanceTimersByTimeAsync(200)); };

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); useViewStore.setState({ activeViewId: null, moreCursor: null, loadingMore: false, loadMore }); });

it('asks for a failed page again, less and less often, until the view is whole', async () => {
  let down = true;
  const ask = vi.fn(async () => {
    if (!down) useViewStore.setState({ moreCursor: null });
    return !down;
  });
  useViewStore.setState({ activeViewId: 'v', moreCursor: { date: 1, rowId: 1 }, loadMore: ask });
  renderHook(() => useListScrollEffects(props));
  await pass(200);
  expect(ask).toHaveBeenCalledTimes(1);
  await pass(2000);
  expect(ask).toHaveBeenCalledTimes(2);
  await pass(120_000);
  const tries = ask.mock.calls.length;
  expect(tries).toBeGreaterThan(4);
  expect(tries).toBeLessThan(10);
  down = false;
  await pass(30_000);
  expect(ask).toHaveBeenCalledTimes(tries + 1);
  await pass(120_000);
  expect(ask).toHaveBeenCalledTimes(tries + 1);
});

it('asks for the page a view opened meanwhile needs once the one before is out of the way', async () => {
  const ask = vi.fn(async () => { if (useViewStore.getState().loadingMore) return false; useViewStore.setState({ moreCursor: null }); return true; });
  useViewStore.setState({ activeViewId: 'v', moreCursor: { date: 1, rowId: 1 }, loadingMore: true, loadMore: ask });
  renderHook(() => useListScrollEffects(props));
  await pass(5000);
  expect(ask).not.toHaveBeenCalled();
  act(() => useViewStore.setState({ loadingMore: false }));
  await pass(200);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(useViewStore.getState().moreCursor).toBe(null);
});

// Older mail joins a heading the reader has passed: read short, a group said it held less than it does.
it('asks for every page of a view grouped by recipient, wherever the reader is', async () => {
  const ask = vi.fn(async () => { useViewStore.setState({ moreCursor: null }); return true; });
  const top = { getVirtualItems: () => [{ index: 0 }, { index: 9 }], scrollToIndex: vi.fn() };
  const list = { ...props, isExplorer: false, virtualizer: top, rowCount: 500 };
  useViewStore.setState({ activeViewId: 'v', moreCursor: { date: 1, rowId: 1 }, loadMore: ask });
  const { rerender } = renderHook(p => useListScrollEffects(p), { initialProps: list });
  await pass(1000);
  expect(ask, 'a plain list waits for the scroll').not.toHaveBeenCalled();
  rerender({ ...list, grouped: true });
  await pass(200);
  expect(ask).toHaveBeenCalledTimes(1);
});
