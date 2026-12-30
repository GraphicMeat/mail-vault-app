// @vitest-environment jsdom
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
  expect(rule).toMatch(/var\(--form-right\)/);
  expect(rule).toMatch(/border:\s*0/);
});

// The account windows fill the phone's screen: their title, Close and Back sat under the clock.
it.each(['account-setup-window', 'account-transfer-window'])('keeps .%s clear of the status bar and the rail', (name) => {
  const css = read('src/ui/workspace/mobile-settings.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const padding = [...css.matchAll(new RegExp(`& \\.${name}\\s*\\{([^{}]*)`, 'g'))]
    .map(([, body]) => body.match(/padding:[^;]*/)?.[0]).find(Boolean) || '';
  expect(padding).toMatch(/^padding:\s*\S*var\(--safe-top|^padding:\s*calc\(var\(--safe-top/);
  expect(padding).toMatch(/var\(--form-right, 0px\)/);
});

// They clear the clock themselves: the inset every other dialog gets came on top of theirs.
it('gives the full-screen account windows no second inset', () => {
  const selector = read('src/preview/phone.css').match(/([^\n]*\.fixed\.p-4:has\([^\n]*)\{\s*padding-top: max\(1rem/)?.[1] || '';
  document.body.innerHTML = ['', 'account-setup-window', 'account-transfer-window']
    .map((name) => `<div class="fixed p-4"><div class="mail-dialog ${name}"></div></div>`).join('');
  document.documentElement.dataset.shell = 'mobile';
  expect([...document.querySelectorAll('.fixed')].map((el) => el.matches(selector))).toEqual([true, false, false]);
});

// Auto Tags: the account picker drew a box in its box, Save sat on the card's edge, and the
// labels started at the screen's.
it('lays out the Auto Tags editor and its labels', () => {
  const phone = read('src/ui/workspace/mobile-settings.css');
  expect(phone.match(/& \.settings-content \.quick-actions-label-list\s*\{([^}]*)\}/)?.[1]).toMatch(/margin:[^;]*var\(--group-inset\)/);
  const selector = read('src/styles/settings-editors.css').match(/(\.settings-editor-field-control input[^,]*(?:\([^)]*\))*),/)?.[1];
  document.body.innerHTML = '<div class="settings-editor-field-control"><input><div class="review-combo"><input></div></div>';
  expect([...document.querySelectorAll('input')].map((el) => el.matches(selector))).toEqual([true, false]);
});

// A card of rows has no padding of its own (its rows do): buttons or a note under them sat on its edge.
it('keeps what follows the rows of a card off its bottom edge', () => {
  const phone = read('src/ui/workspace/mobile-settings.css');
  const row = ':is(.setting-row, .settings-editor-field)';
  const rule = phone.slice(phone.indexOf(`:has(> ${row})`)).match(/&:not\((:has\(> :is\([^)]*\):last-child\))\)\s*\{([^}]*)\}/);
  expect(rule?.[2]).toMatch(/padding-bottom:\s*14px/);
  document.body.innerHTML = '<section><div class="setting-row"></div></section><section><div class="setting-row"></div><button></button></section>';
  expect([...document.querySelectorAll('section')].map((el) => el.matches(rule[1]))).toEqual([true, false]);
});

// A notice that stays (a finished restore) lay over the last button of a page, out of reach at the end of the scroll.
it('lets the last row of a page scroll clear of a notice', () => {
  const room = 'calc(var(--phone-bottom) + var(--toast-dock-height, 0px))';
  const page = read('src/preview/phone.css').match(/& \.settings-content\.overflow-y-auto \{([^}]*)\}/)?.[1];
  expect(page).toContain(`padding-bottom: ${room}`);
  expect(page).toContain(`scroll-padding-bottom: ${room}`);
  expect(read('src/ui/workspace/mobile-settings.css')).toContain('.settings-section-body { padding-bottom: calc(24px + var(--phone-bottom, 0px) + var(--toast-dock-height, 0px)); }');
});
