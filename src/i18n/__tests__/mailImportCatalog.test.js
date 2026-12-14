/**
 * Import from Outlook or Thunderbird: every daemon code the job answers with
 * and every word of its dialog, chip and sidebar delete is a catalog key in
 * all nine app locales. The settings row is searchable, the phone says it is
 * on desktop, and the chip has a phone decision.
 */
import { describe, expect, it } from 'vitest';
import en from '../locales/en.json';
import de from '../locales/de.json';
import es from '../locales/es.json';
import fr from '../locales/fr.json';
import itIT from '../locales/it.json';
import ja from '../locales/ja.json';
import ko from '../locales/ko.json';
import ptBR from '../locales/pt-BR.json';
import zhHans from '../locales/zh-Hans.json';
import { settingSearchGroups, MOBILE_SETTINGS } from '../../components/settings/settingsManifest.js';
import { FEATURES } from '../../mobile/featureParity.js';

const CATALOGS = { en, de, es, fr, it: itIT, ja, ko, 'pt-BR': ptBR, 'zh-Hans': zhHans };

const DAEMON_CODES = [
  'E_MAIL_IMPORT_UNKNOWN_FORMAT', 'E_MAIL_IMPORT_UNREADABLE', 'E_MAIL_IMPORT_LOCKED',
  'E_MAIL_IMPORT_ACCESS_DENIED', 'E_MAIL_IMPORT_RUNNING', 'E_MAIL_IMPORT_NOT_FOUND',
  'E_MAIL_IMPORT_NO_FOLDERS', 'E_MAIL_IMPORT_FOLDER_FAILED', 'E_LOCAL_FOLDER_IMPORT_RUNNING',
];
const KEYS = [
  ...DAEMON_CODES.map((c) => `errors.${c}`),
  'settings.backup.restore.mailImportHeading', 'settings.backup.restore.mailImportIntro',
  'settings.backup.restore.importOutlookThunderbird', 'settings.backup.restore.mailImportLocked',
  'mailImport.desktopOnly', 'mailImport.addAccountFirst',
  'mailImport.chooseOutlook', 'mailImport.chooseThunderbird', 'mailImport.outlookFiles', 'mailImport.found',
  'mailImport.newOutlookNote', 'mailImport.scanning', 'mailImport.changeSource',
  'mailImport.kind.pst', 'mailImport.kind.ost', 'mailImport.kind.olm', 'mailImport.kind.thunderbirdProfile', 'mailImport.kind.thunderbirdFolder',
  'mailImport.summaryFolders', 'mailImport.summaryMessages', 'mailImport.summaryMessagesUnknown',
  'mailImport.sourceAccounts', 'mailImport.account', 'mailImport.modeLocal', 'mailImport.modeLocalHint',
  'mailImport.modeFolders', 'mailImport.modeFoldersHint', 'mailImport.fallback', 'mailImport.start', 'mailImport.failed',
  'mailImport.chip.title', 'mailImport.chip.titleDone', 'mailImport.chip.titleCancelled', 'mailImport.chip.titleFailed',
  'mailImport.chip.folder', 'mailImport.chip.counts', 'mailImport.chip.nonMail', 'mailImport.chip.partial',
  'sidebar.deleteLocalFolderTree', 'sidebar.deleteLocalFolderTreeConfirm',
];

describe('the mail import catalog', () => {
  it('carries every key, non-empty, in all nine locales', () => {
    for (const [locale, catalog] of Object.entries(CATALOGS)) {
      expect(KEYS.filter((k) => !String(catalog[k] ?? '').trim()), locale).toEqual([]);
    }
  });

  it('names the sources as the product does, and tells the Windows user holding the file to close Outlook', () => {
    expect(en['settings.backup.restore.mailImportIntro']).toContain('PST, OST and OLM files and Thunderbird profiles');
    expect(en['errors.E_MAIL_IMPORT_LOCKED']).toContain('Close Outlook');
  });
});

describe('the mail import settings row', () => {
  it('is found by settings search in Backup, Import & Export', () => {
    const group = settingSearchGroups.find((g) => g.id === 'backup' && g.section === 'restore');
    const row = group.settings.find(([key]) => key === 'settings.backup.restore.importOutlookThunderbird');
    expect(row?.[1]).toMatch(/outlook/);
    expect(row?.[1]).toMatch(/thunderbird/);
    expect(row?.[1]).toMatch(/pst/);
  });

  it('is a desktop feature on the phone, and its chip has a phone decision', () => {
    expect(MOBILE_SETTINGS['settings.backup.restore.importOutlookThunderbird']).toBe('desktop feature');
    const owner = Object.values(FEATURES).find((f) => f.desktop.includes('src/components/MailImportProgress.jsx'));
    expect(owner?.status).toBe('platform');
  });
});
