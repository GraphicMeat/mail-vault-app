import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// The Custom palette's email and chat colours are read by palette name (mailChrome.js), so a body
// memoized on `palette` alone keeps the old colours after an edit while the palette stays `custom`.
// Every hook dependency list that names the palette must also name the custom colours
// (`customKey`: the store's `customPalette` while the palette is `custom`).
const SRC = resolve(process.cwd(), 'src');
const sources = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
  return /\.jsx?$/.test(entry.name) ? [path] : [];
});

describe('hooks that rebuild on a palette change', () => {
  it('rebuild on a Custom colour change too', () => {
    const missing = [];
    for (const file of sources(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const [deps] of text.matchAll(/\[[^\][]*\bpalette\b[^\][]*\]\s*,?\s*\)/g)) {
        if (!/\bcustomKey\b/.test(deps)) missing.push(`${file.slice(SRC.length + 1)}: ${deps.replace(/\s+/g, ' ').slice(0, 90)}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('theme handed to another window', () => {
  it('carries the custom colours with the palette', () => {
    const missing = [];
    for (const file of sources(SRC)) {
      const text = readFileSync(file, 'utf8');
      for (const [literal] of text.matchAll(/theme: \{ theme: [^{}]*\bpalette\b[^{}]*\}/g)) {
        if (!/customPalette/.test(literal)) missing.push(`${file.slice(SRC.length + 1)}: ${literal}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
