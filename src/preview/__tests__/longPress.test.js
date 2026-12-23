// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchLongPress } from '../longPress';

// WKWebView sends no `contextmenu` for a finger held still, so what the shared UI opens by a right
// click (a folder's Rename, Move, Pin, Delete) had no way in on an iPhone.
let stop, menu, click, end;
beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="row"><span id="label">Rebels</span></div><div id="plain"></div><input id="field">';
  menu = vi.fn((e) => e.preventDefault());
  click = vi.fn();
  end = vi.fn();
  const row = document.getElementById('row');
  row.addEventListener('contextmenu', menu);
  for (const el of document.body.children) {
    el.addEventListener('click', click);
    el.addEventListener('pointercancel', end);
  }
  stop = watchLongPress();
});
afterEach(() => { stop(); vi.useRealTimers(); });

const at = (id) => document.getElementById(id);
function pointer(type, el, { x = 40, y = 60, pointerType = 'touch', isPrimary = true, button = 0 } = {}) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button });
  Object.defineProperties(event, { pointerType: { value: pointerType }, isPrimary: { value: isPrimary }, pointerId: { value: 7 } });
  el.dispatchEvent(event);
}
const tapClick = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

it('a held finger opens the menu a right click opens, where the finger is', () => {
  pointer('pointerdown', at('label'));
  vi.advanceTimersByTime(700);
  expect(menu).toHaveBeenCalledTimes(1);
  expect(menu.mock.calls[0][0]).toMatchObject({ clientX: 40, clientY: 60 });
});

it('lifting that finger does not press what is under it', () => {
  pointer('pointerdown', at('label'));
  vi.advanceTimersByTime(700);
  expect(end).toHaveBeenCalledTimes(1);
  pointer('pointerup', at('label'));
  tapClick(at('label'));
  expect(click).not.toHaveBeenCalled();
  // The next tap is a tap again.
  pointer('pointerdown', at('label'));
  pointer('pointerup', at('label'));
  tapClick(at('label'));
  expect(click).toHaveBeenCalledTimes(1);
});

it('a hold where nothing has a menu stays an ordinary press', () => {
  pointer('pointerdown', at('plain'));
  vi.advanceTimersByTime(700);
  pointer('pointerup', at('plain'));
  tapClick(at('plain'));
  expect(end).not.toHaveBeenCalled();
  expect(click).toHaveBeenCalledTimes(1);
});

it('a tap, a scroll, a second finger, a mouse and a text field open nothing', () => {
  pointer('pointerdown', at('label'));
  pointer('pointerup', at('label'));
  vi.advanceTimersByTime(700);
  pointer('pointerdown', at('label'));
  pointer('pointermove', at('label'), { y: 120 });
  vi.advanceTimersByTime(700);
  pointer('pointerdown', at('label'), { isPrimary: false });
  vi.advanceTimersByTime(700);
  pointer('pointerdown', at('label'), { pointerType: 'mouse' });
  vi.advanceTimersByTime(700);
  at('field').addEventListener('contextmenu', menu);
  pointer('pointerdown', at('field'));
  vi.advanceTimersByTime(700);
  expect(menu).not.toHaveBeenCalled();
});

it('leaves the hold to a web view that sends its own contextmenu (Android)', () => {
  pointer('pointerdown', at('label'));
  vi.advanceTimersByTime(400);
  at('label').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  vi.advanceTimersByTime(700);
  expect(menu).toHaveBeenCalledTimes(1);
});
