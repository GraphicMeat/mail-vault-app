// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const daemonCall = vi.hoisted(() => vi.fn());
vi.mock('../../../mobile/transport', () => ({ daemonCall }));
const { usePhoneOffline } = await import('../usePhoneOffline');

it('counts what the phone holds of the listed accounts', async () => {
  daemonCall.mockResolvedValue({ accounts: [
    { accountId: 'a', messages: 100, offline: 90 }, { accountId: 'b', messages: 100, offline: 10 }, { accountId: 'c', messages: 5, offline: 5 },
  ] });
  const { result, rerender } = renderHook(props => usePhoneOffline(props), { initialProps: { enabled: true, accountIds: ['a', 'b'], stamp: 1 } });
  await waitFor(() => expect(result.current).toEqual({ inVault: 100, loaded: 200, pct: 50 }));
  rerender({ enabled: true, accountIds: ['c'], stamp: 1 });
  await waitFor(() => expect(result.current).toEqual({ inVault: 5, loaded: 5, pct: 100 }));
});

it('says nothing when the engine cannot tell, and asks nothing on desktop', async () => {
  daemonCall.mockReset().mockRejectedValue(new Error('closed'));
  const { result } = renderHook(() => usePhoneOffline({ enabled: true, accountIds: ['a'], stamp: 1 }));
  await waitFor(() => expect(daemonCall).toHaveBeenCalledTimes(1));
  expect(result.current).toBeNull();
  daemonCall.mockClear();
  renderHook(() => usePhoneOffline({ enabled: false, accountIds: ['a'], stamp: 1 }));
  expect(daemonCall).not.toHaveBeenCalled();
});
