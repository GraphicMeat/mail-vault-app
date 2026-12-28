// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
