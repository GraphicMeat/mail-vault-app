// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// The phone's settings window (`.settings-phone`) is a drill-down at any width, the open Duo too
// (951pt, past review.css's narrow-viewport rules). An account's pages scroll inside it there.
const css = readFileSync('src/ui/workspace/mobile-settings.css', 'utf8');
const phone = css.slice(css.indexOf('.settings-window.settings-phone {'));

it('scrolls an account page in the phone settings window at any width', () => {
  expect(phone).toMatch(/\.account-settings-page > \.settings-tabbed-page > \.settings-section-body \{[^}]*overflow-y: auto/);
  expect(phone).toMatch(/\.account-settings-page\[data-view='accounts'\] \.account-settings-layout \{[^}]*overflow-y: auto/);
});
