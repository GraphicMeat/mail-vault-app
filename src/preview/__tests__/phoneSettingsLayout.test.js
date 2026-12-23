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
  expect(rule).toMatch(/var\(--phone-right\)/);
  expect(rule).toMatch(/border:\s*0/);
});

// The account windows fill the phone's screen: their title, Close and Back sat under the clock.
it.each(['account-setup-window', 'account-transfer-window'])('keeps .%s clear of the status bar and the rail', (name) => {
  const css = read('src/ui/workspace/mobile-settings.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const padding = [...css.matchAll(new RegExp(`& \\.${name}\\s*\\{([^{}]*)`, 'g'))]
    .map(([, body]) => body.match(/padding:[^;]*/)?.[0]).find(Boolean) || '';
  expect(padding).toMatch(/^padding:\s*\S*var\(--safe-top|^padding:\s*calc\(var\(--safe-top/);
  expect(padding).toMatch(/var\(--mv-rail/);
});

// Outside Settings a `.setting-row` gives its control 46% of the row: a lone switch sat mid-row.
it('puts the lessons sheet switch at the end of its row', () => {
  const rule = read('src/ui/mail/mobileLearning.css').match(/\.mobile-lessons \.setting-row\s*\{([^}]*)\}/)?.[1] || '';
  expect(rule).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\) auto/);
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
  expect(phone.match(/& \.settings-editor-section > \.settings-editor-actions:last-child\s*\{([^}]*)\}/)?.[1]).toMatch(/padding-bottom/);
  const selector = read('src/styles/settings-editors.css').match(/(\.settings-editor-field-control input[^,]*(?:\([^)]*\))*),/)?.[1];
  document.body.innerHTML = '<div class="settings-editor-field-control"><input><div class="review-combo"><input></div></div>';
  expect([...document.querySelectorAll('input')].map((el) => el.matches(selector))).toEqual([true, false]);
});
