// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachEmailIframeAutoSize } from '../emailIframeAutoSize.js';

// A 400px pane over a 5000px mail. jsdom has no layout: rects are stated here, text at 20px a letter.
const PANE = { top: 100, bottom: 500 };
let pane, frame, doc, text, frames, now, nativeScroll, detach;

const rect = (top, bottom) => ({ top, bottom, left: 0, right: 600, width: 600, height: bottom - top });
const run = (ms) => {
  for (const end = now + ms; now < end;) {
    now += 16;
    nativeScroll();
    const due = frames;
    frames = [];
    due.forEach((fn) => fn(now));
  }
};
const fire = (type, props) => doc.dispatchEvent(Object.assign(new (doc.defaultView.Event)(type, { bubbles: true }), props));
// Page y to the frame's own y, as its events carry it.
const inFrame = (y) => y - frame.getBoundingClientRect().top;
const select = (a, b) => { doc.getSelection().setBaseAndExtent(text, a, text, b); };
const press = (pointerType) => fire('pointerdown', { pointerType, button: 0 });
const drag = (y, buttons = 1) => fire('mousemove', { buttons, clientX: 50, clientY: inFrame(y) });
/** A handle moved to letters a..b, as the phone reports it. */
const handle = (a, b) => { select(a, b); fire('selectionchange'); };
const letterAt = (y) => Math.round(inFrame(y) / 20);

beforeEach(() => {
  now = 0; frames = []; nativeScroll = () => {};
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (fn) => frames.push(fn));
  document.body.innerHTML = '<div style="overflow-y:auto"><iframe></iframe></div>';
  pane = document.body.firstChild;
  frame = pane.firstChild;
  Object.defineProperties(pane, { scrollHeight: { value: 5000 }, clientHeight: { value: 400 } });
  let top = 1000;
  Object.defineProperty(pane, 'scrollTop', { get: () => top, set: (v) => { top = Math.max(0, Math.min(4600, Math.trunc(v))); } });
  pane.getBoundingClientRect = () => rect(PANE.top, PANE.bottom);
  frame.getBoundingClientRect = () => rect(PANE.top - top, PANE.top - top + 5000);
  doc = frame.contentDocument;
  text = doc.createTextNode('x'.repeat(250));
  doc.body.append(text);
  doc.defaultView.Range.prototype.getClientRects = function caret() { return [rect(this.startOffset * 20, this.startOffset * 20 + 20)]; };
  doc.caretRangeFromPoint = (x, y) => { const r = doc.createRange(); r.setStart(text, Math.floor(y / 20)); return r; };
  detach = attachEmailIframeAutoSize(frame);
});
afterEach(() => { detach(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('mouse', () => {
  it('scrolls the pane while the drag is held past its end, and the selection follows', () => {
    press('mouse'); select(60, 65); drag(530);
    run(500);
    expect(pane.scrollTop).toBeGreaterThan(1050);
    expect(doc.getSelection().anchorOffset).toBe(60);
    expect(inFrame(PANE.bottom) - doc.getSelection().focusOffset * 20).toBeLessThan(30);
  });
  it('scrolls up past the top', () => {
    press('mouse'); select(60, 55); drag(80);
    run(300);
    expect(pane.scrollTop).toBeLessThan(1000);
  });
  it('stands still in the middle, after the button is up, and with nothing selected', () => {
    press('mouse'); select(60, 65); drag(300); run(200);
    expect(pane.scrollTop).toBe(1000);
    drag(530); fire('mouseup'); run(200);
    expect(pane.scrollTop).toBe(1000);
    press('mouse'); doc.getSelection().collapse(text, 60); drag(530); run(200);
    expect(pane.scrollTop).toBe(1000);
  });
  it('leaves a link or picture being dragged alone', () => {
    press('mouse'); select(60, 65); fire('dragstart'); drag(530); run(200);
    expect(pane.scrollTop).toBe(1000);
  });
  it('adds nothing where the webview scrolls by itself', () => {
    press('mouse'); select(60, 65); drag(530);
    let ticks = 0;
    nativeScroll = () => { pane.scrollTop += 5; ticks += 1; };
    run(320);
    expect(pane.scrollTop).toBe(1000 + ticks * 5);
  });
});

describe('touch', () => {
  beforeEach(() => { press('touch'); });

  it('scrolls on while the end handle stays by the bottom edge', () => {
    handle(60, 62);
    for (let i = 0; i < 10; i++) { handle(60, letterAt(475)); run(100); }
    expect(pane.scrollTop).toBeGreaterThan(1100);
  });
  it('scrolls up for the start handle', () => {
    handle(60, 65);
    handle(letterAt(105), 65); run(100);
    expect(pane.scrollTop).toBeLessThan(1000);
  });
  it('stops soon after the last move: nothing says the finger has lifted', () => {
    handle(60, 62); handle(60, letterAt(475)); run(1000);
    const at = pane.scrollTop;
    expect(at).toBeGreaterThan(1000);
    run(1000);
    expect(pane.scrollTop).toBe(at);
  });
  it('stops at once when the handle leaves the edge', () => {
    handle(60, 62); handle(60, letterAt(475)); run(50);
    handle(60, letterAt(300));
    const at = pane.scrollTop;
    run(500);
    expect(pane.scrollTop).toBe(at);
  });
  it('does not scroll for a word just selected, for Select All, or for the keyboard', () => {
    handle(letterAt(460), letterAt(475)); run(300);
    handle(0, 250); run(300);
    press('mouse'); fire('mouseup');
    handle(60, 62); handle(60, letterAt(475)); run(300);
    expect(pane.scrollTop).toBe(1000);
  });
});

// The iPhone app says where the finger is (FingerWatch.swift).
describe('touch, with the finger told', () => {
  const finger = (y) => window.dispatchEvent(new CustomEvent('mv-finger', { cancelable: true, detail: y == null ? null : { x: 50, y } }));
  beforeEach(() => { press('touch'); finger(300); handle(60, 62); });
  afterEach(() => { finger(null); });

  it('scrolls on under a finger that rests at the edge, taking the text with it, until it lifts', () => {
    // The end lies a paragraph gap above the finger, out of the edge zone itself.
    finger(490); handle(60, letterAt(430));
    for (let i = 0; i < 20; i++) {
      run(100); fire('selectionchange');
      if (i === 5) handle(60, letterAt(430)); // the system sets its own again
    }
    expect(pane.scrollTop).toBeGreaterThan(1500);
    const range = doc.getSelection().getRangeAt(0);
    expect(range.startOffset).toBe(60);
    // The line and its handle end in sight.
    expect(range.endOffset * 20 + 20).toBeLessThanOrEqual(inFrame(PANE.bottom));
    expect(letterAt(490) - range.endOffset).toBeLessThan(4);
    finger(null);
    const at = pane.scrollTop;
    run(500); handle(60, letterAt(480)); run(500);
    expect(pane.scrollTop).toBe(at);
  });
  it('moves the start and keeps the end when the start handle rests at the top', () => {
    finger(105); handle(letterAt(140), 62); run(500);
    expect(pane.scrollTop).toBeLessThan(900);
    expect(doc.getSelection().getRangeAt(0).endOffset).toBe(62);
    expect(doc.getSelection().getRangeAt(0).startOffset).toBeLessThan(52);
  });
  it('stops when the finger moves off the edge, and goes on when it is back', () => {
    finger(490); handle(60, letterAt(430)); run(100);
    finger(300); run(20);
    const at = pane.scrollTop;
    run(300);
    expect(pane.scrollTop).toBe(at);
    finger(490); run(300);
    expect(pane.scrollTop).toBeGreaterThan(at);
  });
  it('leaves a finger alone that moves no handle', () => {
    finger(null); finger(490); run(500);
    expect(pane.scrollTop).toBe(1000);
  });
  it('asks for the moves only while text is selected', () => {
    expect(finger(300)).toBe(false);
    doc.getSelection().removeAllRanges(); finger(null);
    expect(finger(300)).toBe(true);
  });
});
