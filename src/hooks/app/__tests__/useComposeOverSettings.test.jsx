// @vitest-environment jsdom
// Settings fills the phone's screen, over a compose window. An email unsubscribe in Settings opened
// its draft underneath, where nobody saw it.
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useComposeOverSettings } from '../useComposeOverSettings';

const show = props => {
  const minimizeSettings = vi.fn();
  const base = { composeWindows: [], settingsOpen: true, minimizeSettings };
  const { rerender } = renderHook(p => useComposeOverSettings(p), { initialProps: { ...base, ...props } });
  return { minimizeSettings, set: next => rerender({ ...base, ...props, ...next }) };
};

it('moves Settings aside when a message opens under it', () => {
  const { minimizeSettings, set } = show();
  expect(minimizeSettings).not.toHaveBeenCalled();
  set({ composeWindows: [{ id: 1, minimized: false }] });
  expect(minimizeSettings).toHaveBeenCalledTimes(1);
});

it('leaves Settings opened from a message in front of it', () => {
  const composeWindows = [{ id: 1, minimized: false }];
  const { minimizeSettings, set } = show({ composeWindows, settingsOpen: false });
  set({ composeWindows, settingsOpen: true });
  set({ composeWindows: [{ id: 1, minimized: true }], settingsOpen: true });
  expect(minimizeSettings).not.toHaveBeenCalled();
});

it('has nothing to move when Settings is closed, or the message is in its own window', () => {
  const { minimizeSettings, set } = show({ settingsOpen: false });
  set({ composeWindows: [{ id: 1, minimized: false }] });
  set({ settingsOpen: true, composeWindows: [{ id: 1, minimized: true }, { id: 2, minimized: false, detached: true }] });
  expect(minimizeSettings).not.toHaveBeenCalled();
});

it('stays when the newer of two messages closes', () => {
  const composeWindows = [{ id: 1, minimized: false }, { id: 2, minimized: false }];
  const { minimizeSettings, set } = show({ composeWindows, settingsOpen: false });
  set({ composeWindows, settingsOpen: true });
  set({ composeWindows: [composeWindows[0]], settingsOpen: true });
  expect(minimizeSettings).not.toHaveBeenCalled();
});
