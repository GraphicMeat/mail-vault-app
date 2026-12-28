import { describe, expect, it } from 'vitest';
import en from '../locales/en.json';
import es from '../locales/es.json';
import fr from '../locales/fr.json';
import itIT from '../locales/it.json';
import de from '../locales/de.json';
import ptBR from '../locales/pt-BR.json';
import ja from '../locales/ja.json';
import ko from '../locales/ko.json';
import zhHans from '../locales/zh-Hans.json';
import identicalOk from '../locales/IDENTICAL_OK.json';

// The Groups page: a missing key shows on screen as its raw name.
const KEYS = [
  'settings.groups.tabGroups', 'settings.accounts.tabDevices', 'settings.groups.intro', 'settings.groups.empty',
  'settings.groups.newGroup', 'settings.groups.name', 'settings.groups.namePlaceholder', 'settings.groups.nameExists',
  'settings.groups.summary_one', 'settings.groups.summary_other', 'settings.groups.members',
  'settings.groups.changeIcon', 'settings.groups.emojiPlaceholder', 'settings.groups.emojiNot', 'settings.groups.noIcon',
  'settings.groups.closePicker', 'settings.groups.commonEmoji', 'settings.groups.pickColor', 'settings.groups.hexColor',
  'settings.groups.moveTo', 'settings.groups.noGroup', 'settings.groups.emptyGroup', 'settings.groups.takeOut',
  'settings.groups.editGroup', 'settings.groups.dropHere',
  'settings.groups.deleteGroup', 'settings.groups.deleteTitle', 'settings.groups.deleteBody', 'settings.groups.limit',
];
const catalogs = { en, es, fr, it: itIT, de, 'pt-BR': ptBR, ja, ko, 'zh-Hans': zhHans };

describe('groups page catalog keys', () => {
  for (const [locale, catalog] of Object.entries(catalogs)) {
    const keys = locale === 'ja' || locale === 'ko' || locale === 'zh-Hans' ? KEYS.filter(key => !key.endsWith('_one')) : KEYS;
    it(`${locale} has every key, filled in`, () => {
      expect(keys.filter(key => !String(catalog[key] || '').trim()), locale).toEqual([]);
    });
    if (locale !== 'en') it(`${locale} words them in its own language`, () => {
      expect(keys.filter(key => catalog[key] === en[key] && !identicalOk.includes(key)), locale).toEqual([]);
    });
  }
  it('the group colour hint left with the colour block', () => {
    for (const [locale, catalog] of Object.entries(catalogs)) expect(catalog['settings.accounts.groupColorHint'], locale).toBeUndefined();
  });
});
