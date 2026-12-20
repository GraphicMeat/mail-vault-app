import { expect, it } from 'vitest';
import { readStyleSheet } from '../../../styles/__tests__/readStyleSheet.js';

// A dark message is painted in the palette's own --mail-bg (utils/mailChrome.js), so the
// reader around it must not swap in a neutral ground of its own.
it('leaves the dark reader on the palette tokens', () => {
  const css = readStyleSheet(new URL('../index.css', import.meta.url));
  const reader = css.split('}').filter(rule => rule.includes('[data-mail-reader]') && rule.includes("data-theme='dark'"));
  for (const rule of reader) expect(rule, rule).not.toMatch(/--mail-(bg|text|surface)\s*:/);
});
