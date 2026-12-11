// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStartupKeychain } from '../useStartupKeychain';
import * as keychainSession from '../../../services/keychainSession';
import { useKeychainGateStore } from '../../../stores/keychainGateStore';

const ready = { enabled: true, settingsHydrated: true, quickLoadDone: true };

beforeEach(() => {
  vi.useFakeTimers();
  keychainSession.resetForRetry();
  useKeychainGateStore.setState({ blocked: false });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('startup keychain animation', () => {
  it('covers the language picker before asynchronous settings hydration', () => {
    keychainSession.recordOutcome('empty');
    const { result, rerender } = renderHook(useStartupKeychain, {
      initialProps: { ...ready, settingsHydrated: false },
    });

    expect(result.current).toBe('unlocking');
    rerender(ready);
    expect(result.current).toBeNull();
  });

  it('waits for the credential read even after quick load completes', () => {
    const { result, rerender } = renderHook(useStartupKeychain, {
      initialProps: { ...ready, quickLoadDone: false },
    });

    expect(result.current).toBe('unlocking');
    act(() => keychainSession.recordOutcome('requesting'));
    rerender(ready);
    expect(result.current).toBe('unlocking');

    act(() => keychainSession.recordOutcome('granted'));
    expect(result.current).toBe('unlocked');
    act(() => vi.advanceTimersByTime(450));
    expect(result.current).toBe('unlocked');
    act(() => vi.advanceTimersByTime(500));
    expect(result.current).toBeNull();
  });

  it('keeps waiting through a failed read while macOS Keychain is locked', () => {
    keychainSession.recordOutcome('unavailable');
    useKeychainGateStore.setState({ blocked: true });
    const { result } = renderHook(useStartupKeychain, { initialProps: ready });

    act(() => vi.advanceTimersByTime(30_000));
    expect(result.current).toBe('unlocking');

    act(() => useKeychainGateStore.setState({ blocked: false }));
    expect(result.current).toBe('unlocked');
    act(() => vi.advanceTimersByTime(950));
    expect(result.current).toBeNull();

    act(() => useKeychainGateStore.setState({ blocked: true }));
    expect(result.current).toBeNull();
  });

  it('never shows the opened vault after a cancelled read without a gate', () => {
    keychainSession.recordOutcome('requesting');
    const { result } = renderHook(useStartupKeychain, { initialProps: ready });

    expect(result.current).toBe('unlocking');
    act(() => keychainSession.recordOutcome('cancelled'));
    expect(result.current).toBeNull();
  });

  it('releases startup if quick load finishes without starting the read', () => {
    const { result } = renderHook(useStartupKeychain, { initialProps: ready });
    expect(result.current).toBeNull();
  });

  it('leaves startup elsewhere on its existing route', () => {
    keychainSession.recordOutcome('requesting');
    const { result } = renderHook(useStartupKeychain, {
      initialProps: { ...ready, enabled: false, settingsHydrated: false },
    });
    expect(result.current).toBeNull();
  });
});
