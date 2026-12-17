import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { it, expect } from 'vitest';

const script = readFileSync('public/launch-theme.js', 'utf8');
it.each([
  [true, null, null, 'dark'],
  [false, null, null, 'light'],
  [true, 'light', null, 'light'],
  [false, 'dark', null, 'dark'],
  [false, 'light', 'dark', 'dark'],
  [true, 'invalid', null, 'dark'],
])('resolves first paint with dark OS %s, cache %s, native %s', (dark, cache, native, expected) => {
  const dataset = { shell: 'desktop' };
  runInNewContext(script, {
    document: { documentElement: { dataset } },
    localStorage: { getItem: () => cache },
    window: { matchMedia: () => ({ matches: dark }), __MAILVAULT_LAUNCH_THEME__: native },
  });
  expect(dataset.theme).toBe(expected);
});
it('starts in device mode if browser storage is blocked', () => {
  const dataset = { shell: 'mobile' };
  runInNewContext(script, {
    document: { documentElement: { dataset } },
    window: { matchMedia: () => ({ matches: true }) },
  });
  expect(dataset.theme).toBe('dark');
});
