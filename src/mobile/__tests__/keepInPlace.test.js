// @vitest-environment jsdom
// A settings change keeps the control that made it under the finger. WebKit has no scroll
// anchoring, so a change that reflows the page above the control (a font, an opened section)
// slid it away; the settings body takes the shift back from its scroll.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { keepInPlace } from '../settings/keepInPlace.js';

function scroller() {
  const el = document.createElement('div');
  let top = 200;
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v) => { top = v; }, configurable: true });
  document.body.appendChild(el);
  return el;
}

/** Gives `el` a box at `at()` in the page, which scrolling `parent` moves the other way, as a browser does. */
function place(el, parent, at) {
  const start = parent.scrollTop;
  el.getBoundingClientRect = () => {
    const top = at() - (parent.scrollTop - start);
    return { top, bottom: top + 40, left: 0, right: 100, width: 100, height: 40 };
  };
}

function control(parent, tops) {
  const button = document.createElement('button');
  parent.appendChild(button);
  let at = tops[0];
  place(button, parent, () => at);
  return { button, move: (next) => { at = next; } };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('keepInPlace', () => {
  it('scrolls by however far the tapped control moved', () => {
    const body = scroller();
    const stop = keepInPlace(body);
    const { button, move } = control(body, [300]);
    button.click();
    move(380);
    vi.advanceTimersByTime(50);
    expect(body.scrollTop).toBe(280);
    stop();
  });

  it('follows a change that lands late, like an engine reply', () => {
    const body = scroller();
    const stop = keepInPlace(body);
    const { button, move } = control(body, [300]);
    button.click();
    vi.advanceTimersByTime(200);
    move(250);
    vi.advanceTimersByTime(50);
    expect(body.scrollTop).toBe(150);
    stop();
  });

  it('lets go once the finger is down again, so the user scrolls freely', () => {
    const body = scroller();
    const stop = keepInPlace(body);
    const { button, move } = control(body, [300]);
    button.click();
    body.dispatchEvent(new Event('touchstart', { bubbles: true }));
    move(380);
    vi.advanceTimersByTime(50);
    expect(body.scrollTop).toBe(200);
    stop();
  });

  it('holds also after a change event (a select)', () => {
    const body = scroller();
    const stop = keepInPlace(body);
    const select = document.createElement('select');
    body.appendChild(select);
    let at = 100;
    place(select, body, () => at);
    select.dispatchEvent(new Event('change', { bubbles: true }));
    at = 60;
    vi.advanceTimersByTime(50);
    expect(body.scrollTop).toBe(160);
    stop();
  });

  it('stops listening when stopped', () => {
    const body = scroller();
    keepInPlace(body)();
    const { button, move } = control(body, [300]);
    button.click();
    move(380);
    vi.advanceTimersByTime(50);
    expect(body.scrollTop).toBe(200);
  });
});
