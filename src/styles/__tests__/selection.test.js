import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// WebKit paints a selected frame or picture as one solid block: a selection that ran past the
// message head covered the whole body, padding and all. Only text shows a selection.
it('a selection never paints a mail body as one block', () => {
  const css = readFileSync('src/styles/app-main.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = css.match(/([^{}]*)\{\s*-webkit-user-select: none;\s*user-select: none;\s*\}/);
  expect(rule?.[1].split(',').map((s) => s.trim())).toEqual(['iframe', '[data-blitz-tiles] > img']);
});
