// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchSwipeBack, watchSystemBack } from '../swipeBack';

const pressed = vi.fn();
let stop;

// jsdom lays nothing out: an element is drawn unless it or a parent is `hidden`.
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function rects() {
    return this.closest('[hidden]') ? [] : [{}];
  });
  stop = watchSwipeBack();
});
afterEach(() => {
  stop();
  document.body.innerHTML = '';
  pressed.mockReset();
  vi.restoreAllMocks();
});

function show(html) {
  document.body.innerHTML = html;
  for (const el of document.querySelectorAll('[data-nav-back]')) el.addEventListener('click', () => pressed(el.id));
}
function touch(type, el, x, y = 300) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const point = { identifier: 1, clientX: x, clientY: y, target: el };
  Object.assign(event, { touches: type === 'touchend' ? [] : [point], changedTouches: [point] });
  el.dispatchEvent(event);
  return event;
}
function swipe(el, from = 5, to = 600, y = 300) {
  touch('touchstart', el, from);
  touch('touchmove', el, (from + to) / 2, (300 + y) / 2);
  const last = touch('touchmove', el, to, y);
  touch('touchend', el, to, y);
  return last;
}
const at = (id) => document.getElementById(id);
const READER = '<button id="reader-back" data-nav-back></button><main id="page"></main>';

it('presses Back on a swipe from the left edge, and stops the page scrolling under it', () => {
  show(READER);
  expect(swipe(at('page')).defaultPrevented).toBe(true);
  expect(pressed.mock.calls).toEqual([['reader-back']]);
});

it('leaves a tap, a short drag, a scroll and a swipe from the middle alone', () => {
  vi.spyOn(Date, 'now').mockReturnValue(1000); // no speed, so distance alone decides
  show(READER);
  swipe(at('page'), 5, 5);
  swipe(at('page'), 5, 80);
  swipe(at('page'), 5, 15, 700);
  swipe(at('page'), 200, 900);
  expect(pressed).not.toHaveBeenCalled();
  swipe(at('page'));
  expect(pressed).toHaveBeenCalledTimes(1);
});

it('cancels the press the finger started on', () => {
  show(READER);
  const cancelled = vi.fn();
  at('page').addEventListener('pointercancel', cancelled);
  swipe(at('page'));
  expect(cancelled).toHaveBeenCalledTimes(1);
});

it('works over the mail body, which is a frame', () => {
  show(READER + '<iframe id="mail"></iframe>');
  const frame = at('mail');
  frame.dispatchEvent(new Event('load'));
  swipe(frame.contentDocument.body);
  expect(pressed.mock.calls).toEqual([['reader-back']]);
});

it('goes back one level: the innermost Back that is drawn and enabled', () => {
  show(READER + '<button id="step" data-nav-back></button><button id="off" data-nav-back disabled></button><div hidden><button id="gone" data-nav-back></button></div>');
  swipe(at('page'));
  expect(pressed.mock.calls).toEqual([['step']]);
});

it('stays in the dialog on top', () => {
  show(READER + '<div id="scrim"><div role="dialog" aria-modal="true" id="settings"><button id="settings-back" data-nav-back></button></div></div>');
  swipe(at('settings'));
  swipe(at('scrim'));
  expect(pressed.mock.calls).toEqual([['settings-back'], ['settings-back']]);
  at('settings-back').remove();
  swipe(at('settings'));
  swipe(at('scrim'));
  expect(pressed).toHaveBeenCalledTimes(2);
});

it('does not press a Back that an open drawer covers', () => {
  show(`<div aria-hidden="true">${READER}</div><div id="scrim"></div>`);
  swipe(at('scrim'));
  expect(pressed).not.toHaveBeenCalled();
});

it('gives Android Back the same button, instead of leaving the app', async () => {
  const off = watchSystemBack();
  const before = history.length;
  show(READER);
  await vi.waitFor(() => expect(history.length).toBe(before + 1));
  window.dispatchEvent(new PopStateEvent('popstate'));
  expect(pressed.mock.calls).toEqual([['reader-back']]);
  off();
});

// A back button without the marker is one the swipe cannot find.
it('finds the marker in every shared file that draws a Back button', () => {
  const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((f) => {
    if (f.isDirectory()) return f.name === '__tests__' ? [] : files(join(dir, f.name));
    return f.name.endsWith('.jsx') ? [join(dir, f.name)] : [];
  });
  const missing = [...files('src/components'), ...files('src/ui')].filter((file) => {
    const source = readFileSync(file, 'utf8');
    return /\bt\(['"](common\.back|(notes|insights|contacts|explorer)\.back|workspace\.back\w+)['"]\)/.test(source)
      && !source.includes('data-nav-back');
  });
  expect(missing).toEqual([]);
});

// Notes and Insights open mail inside themselves: one swipe closes that mail, not the whole page.
it('marks the X of a reader inside another page, not the main reader\'s', () => {
  expect(readFileSync('src/components/email/CloseViewerButton.jsx', 'utf8')).toContain("data-nav-back={onClose ? '' : undefined}");
});
