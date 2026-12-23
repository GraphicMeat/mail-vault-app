// @vitest-environment jsdom
//
// People double-click buttons. The first click opens the menu; the second landed on the layer under
// it (or on the button again) and closed it, so the menu only flashed.
import React, { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Popover, MenuItem } from '../../components/ui/Popover';
import { watchDoubleClicks } from '../doubleClickGuard';

const pick = vi.fn();
const count = vi.fn();
function Menu({ popup = 'menu' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button aria-haspopup={popup} onClick={() => setOpen(v => !v)}>More</button>
      <button onClick={count}>Plus</button>
      <Popover open={open} onClose={() => setOpen(false)} role="menu"><MenuItem onClick={pick}>Reply</MenuItem></Popover>
    </>
  );
}
const at = { clientX: 40, clientY: 40 };
const press = (el, detail, where = at) => {
  for (const type of ['pointerDown', 'mouseDown', 'pointerUp', 'mouseUp', 'click']) fireEvent[type](el, { ...where, detail });
};
const more = () => screen.getByText('More');
const layer = () => document.querySelector('.fixed.inset-0');
const menu = () => screen.queryByRole('menu');

let stop;
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance'] }); stop = watchDoubleClicks(); });
afterEach(() => { stop(); cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

it('leaves a menu open when its button is double-clicked, wherever the second click lands', () => {
  render(<Menu />);
  press(more(), 1);
  press(layer(), 2);
  expect(menu()).toBeTruthy();
  expect(layer()).toBeTruthy();
});

it('leaves it open when the second click lands on the button itself', () => {
  render(<Menu />);
  press(more(), 1);
  press(more(), 2);
  expect(layer()).toBeTruthy();
});

it('does the same for a button that names no popup but was covered by one', () => {
  render(<Menu popup={undefined} />);
  press(more(), 1);
  press(layer(), 2);
  expect(layer()).toBeTruthy();
});

it('knows the button of a list that opens on the press, over the button', () => {
  const later = vi.fn();
  render(<><button aria-haspopup="listbox">Review</button><div data-testid="underlay" onPointerDown={later} /></>);
  fireEvent.pointerDown(screen.getByText('Review'), at);
  fireEvent.click(screen.getByTestId('underlay'), { ...at, detail: 1 });
  press(screen.getByTestId('underlay'), 2);
  expect(later).not.toHaveBeenCalled();
});

it('closes on a click of its own: later, or somewhere else', () => {
  render(<Menu />);
  press(more(), 1);
  vi.advanceTimersByTime(600);
  press(layer(), 1);
  expect(layer()).toBeNull();
  press(more(), 1);
  press(layer(), 1, { clientX: 300, clientY: 300 });
  expect(layer()).toBeNull();
});

it('takes no quick second click from a button that opens nothing, nor a pick from the menu', () => {
  render(<Menu />);
  press(screen.getByText('Plus'), 1);
  press(screen.getByText('Plus'), 2);
  expect(count).toHaveBeenCalledTimes(2);
  press(more(), 1);
  press(screen.getByText('Reply'), 1, { clientX: 60, clientY: 90 });
  expect(pick).toHaveBeenCalledTimes(1);
});
