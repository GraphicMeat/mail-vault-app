import { expect, it } from 'vitest';
import { readStyleSheet } from '../../../styles/__tests__/readStyleSheet.js';

// The desktop app opens Settings in a window of its own, which it fills edge to edge like the main
// window (settings-editors.css, window-frame.css). The floating card is for Settings inside another
// window only (the website demo): unscoped, its longer selectors win and the card floats on black
// under the traffic lights.
it('draws Settings as a floating card only inside another window', () => {
  const css = readStyleSheet(new URL('../index.css', import.meta.url)).replace(/\/\*[\s\S]*?\*\//g, '');
  const card = css.split('}').map(rule => rule.split('{')[0].trim().replace(/\s+/g, ' '))
    .filter(selector => /^html\[data-desk\].*\.settings-window/.test(selector));
  expect(card.length).toBeGreaterThan(3);
  for (const selector of card) expect(selector).toContain('body:not([data-auxiliary-window])');
});
