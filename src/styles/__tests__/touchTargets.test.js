// One rule gives every button a 44pt target under a finger. Sizes themselves are checked in the
// browser; this pins the rule, its reach, and the places that used to pin a smaller size.
import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const touch = read('src/styles/touch.css');

it('reaches 44pt around every button on a coarse pointer, without moving anything', () => {
  expect(touch).toMatch(/^[^{]*@media \(pointer: coarse\) \{/);
  expect(touch).toMatch(/:where\(button, \[role='button'\], summary\)[^{]*::before \{[^}]*content: '';[^}]*inset: min\(0px, calc\(\(100% - 44px\) \/ 2\)\);/);
  expect(read('src/styles/index.css')).toContain("@import './touch.css';");
});

it('spaces icon buttons 44pt apart outside a list row, and fills a scrolling strip', () => {
  expect(touch).toMatch(/button:has\(> svg:only-child\):not\(\.mail-list button[^{]*\{\s*min-width: 44px;/);
  expect(touch).toMatch(/\[data-testid='editor-toolbar'\]\) button \{ min-height: 44px; \}/);
  expect(touch).toMatch(/--segment-height: 44px;/);
  expect(read('src/ui/aria/sharedControls.css')).toMatch(/min-height: var\(--segment-height, 28px\)/);
});

// Wider than its icon, a button left it at the left edge: Bold, Italic and the rest of the format bar.
it('keeps the icon in the middle of a button made 44pt wide', () => {
  expect(touch).toMatch(/ {2}:where\(button:has\(> svg:only-child:not\(\.inline\)\):not\(\.mail-list button\)\) \{ display: inline-grid; justify-items: center; align-content: center; \}/);
});

it('makes every row of a pop-up list 44pt tall', () => {
  // The choices of a select (Security in Add Account) stood 35pt high, each touching the next.
  expect(touch).toMatch(/html :is\(\[role='option'\], \[role\^='menuitem'\]\):where\(\.review-popover \*\) \{ min-height: 44px; \}/);
});

it('pins no smaller button on a foldable', () => {
  const buttons = read('src/styles/fold.css').match(/(?:min-)?(?:width|height): \d+px/g)
    .map((rule) => Number(rule.match(/\d+/)[0])).filter((px) => px >= 30 && px < 44);
  expect(buttons).toEqual([]);
});

// The ring is placed against its button. Left static, the reader's Close on an open foldable spread it
// over the whole page: a finger on the list closed the mail.
it('leaves no button of a foldable unpositioned', () => {
  expect(read('src/styles/fold.css')).not.toMatch(/position: static/);
});

// Chevron, storage icon and Actions stand at the end of a row, two lines apart by 25pt: their rings
// overlapped, and the last one painted took its neighbour's tap.
it('gives the buttons of a list row targets that do not meet', () => {
  // The icon only names a state, in a hover tooltip: the tap belongs to the row.
  expect(touch).toMatch(/\.ios-line > \.ios-storage \{ order: 1; pointer-events: none; \}/);
  // 22px button, 5px gap, 22px icon: Actions stands 44px before the chevron above it.
  expect(touch).toMatch(/\.ios-line > \.quick-actions \{ margin-inline-end: 17px; \}/);
  expect(touch).toMatch(/\.ios-line > button:not\(\.ios-storage, \.ios-expand\) \{ margin-inline-end: 25px; \}/);
});

it('removes a tag in the open mail, where its cross has the room', () => {
  expect(touch).toMatch(/\.mail-list \.local-mail-label button \{ display: none; \}/);
  expect(touch).toMatch(/:is\(\.local-mail-labels, \.quick-actions-label-list\):not\(\.mail-list \*\) \{[^}]*flex-wrap: wrap;[^}]*row-gap: 20px;[^}]*overflow: visible;/);
  expect(touch).toMatch(/\.local-mail-label:not\(\.mail-list \*\) \{ min-width: 44px; min-height: 24px; \}/);
});

it('stands every storage explanation on one line, the small backup dot too', () => {
  expect(read('src/components/email/stateLegend.jsx')).toMatch(/w-3 h-3 grid place-items-center[^>]*><span className="w-\[6px\] h-\[6px\]/);
});
