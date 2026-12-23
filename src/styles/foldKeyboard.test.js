// The foldable's status cluster reaches 227pt down the right edge. With the keyboard up there is no
// room for the action strip under it, so the strip stands beside it instead.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const fold = readFileSync('src/styles/fold.css', 'utf8');
const phone = readFileSync('src/preview/phone.css', 'utf8');

it('moves the action strip beside the status cluster while typing, the panes with it', () => {
  expect(fold).toMatch(/:root\[data-rail\]\[data-phone-keyboard\] \{\s*--strip-inset: var\(--fold-clear\);/);
  expect(fold).toMatch(/\[data-fold-slot=edge\] \{[^}]*right: var\(--strip-inset\);/);
  expect(fold).toMatch(/--strip-room: calc\(var\(--fold-edge\) \+ var\(--strip-inset\)\)/);
  expect(fold).toMatch(/\[data-fold-slot=pane\] \{\s*margin-right: var\(--strip-room\);/);
  expect(fold).toMatch(/\[data-fold-slot\^=toasts\] \{\s*right: var\(--strip-room\);/);
  expect(fold).toMatch(/\[data-fold-slot=bubbles\] \{\s*right: calc\(var\(--strip-room\) \+ 12px\);/);
});

it('keeps account setup and a preview clear of the camera as Settings does', () => {
  const setup = readFileSync('src/ui/workspace/mobile-settings.css', 'utf8');
  expect(setup).toMatch(/\.account-setup-window \{\s*padding:[^;]*var\(--form-right, 0px\) 0 var\(--form-left, 0px\);/);
  expect(setup).toMatch(/\.account-transfer-window \{\s*padding:[^;]*var\(--form-right, 0px\)[^;]*var\(--form-left, 0px\)/);
  expect(readFileSync('src/ui/mail/workspace.css', 'utf8')).toMatch(/\.attachment-preview-header \{[^}]*var\(--form-right, 0px\)[^}]*var\(--form-left, 0px\)/);
});

it('leaves no empty rail beside Settings when there is no status cluster', () => {
  // Folded on its side the clock is gone; --mv-rail is the device's, there in every posture.
  expect(phone).toMatch(/--form-right: max\(var\(--phone-right\), var\(--fold-clear, 0px\), var\(--camera-right, 0px\)\);/);
  expect(phone).toMatch(/\.settings-window \{\s*padding:[^;]*var\(--form-right\) 0 var\(--form-left\);/);
});
