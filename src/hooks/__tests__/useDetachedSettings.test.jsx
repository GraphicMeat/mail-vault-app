// @vitest-environment jsdom
/**
 * "Open in new window" moves Settings: the new window opens and the one in the main window
 * closes (it does not linger minimized). While it is open, Settings opened from the main
 * window brings that window forward instead of opening a second copy.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ready = [];
const focus = vi.fn();
let existing = null;
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => 'settings-1') }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name, cb) => { if (name === 'settings-window-ready') ready.push(cb); return () => {}; }),
  emitTo: vi.fn(async () => {}),
}));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: { getByLabel: vi.fn(async () => existing) } }));

const { invoke } = await import('@tauri-apps/api/core');
const { emitTo } = await import('@tauri-apps/api/event');
const { useDetachedSettings } = await import('../useDetachedSettings');

beforeEach(() => { vi.clearAllMocks(); ready.length = 0; existing = null; });
afterEach(cleanup);

describe('useDetachedSettings', () => {
  it('closes Settings in the main window once its own window opens, and hands it the state', async () => {
    const closeSettings = vi.fn();
    const { result } = renderHook(() => useDetachedSettings({ closeSettings, payload: () => ({ accounts: ['a1'] }) }));
    await act(() => result.current.detach({ tab: 'billing' }));
    expect(invoke).toHaveBeenCalledWith('open_auxiliary_window', expect.objectContaining({ kind: 'settings' }));
    expect(closeSettings).toHaveBeenCalled();
    const { token } = invoke.mock.calls[0][1];
    await act(() => ready[0]({ payload: { token, label: 'settings-1' } }));
    expect(emitTo).toHaveBeenCalledWith('settings-1', 'settings-window-payload', { token, request: { tab: 'billing' }, accounts: ['a1'] });
  });

  it('keeps Settings in the main window when its own window could not open', async () => {
    invoke.mockRejectedValueOnce(new Error('no window'));
    const closeSettings = vi.fn();
    const { result } = renderHook(() => useDetachedSettings({ closeSettings, payload: () => ({}) }));
    await act(() => result.current.detach({}));
    expect(closeSettings).not.toHaveBeenCalled();
  });

  it('brings the open Settings window forward instead of opening another', async () => {
    const closeSettings = vi.fn();
    const { result } = renderHook(() => useDetachedSettings({ closeSettings, payload: () => ({}) }));
    expect(await result.current.focusDetached()).toBe(false);
    await act(() => result.current.detach({}));
    existing = { setFocus: focus };
    expect(await result.current.focusDetached()).toBe(true);
    expect(focus).toHaveBeenCalled();
    closeSettings.mockClear();
    await act(() => result.current.detach({}));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(closeSettings).toHaveBeenCalled();
    // Closed by the user: Settings opens in the main window again.
    act(() => result.current.forget());
    expect(await result.current.focusDetached()).toBe(false);
  });
});
