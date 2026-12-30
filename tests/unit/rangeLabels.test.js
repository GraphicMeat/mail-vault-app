// @vitest-environment node
/** `common.from`/`common.to` name the sender and the recipient (送信者, An). A date or time range has its own pair. */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const FILES = ['BulkOperationsModal.jsx', 'SearchFilterFieldsView.jsx', 'settings/records/RecordsLogDialog.jsx', 'settings/records/RecordsExportDialog.jsx',
  'settings/views/ViewEditorView.jsx', 'settings/views/NotificationsView.jsx'];

describe('range labels', () => {
  it.each(FILES)('%s does not call a date the sender', (file) => {
    const source = readFileSync(`src/components/${file}`, 'utf8');
    expect(source).toContain("t('common.rangeFrom')");
    expect(source).not.toMatch(/t\('common\.(from|to)'\)/);
  });

  it('has its own words in every language that tells the two apart', () => {
    for (const file of readdirSync('src/i18n/locales').filter((f) => /^[a-z].*\.json$/.test(f))) {
      const words = JSON.parse(readFileSync(`src/i18n/locales/${file}`, 'utf8'));
      expect(words['common.rangeFrom'], file).toBeTruthy();
      expect(words['common.rangeTo'], file).toBeTruthy();
      if (file !== 'en.json') expect(words['common.rangeTo'], file).not.toBe(words['common.to']);
    }
  });
});
