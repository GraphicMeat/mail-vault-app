// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  Object.defineProperty(event, 'timeStamp', { value: 1000 }); // no speed, so distance alone decides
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

// The open mail lies over the list it came from, so it follows the finger instead of the chevron.
describe('the open mail', () => {
  const MAIL = `<button id="reader-back" data-nav-back></button>
    <div id="pane" data-mail-pane="reading"><div id="list" data-mail-list></div>
      <div id="reader" data-mail-reader><p id="text"></p><input id="field"><pre id="code"></pre><iframe id="mail"></iframe></div></div>`;
  const shift = () => Number(/translate3d\((-?[\d.]+)px/.exec(at('reader').style.transform)?.[1] ?? 0);
  const swiping = () => at('pane').hasAttribute('data-swiping');
  const still = () => vi.waitFor(() => expect(swiping()).toBe(false), 1500);
  const timed = (type, el, x, time) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const point = { clientX: x, clientY: 300 };
    Object.defineProperty(event, 'timeStamp', { value: time });
    Object.assign(event, { touches: type === 'touchend' ? [] : [point], changedTouches: [point] });
    el.dispatchEvent(event);
  };
  beforeEach(() => {
    show(MAIL);
    at('reader-back').addEventListener('click', () => { at('pane').dataset.mailPane = 'browsing'; });
  });

  it('follows the finger from anywhere in it, with the list under it, then goes back', async () => {
    touch('touchstart', at('text'), 400);
    touch('touchmove', at('text'), 510);
    expect(swiping()).toBe(true);
    expect(shift()).toBe(100); // less the 10px it took to tell a swipe from a scroll
    touch('touchmove', at('text'), 900);
    expect(shift()).toBe(490);
    expect(document.querySelector('.swipe-back-hint')).toBe(null);
    expect(pressed).not.toHaveBeenCalled();
    touch('touchend', at('text'), 900);
    await still();
    expect(pressed.mock.calls).toEqual([['reader-back']]);
    expect(at('reader').style.transform).toBe('');
    expect(at('list').style.transform).toBe('');
  });

  it('comes home when let go short, or taken over by a second finger', async () => {
    swipe(at('text'), 400, 500);
    await still();
    touch('touchstart', at('text'), 400);
    touch('touchmove', at('text'), 900);
    touch('touchcancel', at('text'), 900);
    await still();
    expect(pressed).not.toHaveBeenCalled();
    expect(shift()).toBe(0);
  });

  it('comes home when Back did not close it', async () => {
    at('reader-back').replaceWith(Object.assign(document.createElement('button'), { id: 'stays' }));
    at('stays').setAttribute('data-nav-back', '');
    swipe(at('text'), 100, 900);
    await still();
    expect(at('pane').dataset.mailPane).toBe('reading');
    expect(shift()).toBe(0);
  });

  it('can be caught on its way home', async () => {
    swipe(at('text'), 400, 500);
    touch('touchstart', at('text'), 400);
    touch('touchmove', at('text'), 900);
    expect(shift()).toBeGreaterThan(400);
    touch('touchend', at('text'), 900);
    await still();
    expect(pressed).toHaveBeenCalledTimes(1);
  });

  it('counts a quick flick, however few moves it had', async () => {
    timed('touchstart', at('text'), 300, 1000);
    timed('touchmove', at('text'), 360, 1040);
    timed('touchend', at('text'), 360, 1048);
    await still();
    expect(pressed).toHaveBeenCalledTimes(1);
  });

  it('forgets the speed of a finger that stopped', async () => {
    timed('touchstart', at('text'), 300, 1000);
    timed('touchmove', at('text'), 360, 1040);
    timed('touchend', at('text'), 360, 1600);
    await still();
    expect(pressed).not.toHaveBeenCalled();
  });

  it('leaves scrolled code, fields and a swipe the other way alone', () => {
    const code = at('code');
    code.style.overflowX = 'auto';
    Object.defineProperties(code, { scrollWidth: { value: 900 }, clientWidth: { value: 300 } });
    code.scrollLeft = 50;
    for (const [el, from, to] of [[code, 300, 900], [at('field'), 300, 900], [at('text'), 900, 300]]) {
      expect(swipe(el, from, to).defaultPrevented).toBe(false);
      expect(swiping()).toBe(false);
    }
  });

  it('does not take a touch the browser is already scrolling with', () => {
    touch('touchstart', at('text'), 300);
    const event = new Event('touchmove', { bubbles: true, cancelable: false });
    Object.assign(event, { touches: [{ clientX: 600, clientY: 300 }] });
    at('text').dispatchEvent(event);
    expect(swiping()).toBe(false);
  });

  it('tracks 1:1 over the mail body, whose frame moves with it', () => {
    const frame = at('mail');
    frame.getBoundingClientRect = () => ({ left: shift(), top: 0, width: 1000 });
    frame.dispatchEvent(new Event('load'));
    const body = frame.contentDocument.body;
    let finger = 300;
    touch('touchstart', body, finger);
    for (finger = 400; finger <= 700; finger += 100) touch('touchmove', body, finger - shift());
    expect(shift()).toBe(390);
  });

  it('keeps the finger when what it touched is replaced', async () => {
    const text = at('text');
    touch('touchstart', text, 300);
    touch('touchmove', text, 400);
    text.remove();
    touch('touchmove', text, 900);
    expect(shift()).toBe(590);
    touch('touchend', text, 900);
    await still();
    expect(pressed).toHaveBeenCalledTimes(1);
  });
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
