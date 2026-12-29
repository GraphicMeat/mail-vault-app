// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { haptic } from '../../mobile/haptics';
import { useFocusStore } from '../../stores/focusStore';
import { useMailStore } from '../../stores/mailStore';
import { ShakeUndo, watchShake } from '../shake';

// The shells send `mv-shake` (Shake.swift, ShakeDetector.kt). A shake the page leaves alone is the
// system's: on an iPhone, its own "Undo Typing".
let stop, run, send, tick;
const store = useMailStore.getState;
beforeEach(() => {
  run = vi.fn(async () => {});
  send = vi.fn();
  tick = vi.spyOn(haptic, 'impact').mockImplementation(() => {});
  render(<><input data-testid="field" /><button data-testid="undo-send-btn" onClick={send} /><ShakeUndo /></>);
  act(() => store().setUndo({ labelKey: 'undo.deleted', labelParams: { count: 1 }, run }));
  stop = watchShake();
});
afterEach(() => {
  stop();
  cleanup();
  vi.restoreAllMocks();
  useMailStore.setState({ pendingSend: null, undo: null, undoAsking: false });
  useFocusStore.setState({ endsAt: null });
});

const shake = () => {
  const event = new Event('mv-shake', { cancelable: true });
  act(() => { window.dispatchEvent(event); });
  return event.defaultPrevented;
};
const question = () => screen.queryByRole('alertdialog');
const press = (name) => act(async () => { fireEvent.click(screen.getByText(name, { selector: '[role=alertdialog] button, [role=alertdialog] button *' })); });

it('asks before it takes back the last mail action', async () => {
  expect(shake()).toBe(true);
  expect(question().textContent).toContain('Moved 1 message to Trash');
  expect(tick).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
  expect(store().undoAsking).toBe(true);
  await press('Undo');
  expect(run).toHaveBeenCalledTimes(1);
  expect(question()).toBeNull();
  expect(store().undoAsking).toBe(false);
});

it('Cancel leaves it as it is, and a later shake asks again', async () => {
  shake();
  await press('Cancel');
  expect(run).not.toHaveBeenCalled();
  expect(question()).toBeNull();
  shake();
  expect(question()).toBeTruthy();
});

it('a second shake while it asks changes nothing', () => {
  shake();
  expect(shake()).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(tick).toHaveBeenCalledTimes(1);
});

it('asks nothing when there is nothing to undo', () => {
  act(() => store().setUndo({ labelKey: 'undo.deletedPermanently', labelParams: { count: 1 }, canUndo: false }));
  expect(shake()).toBe(true);
  expect(question()).toBeNull();
  expect(tick).not.toHaveBeenCalled();
});

it('asks about the message being sent first, and takes it back as its toast does', async () => {
  act(() => useMailStore.setState({ pendingSend: { id: 1 } }));
  shake();
  expect(question().textContent).toContain('Sending in a moment');
  await press('Undo');
  expect(send).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
});

it('goes away with what it asked about', () => {
  act(() => useMailStore.setState({ pendingSend: { id: 1 } }));
  shake();
  act(() => useMailStore.setState({ pendingSend: null }));
  expect(question()).toBeNull();
  expect(store().undoAsking).toBe(false);
});

it('leaves the shake to the system while typing', () => {
  screen.getByTestId('field').focus();
  expect(shake()).toBe(false);
  expect(question()).toBeNull();
});

it('asks nothing over a new message or another question', () => {
  document.body.insertAdjacentHTML('beforeend', '<div id="layer" role="dialog" aria-modal="true"></div>');
  expect(shake()).toBe(false);
  document.getElementById('layer').remove();
  expect(question()).toBeNull();
});

it('asks nothing while a Focus session covers the app', () => {
  useFocusStore.setState({ endsAt: Date.now() + 1000 });
  shake();
  expect(question()).toBeNull();
});
