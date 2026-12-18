import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

// The declarations of the first rule whose selector list is exactly `selector`.
const rule = (css, selector) => {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, `${selector} {`).toBeGreaterThan(-1);
  return css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
};

describe('quick actions menu', () => {
  // The buttons fade their hover ground over 320ms: in a menu the item the
  // pointer just left still reads as lit while the next one lights up, two
  // highlighted actions at once.
  it('lights one item at a time: its items have no hover fade', () => {
    const css = readFileSync('src/styles/quick-actions.css', 'utf8');
    expect(rule(css, '.quick-actions-menu .quick-actions-trigger,\n.quick-actions-menu .quick-action-button'))
      .toMatch(/transition:\s*none/);
  });
});

describe('settings window', () => {
  // `overflow: hidden` still lets a focus or scrollIntoView scroll the panel:
  // the whole window slid up, its heading under the traffic lights and an
  // empty band at the bottom. `clip` cannot be scrolled at all.
  it('cannot be scrolled as a whole', () => {
    const css = readFileSync('src/styles/settings.css', 'utf8');
    expect(rule(css, '.settings-window')).toMatch(/overflow:\s*clip/);
  });
});

describe('message grid row', () => {
  // The account bar anchors to the face, not the content the selection
  // checkmark pushes aside: it stays on the row's left edge.
  it('anchors the account marks to the face', () => {
    const css = readFileSync('src/ui/aria/mail-grid.css', 'utf8');
    expect(rule(css, '.ios-face')).toMatch(/position:\s*relative/);
  });
});
