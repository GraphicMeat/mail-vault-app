// @vitest-environment jsdom
// New mail pushed the rows down under whoever had scrolled: the list kept its scroll offset, not its rows.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { useAnchoredVirtualizer } from '../useAnchoredVirtualizer';

const HEIGHT = 50;
let box;
let writes;
beforeEach(() => {
  vi.useFakeTimers();
  box = document.createElement('div');
  document.body.append(box);
  writes = [];
  let top = 0;
  Object.defineProperty(box, 'scrollTop', { get: () => top, set: (v) => { top = Math.max(0, v); writes.push(top); } });
});
afterEach(() => { cleanup(); box.remove(); vi.useRealTimers(); });

const upTo = (n) => Array.from({ length: n }, (_, i) => n - i);
function mount(rows, more = {}) {
  const props = (next, over = {}) => ({ rows: next, scope: 'inbox', enabled: true, ...more, ...over });
  const view = renderHook(({ rows: list, scope, enabled, heightOf = () => HEIGHT }) => useAnchoredVirtualizer({
    count: list.length, getScrollElement: () => box, estimateSize: (i) => heightOf(list[i]), getItemKey: (i) => list[i], enabled,
  }, { scope, rowId: (i) => list[i] }), { initialProps: props(rows) });
  let shown = rows;
  return {
    show: (next, over) => { shown = next; view.rerender(props(next, over)); },
    /** Where row `id` is drawn, from the top of the box. */
    at: (id) => {
      view.result.current.getTotalSize();
      return view.result.current.measurementsCache[shown.indexOf(id)].start - box.scrollTop;
    },
  };
}
const scrollTo = (top) => act(() => { box.scrollTop = top; box.dispatchEvent(new Event('scroll')); writes = []; });
const rest = () => act(() => { vi.advanceTimersByTime(1000); });
const touch = (type, target = box, touches = []) => act(() => {
  target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches }));
});

describe('a list scrolled down', () => {
  it('keeps the rows on screen where they are when mail comes above them', () => {
    const list = mount(upTo(100));
    scrollTo(1020);
    const before = list.at(80);
    list.show(upTo(105));
    expect(list.at(80)).toBe(before);
    expect(writes).toEqual([1270]);
  });

  it('does for each of several changes before the browser says it scrolled', () => {
    const list = mount(upTo(100));
    scrollTo(1020);
    const before = list.at(80);
    list.show(upTo(101));
    list.show(upTo(103));
    list.show(upTo(103).filter((id) => id !== 95));
    expect(list.at(80)).toBe(before);
  });

  it('shows the rows of the new place at once, not a frame later', () => {
    const rendered = [];
    const { rerender } = renderHook(({ rows }) => {
      const v = useAnchoredVirtualizer({ count: rows.length, getScrollElement: () => box, estimateSize: () => HEIGHT, getItemKey: (i) => rows[i],
        enabled: true, overscan: 0, observeElementRect: (_, cb) => { cb({ width: 100, height: 200 }); } }, { scope: 's', rowId: (i) => rows[i] });
      rendered.push(v.getVirtualItems().map((item) => item.key));
    }, { initialProps: { rows: upTo(100) } });
    scrollTo(1000);
    rerender({ rows: upTo(150) });
    expect(rendered.at(-1)).toContain(80);
  });

  it('stays by a row left when the one at the top went, and by heights when a row grew', () => {
    const list = mount(upTo(100));
    scrollTo(1020);
    const before = list.at(79);
    list.show(upTo(103).filter((id) => id !== 80));
    expect(list.at(79)).toBe(before);
    const now = list.at(78);
    list.show(upTo(103).filter((id) => id !== 80), { heightOf: (id) => (id === 90 ? 120 : HEIGHT), scope: 'inbox' });
    list.show(upTo(104).filter((id) => id !== 80), { heightOf: (id) => (id === 90 ? 120 : HEIGHT) });
    expect(list.at(78)).toBe(now);
  });

  it('is not moved by mail that comes under the rows, nor by a change of nothing', () => {
    const list = mount(upTo(100));
    scrollTo(1020);
    list.show([...upTo(100), -1, -2]);
    list.show([...upTo(100), -1, -2]);
    expect(writes).toEqual([]);
  });

  it('copes with a list that became shorter than the box, or empty', () => {
    const list = mount(upTo(100));
    scrollTo(1020);
    list.show([81, 80, 79]);
    expect(box.scrollTop).toBe(70);
    list.show([]);
    list.show(upTo(3));
    expect(box.scrollTop).toBe(70);
  });
});

it('at its top, a list shows new mail on top', () => {
  const list = mount(upTo(100));
  list.show(upTo(105));
  expect(box.scrollTop).toBe(0);
  expect(writes).toEqual([]);
});

it('another list starts at its top, whichever rows the two share', () => {
  const list = mount(upTo(100));
  scrollTo(1020);
  list.show(upTo(105), { scope: 'sent' });
  expect(box.scrollTop).toBe(0);
  list.show(upTo(110), { scope: 'sent' });
  expect(box.scrollTop).toBe(0);
});

it('does nothing while another layout has the box', () => {
  const list = mount(upTo(100));
  scrollTo(1020);
  list.show(upTo(105), { enabled: false });
  list.show(upTo(110), { enabled: true });
  expect(writes).toEqual([]);
});

describe('while a finger or the wheel scrolls', () => {
  it('holds the rows without moving the scroll, and moves it once after', () => {
    const list = mount(upTo(100));
    scrollTo(1020);
    touch('touchstart');
    list.show(upTo(102));
    scrollTo(1100);
    expect(list.at(80)).toBe(-100);
    list.show(upTo(105));
    expect(list.at(80)).toBe(-100);
    expect(writes).toEqual([]);
    touch('touchend');
    // Momentum goes on.
    for (let i = 0; i < 10; i++) { act(() => { vi.advanceTimersByTime(100); }); act(() => { box.dispatchEvent(new Event('scroll')); }); }
    expect(writes).toEqual([]);
    rest();
    expect(writes).toEqual([1350]);
    expect(list.at(80)).toBe(-100);
  });

  it('ends with the finger, also when its row was taken out of the page meanwhile', () => {
    const row = document.createElement('div');
    box.append(row);
    const list = mount(upTo(100));
    scrollTo(1020);
    touch('touchstart', row);
    list.show(upTo(105));
    row.remove();
    touch('touchend', row);
    rest();
    expect(writes).toEqual([1270]);
  });

  it('goes on until the last finger is up', () => {
    const list = mount(upTo(100));
    scrollTo(1020);
    touch('touchstart');
    list.show(upTo(105));
    touch('touchend', box, [{}]);
    rest();
    expect(writes).toEqual([]);
    touch('touchcancel');
    rest();
    expect(writes).toEqual([1270]);
  });

  it('that reached the top finds the new mail above', () => {
    const list = mount(upTo(100));
    scrollTo(200);
    act(() => { box.dispatchEvent(new Event('wheel')); });
    list.show(upTo(105));
    scrollTo(0);
    expect(list.at(100)).toBe(0);
    rest();
    expect(box.scrollTop).toBe(250);
    expect(list.at(100)).toBe(0);
  });

  // Pressed on the box itself, beside its rows: the scrollbar.
  const press = (type, target, more = {}) => act(() => {
    target.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { pointerType: 'mouse', buttons: 1, ...more }));
  });

  it.each([
    ['is let go of', () => press('pointerup', window, { buttons: 0 })],
    ['is let go of and only a later move of the mouse says so', () => press('pointermove', window, { buttons: 0 })],
    ['is taken away', () => press('pointercancel', window)],
  ])('holds the rows under a scrollbar being dragged until it %s', (_, letGo) => {
    const list = mount(upTo(100));
    scrollTo(1020);
    press('pointerdown', box);
    scrollTo(1100);
    list.show(upTo(105));
    expect(list.at(80)).toBe(-100);
    // The hand rests with the button down, then drags on.
    rest();
    press('pointermove', window);
    rest();
    expect(writes).toEqual([]);
    scrollTo(1200);
    expect(list.at(80)).toBe(-200);
    letGo();
    rest();
    expect(writes).toEqual([1450]);
    expect(list.at(80)).toBe(-200);
  });

  it('does not take a press on a row for one on the scrollbar', () => {
    const rowEl = document.createElement('div');
    box.append(rowEl);
    const list = mount(upTo(100));
    scrollTo(1020);
    press('pointerdown', rowEl);
    list.show(upTo(105));
    expect(writes).toEqual([1270]);
  });

  it('forgets what it held when another list opens', () => {
    const list = mount(upTo(100));
    scrollTo(1020);
    touch('touchstart');
    list.show(upTo(105));
    list.show(upTo(50), { scope: 'sent' });
    expect(list.at(50)).toBe(0);
    touch('touchend');
    rest();
    expect(box.scrollTop).toBe(0);
  });
});

it('a finger lifted off a list that is gone starts nothing', () => {
  const row = box.appendChild(document.createElement('div'));
  const view = renderHook(() => useAnchoredVirtualizer({ count: 5, getScrollElement: () => box, estimateSize: () => HEIGHT, enabled: true },
    { scope: 's', rowId: (i) => i }));
  touch('touchstart', row, [{}]);
  view.unmount();
  touch('touchend', row);
  expect(vi.getTimerCount()).toBe(0);
});
