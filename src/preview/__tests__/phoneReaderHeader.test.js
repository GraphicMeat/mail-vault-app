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
