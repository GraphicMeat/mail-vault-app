// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: { getByLabel: vi.fn(async () => null) } }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ emitTo: vi.fn(), listen: vi.fn(async () => () => {}) }));

import { useComposeWindows } from '../useComposeWindows';

let now = 0;
beforeEach(() => { now = 1000; vi.spyOn(performance, 'now').mockImplementation(() => now); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const setup = () => {
  const { result } = renderHook(() => useComposeWindows());
  return { press: () => act(async () => { result.current.setComposeState({}); }), windows: () => result.current.composeWindows, hook: () => result.current };
};

it('a double press opens one new message', async () => {
  const { press, windows } = setup();
  await press();
  now += 200;
  await press();
  expect(windows()).toHaveLength(1);
});

it('a later press opens another', async () => {
  const { press, windows } = setup();
  await press();
  now += 700;
  await press();
  expect(windows()).toHaveLength(2);
});

it('a press right after the new message was minimized opens another', async () => {
  const { press, windows, hook } = setup();
  await press();
  act(() => hook().minimizeCompose(windows()[0].id));
  now += 200;
  await press();
  expect(windows()).toHaveLength(2);
});

it('a press right after the new message was closed opens one again', async () => {
  const { press, windows, hook } = setup();
  await press();
  act(() => hook().setComposeState(null));
  expect(windows()).toHaveLength(0);
  now += 200;
  await press();
  expect(windows()).toHaveLength(1);
});

it('a bubble whose close was cancelled does not ask again when it is opened', async () => {
  const { press, windows, hook } = setup();
  await press();
  const { id } = windows()[0];
  act(() => hook().minimizeCompose(id));
  act(() => hook().restoreCompose(id, { closeAsked: true }));
  expect(windows()[0].closeAsked).toBe(true);
  act(() => hook().minimizeCompose(id));
  expect(windows()[0]).toMatchObject({ minimized: true, closeAsked: false });
});
