import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const chrome = readFileSync('src/styles/reader-chrome.css', 'utf8');
const responsive = readFileSync('src/ui/workspace/responsive.css', 'utf8');

it('keeps the date on the sender\'s line however narrow the reader, as on the desktop', () => {
  expect(chrome).not.toMatch(/\.email-sender-main\s*>\s*div:first-child\s*\{\s*flex-basis:\s*100%/);
});

it('packs the phone\'s reader actions from the start, bigger, without a wide gap above them', () => {
  const block = responsive.slice(responsive.indexOf(".email-action-bar .quick-actions[data-layout='inline'] {"));
  const actions = block.slice(0, block.indexOf('\n  }'));
  expect(actions).toMatch(/justify-content:\s*flex-start/);
  expect(actions).toMatch(/min-height:\s*44px/);
  expect(actions).toMatch(/svg\s*\{\s*width:\s*22px;\s*height:\s*22px/);
  expect(responsive).toMatch(/\.email-reader \[data-testid='sender-header'\]\s*\{\s*padding-bottom:\s*4px/);
});

// The split's rows are shares of the pane's height. On the phone the reader is as tall as its mail
// and scrolls as one, so a share cut the message list short and it ran over the open message.
it('gives a split thread rows as tall as their content where the reader scrolls as one', () => {
  const phone = readFileSync('src/preview/phone.css', 'utf8');
  const start = phone.indexOf(':is(.email-reader, .thread-reader) {');
  expect(phone.slice(start, phone.indexOf('\n}', start))).toMatch(/& > \.thread-reader-split \{ grid-template-rows: auto; \}/);
});

// Side by side, the board and the note it opened were 200px each on a phone.
it('gives an open note the whole screen, and a lone column of notes the whole width', () => {
  expect(responsive).toMatch(/\[data-testid='notes-columns'\]:has\(\+ \[data-testid='notes-reader'\]\)\s*\{\s*display:\s*none/);
  expect(responsive).toMatch(/\[data-testid='notes-columns'\] > \[data-testid='notes-column'\]:only-child\s*\{\s*width:\s*100%/);
});
