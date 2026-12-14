#!/usr/bin/env node
/**
 * The pricing catalog's titles and blurbs are the app's own Premium strings, so their
 * website translations are the app's translations. Files any that are missing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyOf, LOCALES } from '../website/i18n/i18n.mjs';
import { fileTranslations } from './release-pending.mjs';

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

export function seedPremiumCatalog(root) {
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  const source = fs.readFileSync(path.join(root, 'src/data/premiumFeatures.js'), 'utf8');
  const pricing = fs.readFileSync(path.join(root, 'website/pricing.html'), 'utf8');
  const en = read('src/i18n/locales/en.json');
  const app = Object.fromEntries(LOCALES.map((l) => [l.dir, read(`src/i18n/locales/${l.app}.json`)]));
  const corpus = read('website/i18n/corpus.json');
  const known = new Set(Object.values(corpus).flatMap((s) => Object.keys(s)));
  const items = [];
  for (const [, k] of source.matchAll(/(?:titleKey|blurbKey): '([^']+)'/g)) {
    const text = escape(en[k]);
    if (!pricing.includes(text) || !known.has(keyOf(text))) continue;
    // Only what markup needs: an apostrophe stays an apostrophe in a translation.
    const plain = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    items.push({ key: keyOf(text), label: k, byDir: Object.fromEntries(LOCALES.map((l) => [l.dir, plain(app[l.dir][k])])) });
  }
  return fileTranslations(root, items, { overwrite: false });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  console.log(`filed ${seedPremiumCatalog(root).length} translations`);
}
