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

// The folder layouts' cards and the Appearance tabs they moved under: a missing key shows on the
// card as its raw name, so each is checked by name in every locale.
const KEYS = [
  'workspace.sidebarFoldersPinned', 'workspace.sidebarFoldersPinnedHint',
  'workspace.sidebarFoldersSmart', 'workspace.sidebarFoldersSmartHint',
  'workspace.sidebarFoldersTabs', 'workspace.sidebarFoldersTabsHint',
  'workspace.sidebarFoldersTree', 'workspace.sidebarFoldersTreeHint',
  'workspace.sidebarStructure', 'workspace.sidebarLook',
  'settings.appearance.section.window', 'settings.appearance.section.sidebar', 'settings.appearance.section.messageList',
  'sidebar.noFoldersYet',
];
const catalogs = { en, es, fr, it: itIT, de, 'pt-BR': ptBR, ja, ko, 'zh-Hans': zhHans };

describe('folder layout catalog keys', () => {
  for (const [locale, catalog] of Object.entries(catalogs)) {
    it(`${locale} has every key, filled in`, () => {
      expect(KEYS.filter(key => !String(catalog[key] || '').trim()), locale).toEqual([]);
    });
    if (locale !== 'en') it(`${locale} words the hints in its own language`, () => {
      expect(KEYS.filter(key => /Hint$/.test(key) && catalog[key] === en[key]), locale).toEqual([]);
      expect(KEYS.filter(key => catalog[key] === en[key] && !identicalOk.includes(key)), locale).toEqual([]);
    });
  }
  it('English names the four new modes', () => {
    expect([en['workspace.sidebarFoldersPinned'], en['workspace.sidebarFoldersSmart'], en['workspace.sidebarFoldersTabs'], en['workspace.sidebarFoldersTree']])
      .toEqual(['Pinned only', 'Smart', 'Tabs', 'Account tree']);
    expect([en['settings.appearance.section.window'], en['settings.appearance.section.sidebar'], en['settings.appearance.section.messageList']])
      .toEqual(['Window', 'Sidebar', 'Message list']);
  });
});
