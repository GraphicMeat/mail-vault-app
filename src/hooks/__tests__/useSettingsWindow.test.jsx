// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSettingsDetour, useSettingsWindow } from '../useSettingsWindow';
import { useUnsavedStore } from '../../stores/unsavedStore';

afterEach(cleanup);

describe('useSettingsWindow', () => {
  it('does not mount Settings before it is opened or when minimizing a closed window', () => {
    const { result } = renderHook(() => useSettingsWindow());
    expect(result.current.isMounted).toBe(false);
    expect(result.current.request).toBeNull();
    act(() => result.current.minimizeSettings());
    expect(result.current.status).toBe('closed');
    expect(result.current.request).toBeNull();
  });

  it('keeps the same session mounted while minimized and restores it from a generic opener', () => {
    const { result } = renderHook(() => useSettingsWindow());
    act(() => result.current.openSettings({ tab: 'accounts', accountId: 'studio', section: 'connection' }));
    const request = result.current.request;
    act(() => result.current.minimizeSettings());
    expect(result.current.isMounted).toBe(true);
    expect(result.current.isOpen).toBe(false);
    expect(result.current.isMinimized).toBe(true);
    expect(result.current.request).toBe(request);
    act(() => result.current.openSettings());
    expect(result.current.isOpen).toBe(true);
    expect(result.current.isMinimized).toBe(false);
    expect(result.current.request).toBe(request);
  });

  it('leaves an already open session intact when Settings is opened again without a destination', () => {
    const { result } = renderHook(() => useSettingsWindow());
    act(() => result.current.openSettings());
    const request = result.current.request;
    expect(request).toMatchObject({ tab: null, accountId: null, section: null });
    act(() => result.current.openSettings());
    expect(result.current.request).toBe(request);
  });

  it('opens explicit destinations as new sessions even when that same destination was requested before', () => {
    const { result } = renderHook(() => useSettingsWindow());
    const destination = { tab: 'accounts', accountId: 'studio', section: 'connection' };
    act(() => result.current.openSettings(destination));
    const firstRequest = result.current.request;
    act(() => result.current.minimizeSettings());
    act(() => result.current.openSettings(destination));
    expect(result.current.isOpen).toBe(true);
    expect(result.current.request).toMatchObject(destination);
    expect(result.current.request.id).not.toBe(firstRequest.id);
  });

  it('clears account and subsection targeting when opening a different page', () => {
    const { result } = renderHook(() => useSettingsWindow());
    act(() => result.current.openSettings({ tab: 'accounts', accountId: 'studio', section: 'connection' }));
    act(() => result.current.openSettings({ tab: 'billing' }));
    expect(result.current.request).toMatchObject({ tab: 'billing', accountId: null, section: null });
  });

  it('fully closes a minimized session, and a later generic open starts fresh', () => {
    const { result } = renderHook(() => useSettingsWindow());
    act(() => result.current.openSettings({ tab: 'accounts', accountId: 'studio', section: 'advanced' }));
    const firstId = result.current.request.id;
    act(() => result.current.minimizeSettings());
    act(() => result.current.closeSettings());
    expect(result.current.status).toBe('closed');
    expect(result.current.isMounted).toBe(false);
    expect(result.current.request).toBeNull();
    act(() => result.current.openSettings());
    expect(result.current.request).toMatchObject({ tab: null, accountId: null, section: null });
    expect(result.current.request.id).not.toBe(firstId);
  });

  /// A lesson's link to an Advanced page asks for Advanced for that visit; the request carries it
  /// to SettingsPage, and the next request (or a closed and reopened Settings) does not.
  it('carries a visit-only Advanced request, and drops it with the next request', () => {
    const { result } = renderHook(() => useSettingsWindow());
    act(() => result.current.openSettings({ tab: 'appearance', section: 'sidebar', sessionAdvanced: true }));
    expect(result.current.request).toMatchObject({ tab: 'appearance', section: 'sidebar', sessionAdvanced: true });
    act(() => result.current.openSettings({ tab: 'billing' }));
    expect(result.current.request.sessionAdvanced).toBe(false);
    act(() => result.current.closeSettings());
    act(() => result.current.openSettings());
    expect(result.current.request.sessionAdvanced).toBe(false);
  });
});

// Every way out of Settings goes through its window: none of them may drop an editor's words.
describe('Settings with an unsaved editor', () => {
  const edited = () => useUnsavedStore.getState().setGuard({ changes: ['Name'], save: async () => true, discard: async () => {} });
  const answer = choice => act(() => useUnsavedStore.getState().answer(choice));
  afterEach(() => useUnsavedStore.setState({ guard: null, pending: null, busy: false }));

  it('asks before it closes or goes to another page', async () => {
    const { result } = renderHook(() => useSettingsWindow());
    act(() => result.current.openSettings({ tab: 'views' }));
    const request = result.current.request;
    act(edited);
    act(() => result.current.closeSettings());
    expect(result.current.isOpen).toBe(true);
    await answer('keep');
    act(() => result.current.openSettings({ tab: 'billing' }));
    expect(result.current.request).toBe(request);
    await answer('discard');
    expect(result.current.request.tab).toBe('billing');
  });
});

describe('a window opened from Settings', () => {
  const setup = () => renderHook(() => { const settings = useSettingsWindow(); return { ...settings, ...useSettingsDetour(settings) }; });
  it('gives way to it and comes back when it closes', () => {
    const { result } = setup(); const show = vi.fn();
    act(() => result.current.openSettings({ tab: 'accounts', section: 'devices' }));
    act(() => result.current.leaveSettingsFor({ tab: 'accounts', section: 'devices' }, show)());
    expect(result.current.isMounted).toBe(false); expect(show).toHaveBeenCalledWith(true);
    act(() => result.current.backFrom(show)());
    expect(show).toHaveBeenLastCalledWith(false);
    expect(result.current.request).toMatchObject({ tab: 'accounts', section: 'devices' });
  });
  it('opened from elsewhere, or finished, goes back to nothing', () => {
    const { result } = setup(); const show = vi.fn();
    act(() => result.current.backFrom(show)());
    expect(result.current.isMounted).toBe(false);
    act(() => result.current.leaveSettingsFor({ tab: 'accounts' }, show)());
    act(() => result.current.stayOut());
    act(() => result.current.backFrom(show)());
    expect(result.current.isMounted).toBe(false);
  });
});
