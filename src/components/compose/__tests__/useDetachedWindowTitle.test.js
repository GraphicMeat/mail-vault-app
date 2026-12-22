// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const setTitle = vi.hoisted(() => vi.fn(async () => {}));
const invoke = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ getCurrentWebviewWindow: () => ({ setTitle }) }));
const { usePrivacyStore } = await import('../../../stores/privacyStore');
const { useDetachedWindowTitle } = await import('../useDetachedWindowTitle');

afterEach(cleanup);
beforeEach(() => {
  setTitle.mockClear();
  act(() => usePrivacyStore.setState({ enabled: false, captureMask: false, peek: false }));
});

it('titles a detached compose window with its subject, following edits', () => {
  const { rerender } = renderHook(({ subject }) => useDetachedWindowTitle(true, subject, 'New Message'), { initialProps: { subject: 'Invoice' } });
  expect(setTitle).toHaveBeenLastCalledWith('Invoice');
  rerender({ subject: '  Invoice October  ' });
  expect(setTitle).toHaveBeenLastCalledWith('Invoice October');
});

// macOS puts the traffic lights back at its default place when the title
// changes; they move again only on a redraw.
it('redraws the title bar once the new title is set', async () => {
  renderHook(() => useDetachedWindowTitle(true, 'Invoice', 'New Message'));
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('redraw_titlebar'));
  expect(invoke.mock.invocationCallOrder.at(-1)).toBeGreaterThan(setTitle.mock.invocationCallOrder.at(-1));
});

it('falls back to the mode title while the subject is empty', () => {
  renderHook(() => useDetachedWindowTitle(true, '   ', 'New Message'));
  expect(setTitle).toHaveBeenLastCalledWith('New Message');
});

it('keeps the subject out of the title bar while privacy mode masks', () => {
  renderHook(() => useDetachedWindowTitle(true, 'Salary review', 'New Message'));
  expect(setTitle).toHaveBeenLastCalledWith('Salary review');
  act(() => usePrivacyStore.setState({ enabled: true }));
  expect(setTitle).toHaveBeenLastCalledWith('New Message');
});

it('leaves the main window title alone for an in-window compose', () => {
  renderHook(() => useDetachedWindowTitle(false, 'Invoice', 'New Message'));
  expect(setTitle).not.toHaveBeenCalled();
});

it('lets compose windows set their own title', async () => {
  const { readFileSync } = await import('node:fs');
  const capability = JSON.parse(readFileSync('src-tauri/capabilities/compose.json', 'utf8'));
  expect(capability.permissions).toContain('core:window:allow-set-title');
});
