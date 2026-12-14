#!/usr/bin/env node
/**
 * Run by bump-version.sh after it stamps the new version:
 *   node scripts/apply-release-pending.mjs <version>
 * 1. applies website/release-pending.json entries due at <version>,
 * 2. regenerates the pricing catalog (features gated by `releasedAfter` appear now),
 * 3. extracts the corpus and files the waiting translations,
 * 4. carries translations across a changed count, and seeds catalog translations
 *    from the app's own locale files.
 * Prints each English page it changed, one per line, for bump-version.sh to stage.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { applyPending, carryNumberChanges } from './release-pending.mjs';
import { seedPremiumCatalog } from './seed-premium-web-translations.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
  console.error('usage: apply-release-pending.mjs <version>');
  process.exit(2);
}
const extract = () => execFileSync('node', [path.join(root, 'website/i18n/i18n.mjs'), 'extract'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
const corpusBefore = JSON.parse(fs.readFileSync(path.join(root, 'website/i18n/corpus.json'), 'utf8'));
const changed = applyPending({ root, version, extract });
execFileSync('python3', [path.join(root, 'scripts/generate-premium-web.py')], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
// The generator writes untagged screenshots; the media policy puts the version tags back.
execFileSync('node', [path.join(root, 'scripts/website-media-policy.mjs'), '--write', '--only', 'pricing.html'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
extract();
carryNumberChanges(root, corpusBefore);
seedPremiumCatalog(root);
// Old copy's translations go, so `i18n.mjs check` passes on the release commit.
execFileSync('node', [path.join(root, 'website/i18n/i18n.mjs'), 'prune'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
for (const f of new Set([...changed, 'pricing.html'])) console.log(f);
