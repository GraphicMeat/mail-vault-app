// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const refreshCurrentView = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/mailStore', () => ({ useMailStore: { getState: () => ({ refreshCurrentView }) } }));
import { usePullToRefresh } from '../usePullToRefresh';

const touch = (clientY, defaultPrevented = false) => ({ touches: [{ clientY }], defaultPrevented });
const pull = async (claimed, controlsRef) => {
  const { result } = renderHook(() => usePullToRefresh({ scrollContainerRef: { current: { scrollTop: 0 } }, controlsRef }));
  act(() => result.current.handleTouchStart(touch(100)));
  act(() => result.current.handleTouchMove(touch(150)));
  act(() => result.current.handleTouchMove(touch(400, claimed)));
  const { pullDistance } = result.current;
  await act(() => result.current.handleTouchEnd());
  return pullDistance;
};

it('refreshes on a long pull', async () => {
  expect(await pull(false)).toBe(120);
  expect(refreshCurrentView).toHaveBeenCalledTimes(1);
});

it('reserves the first reverse pull for restoring hidden search controls', async () => {
  refreshCurrentView.mockClear();
  const controls = document.createElement('div');
  controls.setAttribute('data-search-away', '');
  expect(await pull(false, { current: controls })).toBe(0);
  expect(refreshCurrentView).not.toHaveBeenCalled();
});

// The finger that opened the quick action wheel moves over it, not the list.
it('lets go of the list once something else has taken the touch', async () => {
  refreshCurrentView.mockClear();
  expect(await pull(true)).toBe(0);
  expect(refreshCurrentView).not.toHaveBeenCalled();
});

// iOS stretches a list that is longer than the screen: its scrollTop is below 0 while it is pulled.
it('refreshes when the pulled list stretches past its top', async () => {
  refreshCurrentView.mockClear();
  const list = { scrollTop: 0 };
  const { result } = renderHook(() => usePullToRefresh({ scrollContainerRef: { current: list } }));
  act(() => result.current.handleTouchStart(touch(100)));
  list.scrollTop = -60;
  act(() => result.current.handleTouchMove(touch(400)));
  expect(result.current.pullDistance).toBe(120);
  await act(() => result.current.handleTouchEnd());
  expect(refreshCurrentView).toHaveBeenCalledTimes(1);
});

it('closes the gap without a refresh when the system takes the touch', () => {
  refreshCurrentView.mockClear();
  const { result } = renderHook(() => usePullToRefresh({ scrollContainerRef: { current: { scrollTop: 0 } } }));
  act(() => result.current.handleTouchStart(touch(100)));
  act(() => result.current.handleTouchMove(touch(400)));
  act(() => result.current.handleTouchCancel?.());
  expect(result.current.pullDistance).toBe(0);
  expect(refreshCurrentView).not.toHaveBeenCalled();
});
