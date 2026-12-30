import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { LOCALES } from '../../i18n/languages.js';
import { pickLocale } from '../../mobile/i18n.js';

// phone.js boots the whole app on import, so its call is read, not run.
it('opens in the language of the phone: a region tag finds its catalog', () => {
  const boot = readFileSync(new URL('../phone.js', import.meta.url), 'utf8');
  expect(boot).toContain('setLocale(saved.language||pickLocale(navigator.languages))');
  for (const [tag, code] of [['pt-BR', 'pt-BR'], ['pt-PT', 'pt-BR'], ['zh-CN', 'zh-Hans'], ['de-DE', 'de'], ['nl-NL', 'en']]) {
    expect(pickLocale([tag])).toBe(code);
    expect(LOCALES.map(l => l.code)).toContain(code);
  }
});
