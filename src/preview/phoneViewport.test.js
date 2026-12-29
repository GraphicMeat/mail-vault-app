// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useNarrow, useFoldSplit } from '../ui/workspace/useNarrow';
import { watchLateSize, watchPhoneViewport } from './phoneViewport';

it('keeps the unfolded Duo compact and restores wide layout on a tablet', () => {
  const root = document.documentElement;
  root.dataset.fold = 'open';
  const hook = renderHook(useNarrow);
  expect(hook.result.current).toBe(true);
  expect(root.hasAttribute('data-compact-workspace')).toBe(true);
  act(() => {
    delete root.dataset.fold;
    window.dispatchEvent(new Event('resize'));
  });
  expect(hook.result.current).toBe(false);
  expect(root.hasAttribute('data-compact-workspace')).toBe(false);
  hook.unmount();
});

it('keeps drawer navigation while switching between list-only and split mail', () => {
  const root = document.documentElement;
  root.dataset.fold = 'closed';
  const hook = renderHook(() => [useNarrow(), useFoldSplit()]);
  expect(hook.result.current).toEqual([true, false]);
  for (const open of [true, false]) {
    act(() => {
      root.dataset.fold = open ? 'open' : 'closed';
      window.dispatchEvent(new Event('resize'));
    });
    expect(hook.result.current).toEqual([true, open]);
  }
  hook.unmount();
  delete root.dataset.fold;
  root.removeAttribute('data-compact-workspace');
});

it('tracks keyboard resize, viewport panning and dismissal', () => {
  const viewport = Object.assign(new EventTarget(), { height: 644, offsetTop: 0, scale: 1 });
  const root = document.createElement('div');
  Object.defineProperty(root, 'clientHeight', { value: 644 });
  const stop = watchPhoneViewport(viewport, root);
  viewport.height = 305;
  viewport.dispatchEvent(new Event('resize'));
  expect(root.hasAttribute('data-phone-keyboard')).toBe(true);
  expect(root.style.getPropertyValue('--phone-height')).toBe('305px');
  viewport.offsetTop = 67;
  viewport.dispatchEvent(new Event('scroll'));
  expect(root.style.getPropertyValue('--phone-top')).toBe('67px');
  viewport.height = 644;
  viewport.offsetTop = 0;
  viewport.dispatchEvent(new Event('resize'));
  expect(root.style.getPropertyValue('--phone-height')).toBe('644px');
  expect(root.style.getPropertyValue('--phone-top')).toBe('0px');
  expect(root.hasAttribute('data-phone-keyboard')).toBe(false);
  stop();
  expect(root.style.getPropertyValue('--phone-top')).toBe('');
});

it('ends editing on a Duo fold without clearing the draft or blurring on keyboard resize', () => {
  const root = document.createElement('div');
  root.dataset.fold = 'closed';
  root.innerHTML = '<div class="compose-window"><input value="Draft"></div>';
  document.body.append(root);
  let width = 466;
  Object.defineProperty(root, 'clientWidth', { get: () => width });
  const viewport = Object.assign(new EventTarget(), { height: 330, offsetTop: 0, scale: 1 });
  const stop = watchPhoneViewport(viewport, root);
  const input = root.querySelector('input');
  input.focus();
  window.dispatchEvent(new Event('resize'));
  expect(document.activeElement).toBe(input);
  width = 951;
  window.dispatchEvent(new Event('resize'));
  expect(document.activeElement).not.toBe(input);
  expect(input.value).toBe('Draft');
  stop();
  root.remove();
});

// iOS draws a bar (arrows, check) over the page while a hardware keyboard types, and tells the page
// nothing: the visual viewport stays full. Send and Discard were under it.
/** A finger on `field`, then the focus it brings. */
function tap(field) {
  field.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  field.focus();
}

// A field a script focuses (Search, a dialog) brings no keyboard, so no bar either: 62pt at the
// foot of the page stood empty. A key pressed with no keyboard on screen says there is one.
it('leaves no room for a bar before a tap or a key says a hardware keyboard types', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const page = typingPage();
  const bar = () => page.root.hasAttribute('data-key-bar');
  const press = (key) => page.field('to').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  page.field('to').focus();
  vi.advanceTimersByTime(700);
  expect([bar(), page.frame()[0]]).toEqual([false, '669px']);
  // A tap in the field that has the focus already.
  tap(page.field('to'));
  vi.advanceTimersByTime(700);
  expect(bar()).toBe(true);
  page.field('to').blur();
  vi.advanceTimersByTime(60);
  page.field('host').focus();
  vi.advanceTimersByTime(700);
  expect(bar()).toBe(false);
  // A software key types with its keyboard up; Android names none.
  page.set({ height: 340 });
  press('a');
  expect(page.root.hasAttribute('data-hardware-keys')).toBe(false);
  page.set({ height: 669 });
  page.field('host').blur();
  vi.advanceTimersByTime(60);
  page.field('host').focus();
  vi.advanceTimersByTime(700);
  press('Unidentified');
  expect(bar()).toBe(false);
  press('b');
  expect([bar(), page.root.hasAttribute('data-hardware-keys')]).toEqual([true, true]);
  // From then on a script's focus types with it too, until a keyboard comes up on screen.
  page.field('host').blur();
  vi.advanceTimersByTime(60);
  page.field('to').focus();
  vi.advanceTimersByTime(700);
  expect(bar()).toBe(true);
  page.set({ height: 340 });
  expect(page.root.hasAttribute('data-hardware-keys')).toBe(false);
  page.set({ height: 669 });
  page.field('to').blur();
  vi.advanceTimersByTime(60);
  page.field('host').focus();
  vi.advanceTimersByTime(700);
  expect(bar()).toBe(false);
  page.stop();
});

// Forward opens a letter with To in focus: with a hardware keyboard iOS shows the bar at once, over
// Send, and before any key. The shell says so (MvNativePlugin.swift).
it('leaves room for the bar the shell reports, before a tap or a key', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const page = typingPage();
  const bar = () => page.root.hasAttribute('data-key-bar');
  const shown = () => window.dispatchEvent(new Event('mv-key-bar'));
  page.field('to').focus();
  shown();
  vi.advanceTimersByTime(700);
  expect([bar(), page.frame()[0]]).toEqual([true, '607px']);
  page.field('to').blur();
  vi.advanceTimersByTime(60);
  expect(bar()).toBe(false);
  // A late report leaves a screen keyboard alone, and none is heard once stopped.
  page.field('to').focus();
  page.set({ height: 340 });
  shown();
  expect(page.root.hasAttribute('data-hardware-keys')).toBe(false);
  page.set({ height: 669 });
  page.stop();
  shown();
  expect(page.root.hasAttribute('data-hardware-keys')).toBe(false);
});

it('keeps the page above the bar iOS shows with a hardware keyboard', () => {
  vi.useFakeTimers();
  const viewport = Object.assign(new EventTarget(), { height: 874, offsetTop: 0, scale: 1 });
  const root = document.createElement('div');
  root.innerHTML = '<input id="to"><input id="tick" type="checkbox"><button>x</button>';
  document.body.append(root);
  Object.defineProperty(root, 'clientHeight', { value: 874 });
  const stop = watchPhoneViewport(viewport, root);
  const height = () => root.style.getPropertyValue('--phone-height');
  tap(root.querySelector('#to'));
  expect(height()).toBe('874px');
  vi.advanceTimersByTime(700);
  expect(height()).toBe('812px');
  expect(root.hasAttribute('data-phone-keyboard')).toBe(true);
  expect(root.hasAttribute('data-key-bar')).toBe(true);
  // The screen keyboard says its own height, bar included.
  viewport.height = 540;
  viewport.dispatchEvent(new Event('resize'));
  expect(height()).toBe('540px');
  expect(root.hasAttribute('data-key-bar')).toBe(false);
  viewport.height = 874;
  viewport.dispatchEvent(new Event('resize'));
  expect(height()).toBe('812px');
  root.querySelector('#to').blur();
  vi.advanceTimersByTime(60);
  expect(height()).toBe('874px');
  expect(root.hasAttribute('data-phone-keyboard')).toBe(false);
  root.querySelector('#tick').focus();
  vi.advanceTimersByTime(700);
  expect(height()).toBe('874px');
  stop();
  const android = watchPhoneViewport(viewport, root, { keyBar: 0 });
  tap(root.querySelector('#to'));
  vi.advanceTimersByTime(700);
  expect(height()).toBe('874px');
  android();
  root.remove();
  vi.useRealTimers();
});

// Send or Close with a hardware keyboard: the letter goes with the field that had the focus, and a
// field taken off the page fires no focusout, nor does the viewport change.
it('gives the room of the bar back when the field goes with its letter', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const page = typingPage();
  const bar = () => page.root.hasAttribute('data-key-bar');
  tap(page.field('to'));
  vi.advanceTimersByTime(700);
  expect(bar()).toBe(true);
  // Something else on the page changes: still typing.
  page.field('form').append(document.createElement('p'));
  await Promise.resolve();
  vi.advanceTimersByTime(1000);
  expect(bar()).toBe(true);
  page.root.querySelector('.compose-window').remove();
  await Promise.resolve();
  vi.advanceTimersByTime(60);
  expect(bar()).toBe(false);
  expect(page.root.hasAttribute('data-phone-keyboard')).toBe(false);
  expect(page.frame()).toEqual(['669px', '0px']);
  // The next one brings it again.
  tap(page.field('host'));
  vi.advanceTimersByTime(700);
  expect(bar()).toBe(true);
  page.stop();
});

it('gives the room of the bar back at any change once no text field has the focus', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const page = typingPage();
  tap(page.field('host'));
  vi.advanceTimersByTime(700);
  page.field('host').remove();
  page.set({});
  expect(page.root.hasAttribute('data-key-bar')).toBe(false);
  page.stop();
});

/** A page 669pt high with a letter and a form in it, and the visual viewport over it. */
function typingPage(height = 669) {
  const root = document.createElement('div');
  root.innerHTML = '<div class="compose-window"><input id="to"></div><div id="form" style="overflow-y:auto"><input id="host"></div>';
  document.body.append(root);
  const size = { width: 951, height };
  Object.defineProperty(root, 'clientHeight', { get: () => size.height });
  Object.defineProperty(root, 'clientWidth', { get: () => size.width });
  const viewport = Object.assign(new EventTarget(), { height, offsetTop: 0, scale: 1 });
  const stop = watchPhoneViewport(viewport, root);
  return {
    root, size, viewport,
    field: (id) => root.querySelector('#' + id),
    frame: () => [root.style.getPropertyValue('--phone-height'), root.style.getPropertyValue('--phone-top')],
    set(values) { Object.assign(viewport, values); viewport.dispatchEvent(new Event('resize')); },
    stop() { stop(); root.remove(); vi.useRealTimers(); },
  };
}

// Folding or unfolding while a letter was typed left WebKit's pan of the old keyboard in place: the
// letter was drawn 290pt too low, or its Close and Minimize above the screen, until a rotation.
it('never pans further than the keyboard is high', () => {
  const page = typingPage();
  page.field('to').focus();
  page.set({ height: 337, offsetTop: 280 });
  expect(page.frame()).toEqual(['337px', '280px']);
  page.set({ height: 669, offsetTop: 280 });
  expect(page.frame()).toEqual(['669px', '0px']);
  page.set({ height: 400, offsetTop: 300 });
  expect(page.frame()).toEqual(['400px', '269px']);
  page.stop();
});

// The app stayed at the height left over the keyboard, a third of the open screen empty, through
// Home, Settings and two rotations.
it('fills the screen again when no text field has the focus, whatever WebKit still reports', () => {
  vi.useFakeTimers();
  const page = typingPage();
  page.field('to').focus();
  page.set({ height: 337, offsetTop: 280 });
  // Closed with its letter: a field taken off the page fires no focusout.
  page.field('to').remove();
  page.set({});
  // A keyboard on its way out keeps its room: nothing moves under a tap.
  vi.advanceTimersByTime(100);
  expect(page.frame()).toEqual(['337px', '280px']);
  vi.advanceTimersByTime(1000);
  expect(page.frame()).toEqual(['669px', '0px']);
  expect(page.root.hasAttribute('data-phone-keyboard')).toBe(false);
  // Turned, with the old height still reported.
  page.size.height = 951;
  page.set({ height: 337 });
  expect(page.frame()).toEqual(['951px', '0px']);
  // The next field brings the keyboard back.
  page.field('host').focus();
  page.set({ height: 500, offsetTop: 0 });
  expect(page.frame()).toEqual(['500px', '0px']);
  expect(page.root.hasAttribute('data-phone-keyboard')).toBe(true);
  page.stop();
});

it('fills the screen once typing ended when WebKit reports no height at all', () => {
  // Unfolded with the screen keyboard up, it says 0 from then on.
  vi.useFakeTimers();
  const page = typingPage();
  page.field('to').focus();
  page.set({ height: 306, offsetTop: 0 });
  page.field('to').blur();
  page.set({ height: 0, offsetTop: 3 });
  vi.advanceTimersByTime(1000);
  expect(page.frame()).toEqual(['669px', '0px']);
  expect(page.root.hasAttribute('data-phone-keyboard')).toBe(false);
  page.stop();
});

it('counts the bar of a hardware keyboard once when WebKit reports it', () => {
  vi.useFakeTimers();
  const page = typingPage();
  tap(page.field('to'));
  vi.advanceTimersByTime(700);
  expect(page.frame()[0]).toBe('607px');
  page.set({ height: 601 });
  expect(page.frame()[0]).toBe('601px');
  expect(page.root.hasAttribute('data-key-bar')).toBe(true);
  page.stop();
});

// Add account: the keyboard covered IMAP Host until the first letter was typed.
it('brings any focused field over the keyboard, not only one of a letter', () => {
  vi.stubGlobal('requestAnimationFrame', (fn) => { fn(); return 1; });
  const page = typingPage();
  const form = page.field('form');
  Object.defineProperties(form, { scrollHeight: { value: 1200 }, clientHeight: { value: 669 } });
  form.getBoundingClientRect = () => ({ top: 0, bottom: 669, height: 669 });
  page.field('host').getBoundingClientRect = () => ({ top: 560, bottom: 600, height: 40 });
  page.field('host').focus();
  expect(form.scrollTop).toBe(0);
  page.set({ height: 337 });
  expect(form.scrollTop).toBe(600 - 337 + 10);
  page.stop();
  vi.unstubAllGlobals();
});

// A contact's mail search: its own scroll box lay under the keyboard, in a page that scrolls too.
it('scrolls every box around a focused field, not only the nearest one', () => {
  vi.stubGlobal('requestAnimationFrame', (fn) => { fn(); return 1; });
  const page = typingPage();
  const form = page.field('form');
  const outer = document.createElement('div');
  outer.style.overflowY = 'auto';
  form.replaceWith(outer);
  outer.append(form);
  for (const box of [outer, form]) Object.defineProperties(box, { scrollHeight: { value: 1200 }, clientHeight: { value: 300 } });
  outer.getBoundingClientRect = () => ({ top: 0, bottom: 337, height: 337 });
  form.getBoundingClientRect = () => ({ top: 400 - outer.scrollTop, bottom: 700 - outer.scrollTop, height: 300 });
  page.field('host').getBoundingClientRect = () => ({ top: 410 - outer.scrollTop - form.scrollTop, bottom: 450 - outer.scrollTop - form.scrollTop, height: 40 });
  page.field('host').focus();
  page.set({ height: 337 });
  expect(page.field('host').getBoundingClientRect().bottom).toBeLessThanOrEqual(337 - 10);
  page.stop();
  vi.unstubAllGlobals();
});

// Find folder: in view at the foot of the sidebar, what it found was under the keyboard.
it('puts Find folder at the top, under the drawer header that stays, for what it finds to show', () => {
  vi.stubGlobal('requestAnimationFrame', (fn) => { fn(); return 1; });
  const page = typingPage();
  const drawer = page.field('form');
  drawer.innerHTML = '<div class="sidebar-header" style="position:sticky;top:0"></div><div class="sidebar-find-row"><input id="find"></div>';
  Object.defineProperties(drawer, { scrollHeight: { value: 1200 }, clientHeight: { value: 337 } });
  Object.defineProperty(drawer.firstChild, 'offsetHeight', { value: 64 });
  drawer.getBoundingClientRect = () => ({ top: 0, bottom: 337, height: 337 });
  page.field('find').getBoundingClientRect = () => ({ top: 280, bottom: 310, height: 30 });
  page.field('find').focus();
  page.set({ height: 337 });
  expect(drawer.scrollTop).toBe(280 - 64 - 10);
  page.stop();
  vi.unstubAllGlobals();
});

// The frame already stands over the keyboard, so the pan is of no use, and one WebKit forgets (a
// fold, a switch to a hardware keyboard) left a third of the screen empty.
it('takes the pan back once what is typed in is in view without it', () => {
  vi.useFakeTimers();
  const back = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const page = typingPage();
  page.field('to').focus();
  page.set({ height: 337, offsetTop: 280 });
  // Not while it is still moving.
  vi.advanceTimersByTime(60);
  page.set({ offsetTop: 281 });
  vi.advanceTimersByTime(100);
  expect(back).not.toHaveBeenCalled();
  vi.advanceTimersByTime(100);
  expect(back).toHaveBeenCalledExactlyOnceWith(0, 0);
  page.set({ offsetTop: 0 });
  vi.advanceTimersByTime(500);
  expect(back).toHaveBeenCalledTimes(1);
  // A field with a place of its own, which only the pan shows: left alone.
  page.field('host').getBoundingClientRect = () => ({ top: 560, bottom: 600, height: 40 });
  page.field('host').focus();
  page.set({ offsetTop: 300 });
  vi.advanceTimersByTime(500);
  expect(back).toHaveBeenCalledTimes(1);
  expect(page.frame()[1]).toBe('300px');
  // Pinched in: the reader's own view.
  page.set({ scale: 2, offsetTop: 40 });
  vi.advanceTimersByTime(500);
  expect(back).toHaveBeenCalledTimes(1);
  page.stop();
  back.mockRestore();
});

// WebKit pans the page to the field while the keyboard comes, and tells of the whole pan at once: the
// page jumped down, slid back and jumped again (a tap on Email address, 2026-12-29). The shell holds
// the page still (FieldPan.swift) for a field the frame brings over the keyboard.
it('tells the shell which field needs no pan', () => {
  const page = typingPage();
  const postMessage = vi.fn();
  window.webkit = { messageHandlers: { mvFieldPan: { postMessage } } };
  page.field('to').focus();
  // Outside every frame that ends at the keyboard only the pan shows it.
  page.field('host').focus();
  expect(postMessage.mock.calls).toEqual([[true], [false]]);
  delete window.webkit;
  page.stop();
});

// Search's filters, tags and history and Move to folder still jumped: a bottom sheet ends at the
// keyboard too, and a panel at its button keeps its search field, at its top, in view.
it.each(['desk-sheet', 'sender-panel', 'email-selector-panel', 'folder-tabs-panel', 'sidebar-account-chooser'])(
  'tells the shell that a field in a .%s needs no pan', (layer) => {
    const page = typingPage();
    const postMessage = vi.fn();
    window.webkit = { messageHandlers: { mvFieldPan: { postMessage } } };
    const box = document.createElement('div');
    box.className = layer;
    page.field('host').replaceWith(box);
    const input = box.appendChild(document.createElement('input'));
    input.focus();
    expect(postMessage).toHaveBeenLastCalledWith(true);
    delete window.webkit;
    page.stop();
  });

// Unfolding while typing: the window's resize came with the folded width, and the open one only in
// a later event of the visual viewport. The page went on as the folded phone until the next turn.
it('tells the page of a size that arrives after its resize event', () => {
  const viewport = new EventTarget();
  const win = Object.assign(new EventTarget(), { innerWidth: 466, innerHeight: 678, visualViewport: viewport });
  const root = { clientHeight: 678 };
  const seen = [];
  const stop = watchLateSize(win, root);
  win.addEventListener('resize', () => seen.push(win.innerWidth));
  root.clientHeight = 669;
  win.dispatchEvent(new Event('resize'));
  viewport.dispatchEvent(new Event('resize'));
  expect(seen).toEqual([466]);
  win.innerWidth = 951;
  viewport.dispatchEvent(new Event('resize'));
  viewport.dispatchEvent(new Event('scroll'));
  expect(seen).toEqual([466, 951]);
  // A keyboard shortens the window and nothing else.
  win.innerHeight = 398;
  viewport.dispatchEvent(new Event('resize'));
  expect(seen).toHaveLength(2);
  stop();
  win.innerWidth = 466;
  viewport.dispatchEvent(new Event('resize'));
  expect(seen).toHaveLength(2);
});

it('shows the first, empty line of a letter under its formatting bar', () => {
  vi.stubGlobal('requestAnimationFrame', (fn) => { fn(); return 1; });
  const page = typingPage();
  const letter = page.root.querySelector('.compose-window');
  letter.innerHTML = '<div class="compose-scroll"><div data-testid="editor-toolbar" style="position:sticky;top:0"></div><div id="body" contenteditable="true" tabindex="0"><p id="line"><br></p></div></div>';
  const scroller = letter.firstChild;
  const at = (el, top, height) => { el.getBoundingClientRect = () => ({ top: top - scroller.scrollTop, bottom: top - scroller.scrollTop + height, height }); };
  scroller.getBoundingClientRect = () => ({ top: 30, bottom: 260, height: 230 });
  Object.defineProperty(scroller.firstChild, 'offsetHeight', { value: 53 });
  at(page.field('body'), 300, 270);
  at(page.field('line'), 310, 24);
  page.field('body').focus();
  document.getSelection().collapse(page.field('line'), 0);
  // The caret of an empty line has no box of its own (jsdom has no ranges to measure at all).
  Range.prototype.getBoundingClientRect = () => ({ top: 0, bottom: 0, height: 0 });
  page.set({ height: 306 });
  const { top, bottom } = page.field('line').getBoundingClientRect();
  expect(top).toBeGreaterThanOrEqual(30 + 53);
  expect(bottom).toBeLessThanOrEqual(260);
  // Scrolled past, it comes back under the bar, not behind it.
  scroller.scrollTop = 290;
  page.field('body').dispatchEvent(new Event('input', { bubbles: true }));
  expect(page.field('line').getBoundingClientRect().top).toBe(30 + 53 + 10);
  delete Range.prototype.getBoundingClientRect;
  page.stop();
  vi.unstubAllGlobals();
});

it('sends the window its size when only the page itself says it changed', () => {
  // Unfolding with the keyboard up in the search field: no window or viewport event came at all.
  let changed;
  const win = Object.assign(new EventTarget(), {
    innerWidth: 678, visualViewport: new EventTarget(),
    ResizeObserver: class { constructor(fn) { changed = fn; } observe() {} disconnect() { changed = () => {}; } },
  });
  const root = { clientHeight: 466 };
  const seen = [];
  const stop = watchLateSize(win, root);
  win.addEventListener('resize', () => seen.push(win.innerWidth));
  changed();
  expect(seen).toEqual([]);
  win.innerWidth = 669;
  changed();
  expect(seen).toEqual([669]);
  stop();
  win.innerWidth = 951;
  changed();
  expect(seen).toEqual([669]);
});

it('ends typing in any field on a fold, a search too', () => {
  const page = typingPage();
  page.root.dataset.fold = 'closed';
  page.field('host').focus();
  window.dispatchEvent(new Event('resize'));
  expect(document.activeElement).toBe(page.field('host'));
  page.size.width = 669;
  window.dispatchEvent(new Event('resize'));
  expect(document.activeElement).not.toBe(page.field('host'));
  page.stop();
});

it('puts away the bar iOS strands when a turn ends the typing', () => {
  vi.useFakeTimers();
  const viewport = Object.assign(new EventTarget(), { height: 669, offsetTop: 0, scale: 1 });
  const root = document.createElement('div');
  let width = 951;
  Object.defineProperties(root, { clientHeight: { get: () => 669 }, clientWidth: { get: () => width } });
  root.dataset.fold = 'open';
  root.innerHTML = '<input id="to"><input id="other">';
  document.body.append(root);
  const stop = watchPhoneViewport(viewport, root, { keyBar: 62 });
  const [to, other] = root.children;
  const seen = [];
  root.addEventListener('focusin', (e) => seen.push(e.target.id));
  const turn = () => { width = width === 951 ? 669 : 951; window.dispatchEvent(new Event('resize')); };
  try {
    tap(to);
    vi.advanceTimersByTime(700);
    expect(root.hasAttribute('data-key-bar')).toBe(true);
    turn();
    expect(document.activeElement).toBe(document.body);
    // The blur in the middle of the turn left the bar: once more when it is over.
    vi.advanceTimersByTime(1500);
    expect(seen).toEqual(['to', 'to']);
    expect(document.activeElement).toBe(document.body);
    // Its letter closed before that: the bar goes all the same, and nothing is left behind.
    tap(to);
    vi.advanceTimersByTime(700);
    turn();
    to.remove();
    vi.advanceTimersByTime(705);
    expect(document.activeElement.tagName).toBe('INPUT');
    vi.advanceTimersByTime(100);
    expect(document.activeElement).toBe(document.body);
    expect(document.querySelectorAll('input')).toHaveLength(1);
    root.prepend(to);
    // Subject tapped in the moment the old field has it back: the letters are Subject's.
    tap(to);
    vi.advanceTimersByTime(700);
    turn();
    vi.advanceTimersByTime(701);
    expect(document.activeElement).toBe(to);
    tap(other);
    vi.advanceTimersByTime(1500);
    expect(document.activeElement).toBe(other);
    other.blur();
    vi.advanceTimersByTime(1500);
    // The old field itself tapped in that moment: it is typed in, and keeps the focus.
    tap(to);
    vi.advanceTimersByTime(700);
    turn();
    vi.advanceTimersByTime(701);
    tap(to);
    vi.advanceTimersByTime(1500);
    expect(document.activeElement).toBe(to);
    to.blur();
    vi.advanceTimersByTime(1500);
    // A field taken meanwhile keeps the focus.
    tap(to);
    vi.advanceTimersByTime(700);
    turn();
    other.focus();
    vi.advanceTimersByTime(1500);
    expect(document.activeElement).toBe(other);
  } finally {
    stop();
    root.remove();
    vi.useRealTimers();
  }
});

// Search open with the keyboard up: a swipe on the list's end, on the header or on a short result
// list dragged the whole app up and down, and it sprang back when the finger let go.
it('keeps the page still under a finger while the keyboard is up, and leaves what scrolls alone', () => {
  const page = typingPage();
  page.root.insertAdjacentHTML('beforeend', '<header id="bar"></header><div id="list" style="overflow-y:auto"><p id="row"></p></div>');
  const [bar, list, row] = ['bar', 'list', 'row'].map(page.field);
  const cancelled = vi.fn();
  page.root.addEventListener('pointercancel', cancelled);
  const swipe = (el, dx, dy, fingers = 1) => {
    const send = (type, x, y) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      event.touches = Array.from({ length: fingers }, () => ({ clientX: x, clientY: y }));
      el.dispatchEvent(event);
      return event.defaultPrevented;
    };
    send('touchstart', 100, 100);
    return send('touchmove', 100 + dx, 100 + dy);
  };
  expect(swipe(bar, 0, 40)).toBe(false); // no keyboard, nothing to pan
  page.field('to').focus();
  page.set({ height: 337 });
  expect([swipe(bar, 0, 40), swipe(bar, 0, -40), swipe(row, 0, 40)]).toEqual([true, true, true]);
  expect(cancelled).toHaveBeenCalledTimes(3); // no row opens where the finger lifts
  // A tap that slips, a sideways strip, a pinch, the caret in a field.
  expect([swipe(bar, 0, 2), swipe(bar, 40, 5), swipe(bar, 0, 40, 2), swipe(page.field('to'), 0, 40)]).toEqual([false, false, false, false]);
  Object.defineProperties(list, { scrollHeight: { value: 900 }, clientHeight: { value: 60 } });
  expect([swipe(row, 0, 40), swipe(list, 0, 40)]).toEqual([false, false]);
  // Panned for a field under the keyboard, or pinched in: the finger may move it.
  page.set({ offsetTop: 40 });
  expect(swipe(bar, 0, 40)).toBe(false);
  page.set({ offsetTop: 0, scale: 2 });
  expect(swipe(bar, 0, 40)).toBe(false);
  page.set({ scale: 1 });
  page.stop();
  expect(swipe(bar, 0, 40)).toBe(false);
});

// A finger on the text at the end of the letter makes WebKit pan the page, and the shell puts it back:
// each of the two is a viewport event, and the letter jumped back to the caret under the finger.
it('leaves a letter where a finger scrolled it, until the next key', () => {
  const page = typingPage();
  page.root.querySelector('.compose-window').innerHTML = '<div class="compose-scroll"><div contenteditable="true" tabindex="0">x</div></div>';
  const letter = page.root.querySelector('.compose-scroll');
  const text = letter.firstChild;
  letter.getBoundingClientRect = () => ({ top: 60, bottom: 280, height: 220 });
  text.getBoundingClientRect = () => ({ top: 300, bottom: 340, height: 40 });
  vi.stubGlobal('requestAnimationFrame', (fn) => { fn(); return 1; });
  const finger = (type, y, x = 100) => text.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches: [{ clientX: x, clientY: y }] }));
  const scrolled = (move) => { letter.scrollTop = 0; move(); return letter.scrollTop > 0; };
  try {
    text.focus();
    expect(scrolled(() => page.set({ height: 330 }))).toBe(true);
    // A tap puts the caret down; it scrolls nothing.
    finger('touchstart', 200);
    expect(scrolled(() => page.viewport.dispatchEvent(new Event('scroll')))).toBe(true);
    finger('touchmove', 240);
    expect(scrolled(() => page.viewport.dispatchEvent(new Event('scroll')))).toBe(false);
    // It goes on by itself after the finger left.
    expect(scrolled(() => page.viewport.dispatchEvent(new Event('scroll')))).toBe(false);
    expect(scrolled(() => text.dispatchEvent(new Event('input', { bubbles: true })))).toBe(true);
    // The next keyboard shows the caret again.
    finger('touchstart', 200);
    finger('touchmove', 240);
    page.set({ height: 669 });
    expect(scrolled(() => page.set({ height: 330 }))).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    page.stop();
  }
});

// 62pt of a hardware keyboard's bar and 34pt of the home indicator: too low for a keyboard, and with the
// focus left in a mail's frame it stayed off the page, an empty strip under the mail list.
it('fills the screen when only a bar\'s height is missing and no text field has the focus', () => {
  const page = typingPage(874);
  const mail = page.root.appendChild(document.createElement('iframe'));
  mail.focus();
  expect(document.activeElement).toBe(mail);
  page.set({ height: 778 });
  expect(page.frame()).toEqual(['874px', '0px']);
  // A screen keyboard in the mail's frame still counts, and so does the bar in a field.
  page.set({ height: 478 });
  expect(page.frame()).toEqual(['478px', '0px']);
  page.field('host').focus();
  page.set({ height: 778 });
  expect(page.frame()).toEqual(['778px', '0px']);
  page.stop();
});
