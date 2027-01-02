// Blood reads only files of its own package, so blood/ holds a copy of the locales.
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('the Blood interface has the words of today\'s app (npm run blood:words)', () => {
  const copies = readdirSync('blood/packages/words/assets/words');
  expect(copies).toHaveLength(9);
  const old = copies.filter((f) => readFileSync(`blood/packages/words/assets/words/${f}`, 'utf8') !== readFileSync(`src/i18n/locales/${f}`, 'utf8'));
  expect(old).toEqual([]);
});
