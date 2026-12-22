// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { followFinger, shadowNextClick } from '../quickActionsFinger';

// The finger that opened the wheel with a long press is still down: it slides over the wedges,
// lifting on one runs it, and coming back to the centre (or lifting anywhere but a wedge) after
// it moved picks nothing and closes. A lift that never moved leaves the wheel open for taps.
let wedge;
let under;
let stop;
beforeEach(() => {
  wedge = document.createElement('button');
  wedge.className = 'quick-action-radial-item';
  wedge.onclick = vi.fn();
  document.body.append(wedge);
  under = null;
  document.elementFromPoint = () => under;
});
afterEach(() => { stop?.(); wedge.remove(); });

const pointer = (type, x, y) => window.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { clientX: x, clientY: y, isPrimary: true, pointerId: 1 }));

it('runs the wedge the finger lifts on', () => {
  const onDismiss = vi.fn();
  stop = followFinger({ x: 100, y: 100, onDismiss });
  under = wedge; pointer('pointermove', 160, 100);
  expect(wedge.hasAttribute('data-hot')).toBe(true);
  pointer('pointerup', 160, 100);
  expect(wedge.onclick).toHaveBeenCalledTimes(1);
  expect(onDismiss).not.toHaveBeenCalled();
});

it('picks nothing and closes when the finger comes back to the centre', () => {
  const onDismiss = vi.fn();
  stop = followFinger({ x: 100, y: 100, onDismiss });
  under = wedge; pointer('pointermove', 160, 100);
  under = null; pointer('pointermove', 102, 101);
  expect(wedge.hasAttribute('data-hot')).toBe(false);
  pointer('pointerup', 102, 101);
  expect(wedge.onclick).not.toHaveBeenCalled();
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

it('closes when the finger lifts outside the wheel after moving', () => {
  const onDismiss = vi.fn();
  stop = followFinger({ x: 100, y: 100, onDismiss });
  pointer('pointermove', 400, 400);
  pointer('pointerup', 400, 400);
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

it('leaves the wheel open for taps when the finger lifts where it pressed', () => {
  const onDismiss = vi.fn();
  stop = followFinger({ x: 100, y: 100, onDismiss });
  pointer('pointermove', 103, 102);
  pointer('pointerup', 103, 102);
  expect(onDismiss).not.toHaveBeenCalled();
  expect(wedge.onclick).not.toHaveBeenCalled();
});

// A touch's scroll is decided when it lands: a browser that found no blocking touchmove listener
// then sends the rest of that touch uncancelable, scrolls the list under the wheel and cancels
// the pointer. So the listener is there before any finger lands, and blocks only while following.
it('blocks touch scrolling with a listener that is in place before the finger lands', async () => {
  vi.resetModules();
  const spy = vi.spyOn(document, 'addEventListener');
  const fresh = await import('../quickActionsFinger');
  const early = spy.mock.calls.find(([type, , opts]) => type === 'touchmove' && opts?.passive === false);
  spy.mockRestore();
  expect(early).toBeTruthy();
  const touchmove = () => {
    const e = new Event('touchmove', { bubbles: true, cancelable: true });
    document.dispatchEvent(e);
    return e.defaultPrevented;
  };
  expect(touchmove()).toBe(false);
  stop = fresh.followFinger({ x: 100, y: 100 });
  expect(touchmove()).toBe(true);
  stop();
  stop = null;
  expect(touchmove()).toBe(false);
});

// Near the screen's edge the wheel cannot centre on the finger, which then starts on a wedge.
it('lights the wedge the finger is already on, but a lift that never moved runs nothing', async () => {
  const onDismiss = vi.fn();
  under = wedge;
  stop = followFinger({ x: 100, y: 100, onDismiss });
  await vi.waitFor(() => expect(wedge.hasAttribute('data-hot')).toBe(true));
  pointer('pointermove', 103, 102);
  pointer('pointerup', 103, 102);
  expect(wedge.onclick).not.toHaveBeenCalled();
  expect(onDismiss).not.toHaveBeenCalled();
});

it('keeps the wedge lit over the hairline gap beside it', () => {
  const wheel = document.createElement('div');
  wheel.className = 'quick-actions-radial';
  document.body.append(wheel);
  document.elementFromPoint = (x) => (x >= 160 ? wedge : wheel);
  stop = followFinger({ x: 100, y: 100 });
  pointer('pointermove', 157, 100);
  expect(wedge.hasAttribute('data-hot')).toBe(true);
  pointer('pointermove', 130, 100);
  expect(wedge.hasAttribute('data-hot')).toBe(false);
  wheel.remove();
});

// The browser follows the hold's lift with a click of its own, on the wedge that is under it by then.
it('swallows the click the browser makes of the lift, and lets the wheel run a wedge itself', () => {
  let click;
  const done = shadowNextClick({ addEventListener: (_, fn) => { click = fn; }, removeEventListener() {} });
  const made = (isTrusted) => {
    const e = { isTrusted, target: wedge, stopPropagation() {}, preventDefault: vi.fn() };
    click(e);
    return e.preventDefault.mock.calls.length;
  };
  expect(made(false)).toBe(0);
  expect(made(true)).toBe(1);
  done();
});
