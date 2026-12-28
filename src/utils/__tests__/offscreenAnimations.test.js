// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchOffscreenAnimations } from '../offscreenAnimations';

let stop;
let report; // the observer's callback
let observed;
const start = (el, type = 'animationstart') => el.dispatchEvent(new Event(type, { bubbles: true }));
const see = (target, isIntersecting) => report([{ target, isIntersecting }]);

beforeEach(() => {
  observed = new Set();
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { report = callback; }
    observe(el) { observed.add(el); }
    unobserve(el) { observed.delete(el); }
    disconnect() { observed.clear(); }
  });
  document.body.innerHTML = '<i id="loop" style="animation-iteration-count: infinite"></i><i id="once" style="animation-iteration-count: 1"></i>';
  stop = watchOffscreenAnimations();
});
afterEach(() => { stop(); vi.unstubAllGlobals(); });
const el = (id) => document.getElementById(id);

it('pauses an endless animation while its element is out of view, and runs it again in view', () => {
  start(el('loop'));
  see(el('loop'), false);
  expect(el('loop').hasAttribute('data-offview')).toBe(true);
  see(el('loop'), true);
  expect(el('loop').hasAttribute('data-offview')).toBe(false);
});

it('never holds an animation that ends: something may wait for its end', () => {
  start(el('once'));
  expect(observed.size).toBe(0);
});

it('lets go of an element whose animation was taken away', () => {
  start(el('loop'));
  see(el('loop'), false);
  start(el('loop'), 'animationcancel');
  expect(observed.size).toBe(0);
  expect(el('loop').hasAttribute('data-offview')).toBe(false);
});

it('runs on the computer and the phone, and the rule pauses the element and what it draws around itself', () => {
  expect(readFileSync(resolve('src/main.jsx'), 'utf8')).toMatch(/^watchOffscreenAnimations\(\);$/m);
  expect(readFileSync(resolve('src/preview/phone.js'), 'utf8')).toMatch(/^ {2}watchOffscreenAnimations\(\);$/m);
  expect(readFileSync(resolve('src/styles/controls.css'), 'utf8'))
    .toContain('[data-offview], [data-offview]::before, [data-offview]::after { animation-play-state: paused !important; }');
});

it('no endless animation is driven by script, where this rule cannot reach it', () => {
  expect(readFileSync(resolve('src/components/SearchBar.jsx'), 'utf8')).not.toMatch(/repeat: *Infinity/);
});
