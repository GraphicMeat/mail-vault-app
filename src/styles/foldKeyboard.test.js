// The foldable's status cluster reaches 227pt down the right edge. With the keyboard up there is no
// room for the action strip under it, so the strip stands beside it instead.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const fold = readFileSync('src/styles/fold.css', 'utf8');
const phone = readFileSync('src/preview/phone.css', 'utf8');

it('moves the action strip beside the status cluster while typing on the open screen, the panes with it', () => {
  expect(fold).toMatch(/:root\[data-fold='open'\]\[data-rail\]\[data-phone-keyboard\]:not\(\[data-key-bar\]\) \{\s*--strip-inset: var\(--fold-clear\);/);
  expect(fold).toMatch(/\[data-fold-slot=edge\] \{[^}]*right: var\(--strip-inset\);/);
  expect(fold).toMatch(/--strip-room: calc\(var\(--fold-edge\) \+ var\(--strip-inset\)\)/);
  expect(fold).toMatch(/\[data-fold-slot=pane\] \{\s*margin-right: var\(--strip-room\);/);
  expect(fold).toMatch(/\[data-fold-slot\^=toasts\] \{\s*right: var\(--strip-room\);/);
  expect(fold).toMatch(/\[data-fold-slot=bubbles\] \{\s*right: calc\(var\(--strip-room\) \+ 12px\);/);
});

it('leaves the action strip in its place over the bar of a keyboard that is not on the screen', () => {
  // The bar is 62pt high: there is room under the cluster, and the list lost a fourth of its width.
  expect(fold).toMatch(/:root\[data-rail\]:is\(\[data-key-bar\], \[data-fold='closed'\]\[data-phone-keyboard\]\) \[data-fold-slot=edge\] \{\s*top: calc\(var\(--mv-edge-top\) \+ var\(--phone-top, 0px\)\);/);
});

it('keeps the folded strip in the rail while typing, with only what fits under the cluster', () => {
  // Beside the cluster it took a fourth of the narrow list. 114pt are left there: Back and Compose.
  expect(fold).toMatch(/:root\[data-fold='closed'\]\[data-rail\]\[data-phone-keyboard\]:not\(\[data-key-bar\]\) \[data-fold-slot=edge-more\] \{\s*display: none;/);
  expect(readFileSync('src/ui/mail/DuoBar.jsx', 'utf8')).toMatch(/className="duo-group" data-fold-slot="edge-more"/);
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

it('moves what stands in the rail with the visible page while typing', () => {
  // WebKit pans the visual viewport over a fixed page: Close and Minimize were above the screen,
  // under the camera or the clock.
  expect(fold).toMatch(/\[data-fold-slot\^=rail-top\] \{[^}]*top: calc\([^;]*var\(--mv-rail-top\) \+ var\(--phone-top, 0px\)\);/);
  expect(fold).toMatch(/\[data-fold-slot=rail-top-2\] \{ top: calc\([^;]*var\(--mv-rail-top\) \+ var\(--phone-top, 0px\)/);
  expect(fold).toMatch(/\[data-phone-keyboard\] \[data-fold-slot=edge\] \{\s*bottom: calc\(100dvh - var\(--phone-top, 0px\) - var\(--phone-height\) \+ 10px\);\s*top: calc\(max\(72px, var\(--safe-top, env\(safe-area-inset-top, 0px\)\)\) \+ var\(--phone-top, 0px\)\);/);
});

it('keeps the bookmark dock left of the action strip, as the minimized windows are', () => {
  expect(fold).toMatch(/:root\[data-fold\] \.keep-dock\[data-side=right\]:not\(\[data-contained\]\) \{\s*right: calc\(var\(--strip-room\) \+ 12px\);/);
});

it('never squeezes a panel over a long mail', () => {
  // The reader is a scrolling column: sender insights and the view builder shrank to nothing in it.
  expect(phone).toMatch(/:is\(\.email-reader, \.thread-reader\) \{\s*overflow-y: auto;\s*& > \* \{ flex-shrink: 0; \}/);
});

it('stands every sheet at the side of the open screen, not only the drawer-like ones', () => {
  expect(fold).toMatch(/:root\[data-fold='open'\] \.filter-scrim \{[^}]*align-items: stretch;[^}]*justify-content: flex-end;/);
  expect(fold).toMatch(/:root\[data-fold='open'\] \[data-fold-slot=sheet\]:is\(\.filter-sheet, \.review-sheet\) \{[^}]*inset: 0 0 0 auto;[^}]*width: min\(100%, 408px \+ var\(--fold-clear, 0px\)\);/);
});

it('keeps the selection bar over the list, and the list above the bar', () => {
  expect(fold).toMatch(/:root\[data-fold='open'\]:has\(\[data-fold-slot=strip\]:not\(\[data-wide\]\)\) \[data-fold-slot=select-bar\] \{[^}]*width: calc\(var\(--list\) - 20px\);/);
  expect(phone).toMatch(/html\[data-shell=mobile\]:has\(\[data-fold-slot=select-bar\]\) \[data-mail-list\] \.mail-list \{\s*padding-bottom: calc\(var\(--phone-bottom\) \+ 12px \+ var\(--toast-dock-height, 0px\)\);/);
  expect(readFileSync('src/components/SelectionActionBar.jsx', 'utf8')).toMatch(/<DockSlot [^>]*foldSlot="select-bar"/);
});

it('continues the top bar under the clock at the bar\'s own height', () => {
  // The bar: the corner slot's top padding (corner - 2px), a 44pt button, 4px below it.
  expect(phone.match(/calc\(var\(--mv-corner\) \+ \d+px\)/g)).toEqual(Array(2).fill('calc(var(--mv-corner) + 46px)'));
});

it('keeps the search clear of the camera and leaves room for its results', () => {
  const search = readFileSync('src/ui/mail/search.css', 'utf8');
  // Typing on a phone on its side hides the list's header: the folder tabs came up under the camera.
  expect(search).toMatch(/\[data-phone-keyboard\] \.mail-list:has\(#mail-search-panel\) :is\(\.mail-list-header, \.folder-strip\) \{\s*display: none;/);
  expect(readFileSync('src/components/EmailList.jsx', 'utf8')).toMatch(/id="mail-search-panel" data-fold-slot="search"/);
  expect(fold).toMatch(/\[data-phone-keyboard\] \[data-fold-slot=search\] \{\s*padding-left: var\(--hole-start\);/);
  // The counts beside the summary; the phrases on one line under the field, as on desktop.
  expect(search).toMatch(/\.desk-search-found \{\s*display: flex;/);
  expect(search).toMatch(/\.desk-selected-terms \{\s*grid-column: 1 \/ -1;\s*grid-row: 2;/);
  expect(search).not.toMatch(/form:has\(> \.desk-selected-terms\)/);
  expect(search).toMatch(/\.chip-line-fit \{[^}]*max-height: 34px;[^}]*overflow: hidden;/);
  expect(readFileSync('src/components/SearchBar.jsx', 'utf8')).toMatch(/className="desk-search-found"/);
});

it('leaves no blank band under a list without its vault line', () => {
  const search = readFileSync('src/ui/mail/search.css', 'utf8');
  expect(search).toMatch(/:not\(:has\(\[data-fold-slot=select-bar\]\)\) \.mail-list:has\(#mail-search-panel\) \{\s*padding-bottom: 0;/);
});

it('keeps the search suggestions as wide as their field', () => {
  expect(readFileSync('src/ui/workspace/lists.css', 'utf8')).toMatch(/\.review-suggestions\.review-popover \{[^}]*width: min\(380px, max\(240px, var\(--trigger-width, 380px\)\)\);/);
});

it('keeps the width of the list when the keyboard comes, so opening search rewraps no row', () => {
  const width = fold.match(/--list: ([^;]+);/)[1];
  expect(width).toContain('var(--fold-edge)');
  expect(width).not.toMatch(/--strip-(room|inset)/);
  expect(fold).toMatch(/\[data-split-mail\] > \[data-mail-list\] \{\s*flex-basis: var\(--list\);/);
});

it('draws a sheet\'s round buttons as circles, on a foldable in the look of the strip\'s', () => {
  const sheets = readFileSync('src/ui/mail/workspace.css', 'utf8');
  // touch.css widens an icon button to 44px: a fixed height left an oval.
  expect(sheets).toMatch(/\n\.desk-sheet-page > header > button \{[^}]*height: auto;[^}]*aspect-ratio: 1;/);
  expect(sheets).not.toMatch(/\.desk-sheet-page > header button \{[^}]*height: \d/);
  expect(fold).toMatch(/:root\[data-fold\]\[data-shell=mobile\] :is\([^{]*\.desk-sheet-page > header > button\) \{[^}]*background: var\(--fold-glass\);[^}]*box-shadow: var\(--fold-glass-edge\);/);
  expect(fold).toMatch(/:root\[data-fold\]\[data-shell=mobile\] \.desk-sheet-page > header > button \{ width: 48px; \}/);
});

it('keeps the letter\'s title out of the rounded corner while typing', () => {
  // The tighter header of a letter over the keyboard put "Reply" 10pt from the edge, under the corner.
  expect(phone).toMatch(/&:is\(\[data-fold\], \[data-camera\]\) \[data-testid='compose-main'\] > div:first-child \{ padding-inline-start: 24px; \}/);
});

// Close and Back of Settings and of account setup stand low in the rail: the keyboard lay over both.
it('lifts the rail\'s low buttons over the keyboard, smaller, clear of the status cluster', () => {
  expect(fold).toMatch(/:root\[data-rail\]\[data-phone-keyboard\] \[data-fold-slot\^=rail-bottom\] \{\s*--fold-size: 48px;\s*--rail-foot: calc\(100dvh - var\(--phone-top, 0px\) - var\(--phone-height\) \+ 8px\);/);
  expect(fold).toMatch(/\[data-fold-slot\^=rail-bottom\] \{[^}]*bottom: var\(--rail-foot\);/);
});

it('gives the height over the keyboard to contacts and notes on a phone on its side', () => {
  const side = phone.split('@media (orientation: landscape) {')[1];
  expect(side).toMatch(/^\s*html\[data-shell=mobile\]\[data-compact-workspace\]\[data-phone-keyboard\]:not\(\[data-key-bar\]\) \{/);
  expect(side).toMatch(/:is\(\.compact-actions, \[data-testid=contacts-view\] > :is\(header, \.tab-bar-row\), \[data-testid=notes-accounts\]\) \{ display: none; \}/);
});

it('gives a narrow contacts page to the half that is typed in', () => {
  const page = readFileSync('src/ui/workspace/responsive.css', 'utf8');
  expect(page).toMatch(/section\.w-80:focus-within \+ section, section\.w-80:has\(\+ section:focus-within\)\) \{ display: none; \}/);
  expect(page).toMatch(/section\.w-80 \+ section > \.overflow-y-auto \{ flex: none; overflow: visible; \}/);
});

// Full screen on a phone, these drew their X on the clock of the folded and the open screen.
it.each(['ExportModal', 'ImportModal', 'PhoneQrModal'])('keeps the X of %s off the clock', (name) => {
  expect(readFileSync(`src/components/transfer/${name}.jsx`, 'utf8')).toMatch(/panelClassName="account-transfer-window" closeSlot="rail-bottom"/);
  expect(fold).toMatch(/:is\(\.settings-phone, \.account-setup-window, \.account-transfer-window\) \[data-fold-slot\^=rail\]/);
  expect(fold).toMatch(/\[data-fold-slot\^=rail-bottom\] \{[^}]*top: auto;/);
});

// The line lay under the home indicator of an iPhone: nothing kept the foot of the list clear of it.
it('keeps the vault line under the mail list clear of the home indicator', () => {
  expect(phone).toMatch(/html\[data-shell=mobile\] \[data-mail-list\] \.mail-list \{\s*padding-bottom: var\(--phone-bottom\);/);
});
