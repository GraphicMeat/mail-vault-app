// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// The phone's Settings (`.settings-phone`) at the phone sidebar's sizes (src/preview/phone.css
// `.compact-drawer`): every target at least 44pt, 18px row names, 30px tiles, iOS-sized switches.
const touch = readFileSync('src/styles/settings.css', 'utf8');
const css = readFileSync('src/ui/workspace/mobile-settings.css', 'utf8');
const phone = css.slice(css.indexOf('.settings-window.settings-phone {'));

it('gives the phone settings the phone touch targets', () => {
  const block = touch.slice(touch.indexOf('@media (pointer: coarse) {'));
  expect(block).toMatch(/:is\(\.mv-shared-ui, \.settings-phone\) :is\(\.settings-nav-item,/);
  expect(block).toMatch(/:is\(\.mv-shared-ui, \.settings-phone\) :is\(button, select,/);
});

it('sizes rows, tiles, copy and switches as the sidebar', () => {
  expect(phone).toMatch(/& \.settings-nav-item \{[^}]*min-height: 52px;[^}]*font-size: 1\.125rem/);
  expect(phone).toMatch(/& \.settings-nav-tile \{[^}]*width: 30px; height: 30px/);
  expect(phone).toMatch(/:is\(\.setting-row-copy, \.settings-editor-field-copy\) > :first-child \{ font-size: 17px/);
  expect(phone).toMatch(/:is\(\.setting-row-copy p, \.settings-editor-field-copy small\) \{ font-size: 15px/);
  expect(phone).toMatch(/& \.toggle-switch \{[^}]*width: 51px; height: 31px/);
});
