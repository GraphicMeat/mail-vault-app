// @vitest-environment jsdom
// A pinch zooms the page (WKWebView zooms the whole web view, the mail frame with it). Every
// element that keeps the page to vertical pans (the edge swipe needs that) still lets a pinch
// through, so a zoom out works wherever the fingers land, not only on the mail. Closing the
// message puts the page back to its own scale.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resetPageZoom } from '../pageZoom.js';

const css = readFileSync(resolve(process.cwd(), 'src/mobile/mobile.css'), 'utf8');

describe('touch-action', () => {
  it('every vertical-pan rule also allows a pinch', () => {
    const values = [...css.matchAll(/touch-action:\s*([^;}]+)/g)].map((m) => m[1].trim());
    const pans = values.filter((v) => /\bpan-[xy]\b/.test(v));
    expect(pans.length).toBeGreaterThan(0);
    for (const v of pans) expect(v).toMatch(/\bpinch-zoom\b/);
  });
});

describe('resetPageZoom', () => {
  afterEach(() => { document.head.innerHTML = ''; });
  const meta = () => document.querySelector('meta[name="viewport"]');

  it('caps the scale at 1 for a moment, then puts the page\'s own viewport back', async () => {
    document.head.innerHTML = '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">';
    const original = meta().getAttribute('content');
    const done = resetPageZoom({ scale: 2 });
    expect(meta().getAttribute('content')).toMatch(/maximum-scale=1/);
    await done;
    expect(meta().getAttribute('content')).toBe(original);
  });

  it('a second reset while one runs never keeps the cap', async () => {
    document.head.innerHTML = '<meta name="viewport" content="width=device-width, initial-scale=1.0">';
    const first = resetPageZoom({ scale: 2 });
    const second = resetPageZoom({ scale: 1.5 });
    await Promise.all([first, second]);
    expect(meta().getAttribute('content')).toBe('width=device-width, initial-scale=1.0');
  });

  it('leaves an unzoomed page alone', async () => {
    document.head.innerHTML = '<meta name="viewport" content="width=device-width">';
    await resetPageZoom({ scale: 1 });
    expect(meta().getAttribute('content')).toBe('width=device-width');
  });
});
