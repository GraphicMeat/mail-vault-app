// The Blitz renderer was removed whole. Nothing outside the history may name it or its parts again.
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

const HISTORY = [
  'CHANGELOG.md', 'website/changelog.html', 'website/*/changelog.html', 'website/whats-new.json', 'docs/superpowers',
  'src-core/tests/fixtures', 'src/services/__tests__/fixtures', // where a fixture was recorded
  'src/stores/__tests__/settingsStore.test.js', // an old saved setting is ignored
  'blood/checker/data', 'blood/screens/*/today/*', 'blood/screens/reader/page', 'blood/screens/reader/export_text.blood', // today's app as Blood last read it
  'tests/unit/noBlitz.test.js',
];

it('nothing names the removed Blitz renderer', () => {
  let found = '';
  try {
    found = execFileSync('git', ['grep', '-ilE', 'blitz|mvrender|mailvault-render|bodyRenderer', '--', '.', ...HISTORY.map((p) => `:!${p}`)], { encoding: 'utf8' });
  } catch (e) { if (e.status !== 1) throw e; } // 1: no match
  expect(found.split('\n').filter(Boolean)).toEqual([]);
});
