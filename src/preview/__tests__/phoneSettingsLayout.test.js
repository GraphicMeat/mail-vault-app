import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const read = (file) => readFileSync(resolve(file), 'utf8');

// The open iPhone Duo is 867pt wide: past every width media query, yet Settings
// is the phone's (`.settings-phone`). Its header must not wait for a narrow viewport.
it('lays out the phone Settings header by the phone class, not by the viewport width', () => {
  const css = read('src/ui/workspace/mobile-settings.css');
  const block = css.slice(css.indexOf('.settings-window.settings-phone {'));
  expect(block).toMatch(/\.settings-header-context\s*\{[^}]*display:\s*contents/);
  expect(block).toMatch(/\.settings-header-title\s*\{[^}]*grid-column:\s*2/);
});

it('keeps phone Settings clear of the Duo status rail, with no window border', () => {
  const css = read('src/preview/phone.css');
  const rule = css.match(/html\[data-shell=mobile\] \.settings-window\s*\{([^}]*)\}/)?.[1] || '';
  expect(rule).toMatch(/var\(--phone-right\)/);
  expect(rule).toMatch(/border:\s*0/);
});
