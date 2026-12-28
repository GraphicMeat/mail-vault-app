// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useMailStore } from '../../stores/mailStore';
import { useViewStore } from '../../stores/viewStore';
import { useMailLoading } from '../useMailLoading';

afterEach(() => {
  cleanup();
  useMailStore.setState({ loading: false, loadingMore: false, manualRefreshSpinning: false, mailLoads: 0 });
  useViewStore.setState({ activeViewId: null, loading: false, loadingMore: false });
});

it('is on for every way mail comes into the list, and off after', () => {
  const { result } = renderHook(() => useMailLoading());
  expect(result.current).toBe(false);
  for (const [on, off] of [
    [{ loading: true }, { loading: false }],
    [{ loadingMore: true }, { loadingMore: false }],
    [{ manualRefreshSpinning: true }, { manualRefreshSpinning: false }],
    [{ mailLoads: 1 }, { mailLoads: 0 }],
  ]) {
    act(() => useMailStore.setState(on));
    expect(result.current, JSON.stringify(on)).toBe(true);
    act(() => useMailStore.setState(off));
    expect(result.current, JSON.stringify(off)).toBe(false);
  }
});

it('is on while a saved view loads, or its next page', () => {
  const { result } = renderHook(() => useMailLoading());
  act(() => useViewStore.setState({ activeViewId: 'v', loading: true }));
  expect(result.current).toBe(true);
  act(() => useViewStore.setState({ loading: false, loadingMore: true }));
  expect(result.current).toBe(true);
  act(() => useViewStore.setState({ loadingMore: false }));
  expect(result.current).toBe(false);
});
