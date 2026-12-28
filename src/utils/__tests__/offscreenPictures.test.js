// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { showPicturesDuring, watchOffscreenPictures } from '../offscreenPictures';

let stop;
let hidden;
const turn = (value) => { hidden = value; document.dispatchEvent(new Event('visibilitychange')); };
const frameRoot = (id) => document.getElementById(id).contentDocument.documentElement;
const shown = (el) => el.ownerDocument.defaultView.getComputedStyle(el).visibility;

beforeEach(() => {
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  const css = readFileSync(resolve('src/styles/controls.css'), 'utf8').match(/^html\[data-offscreen\][^}]*\}/m)?.[0] || '';
  document.head.innerHTML = `<style>${css}</style>`;
  document.body.innerHTML = '<img id="art"><p id="text">x</p><iframe id="mail"></iframe><iframe id="export" style="visibility:hidden"></iframe>';
  stop = watchOffscreenPictures();
});
afterEach(() => { stop(); delete document.hidden; document.head.innerHTML = ''; document.body.innerHTML = ''; });

it('runs in every desktop window', () => {
  expect(readFileSync(resolve('src/main.jsx'), 'utf8')).toMatch(/^watchOffscreenPictures\(\);$/m);
});

describe('pictures while nobody can see the window', () => {
  it('hides the app\'s pictures and the mail\'s, and shows them again', () => {
    turn(true);
    expect(shown(document.getElementById('art'))).toBe('hidden');
    expect(frameRoot('mail').style.visibility).toBe('hidden');
    turn(false);
    expect(shown(document.getElementById('art'))).toBe('visible');
    expect(frameRoot('mail').style.visibility).toBe('');
  });

  it('leaves everything but the pictures alone, so typing keeps its focus', () => {
    turn(true);
    expect(shown(document.getElementById('text'))).toBe('visible');
    expect(shown(document.getElementById('mail'))).toBe('visible');
  });

  it('hides a mail picture that has a visibility of its own, and gives it back', () => {
    const doc = document.getElementById('mail').contentDocument;
    doc.body.innerHTML = '<img id="own" style="visibility: visible">';
    turn(true);
    turn(true);
    expect(shown(doc.getElementById('own'))).toBe('hidden');
    turn(false);
    expect(doc.getElementById('own').style.visibility).toBe('visible');
    expect(doc.getElementById('own').style.getPropertyPriority('visibility')).toBe('');
  });

  it('hides a mail that loads while the window is hidden', () => {
    turn(true);
    document.body.insertAdjacentHTML('beforeend', '<iframe id="late"></iframe>');
    document.getElementById('late').dispatchEvent(new Event('load'));
    expect(frameRoot('late').style.visibility).toBe('hidden');
    turn(false);
    expect(frameRoot('late').style.visibility).toBe('');
  });

  it('hides a frame it cannot read, and shows it again', () => {
    const locked = document.getElementById('mail');
    Object.defineProperty(locked, 'contentDocument', { get: () => null });
    turn(true);
    expect(locked.style.visibility).toBe('hidden');
    turn(false);
    expect(locked.style.visibility).toBe('');
  });

  it('leaves an export frame alone: it is being drawn into a file', () => {
    turn(true);
    expect(frameRoot('export').style.visibility).toBe('');
  });

  it('shows the pictures for the length of a capture, also when the window is covered during it', async () => {
    turn(true);
    let during;
    await showPicturesDuring(async () => {
      during = [shown(document.getElementById('art')), frameRoot('mail').style.visibility];
      turn(true);
      during.push(frameRoot('mail').style.visibility);
    });
    expect(during).toEqual(['visible', '', '']);
    expect(frameRoot('mail').style.visibility).toBe('hidden');
    await expect(showPicturesDuring(async () => { throw new Error('no app root'); })).rejects.toThrow('no app root');
    expect(frameRoot('mail').style.visibility).toBe('hidden');
  });
});

describe('a mail left open on screen with nobody at the computer', () => {
  let doc;
  let pic;
  const canvases = () => doc.querySelectorAll('canvas').length;
  beforeEach(() => {
    stop();
    vi.useFakeTimers();
    doc = document.getElementById('mail').contentDocument;
    doc.defaultView.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {} });
    doc.body.innerHTML = '<img id="pic">';
    pic = doc.getElementById('pic');
    Object.defineProperties(pic, { complete: { value: true }, naturalWidth: { value: 20 } });
    pic.getBoundingClientRect = () => ({ left: 5, top: 6, width: 20, height: 10 });
    stop = watchOffscreenPictures();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('lays a still copy over its pictures after ten minutes, and takes it away at the first move', () => {
    vi.advanceTimersByTime(9 * 60_000);
    expect(canvases()).toBe(0);
    vi.advanceTimersByTime(2 * 60_000);
    expect(canvases()).toBe(1);
    expect(shown(pic)).toBe('hidden');
    vi.advanceTimersByTime(60 * 60_000);
    expect(canvases()).toBe(1);
    doc.dispatchEvent(new Event('pointermove'));
    expect(canvases()).toBe(0);
    expect(shown(pic)).toBe('visible');
  });

  it('copies only what is in view: a long mail must not cost memory', () => {
    pic.getBoundingClientRect = () => ({ left: 5, top: 5000, width: 20, height: 10 });
    vi.advanceTimersByTime(11 * 60_000);
    expect(canvases()).toBe(0);
    expect(shown(pic)).toBe('visible');
  });

  it('rests a mail drawn again while resting: the theme changes at sunset with nobody there', () => {
    vi.advanceTimersByTime(11 * 60_000);
    doc.querySelector('canvas').remove(); // the new document has the picture, running, and no copy
    pic.style.visibility = '';
    document.getElementById('mail').dispatchEvent(new Event('load'));
    expect(canvases()).toBe(1);
    expect(shown(pic)).toBe('hidden');
  });

  it('takes the copy away when the window changes size', () => {
    vi.advanceTimersByTime(11 * 60_000);
    expect(canvases()).toBe(1);
    window.dispatchEvent(new Event('resize'));
    expect(canvases()).toBe(0);
  });

  it('waits for ten quiet minutes', () => {
    for (let i = 0; i < 5; i += 1) { vi.advanceTimersByTime(6 * 60_000); document.dispatchEvent(new Event('keydown')); }
    expect(canvases()).toBe(0);
  });

  it('leaves no copy behind when the window is hidden and shown again', () => {
    vi.advanceTimersByTime(11 * 60_000);
    turn(true);
    turn(false);
    expect(canvases()).toBe(0);
    expect(shown(pic)).toBe('visible');
  });
});
