/**
 * Website copy that only becomes true with the next release (website/release-pending.json).
 * bump-version.sh runs scripts/apply-release-pending.mjs with the version it stamps;
 * this module holds the logic so tests/unit/releasePending.test.js can drive it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { keyOf } from '../website/i18n/i18n.mjs';

export function versionGreater(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

export function dueEntries(entries, version) {
  return entries.filter((e) => versionGreater(version, e.after));
}

export function applyEntry(html, entry) {
  const count = html.split(entry.find).length - 1;
  if (count !== 1) {
    throw new Error(`${entry.file}: expected the old text once, found it ${count} times: ${entry.find.slice(0, 80)}`);
  }
  return html.replace(entry.find, () => entry.replace);
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, data) => fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n');

/**
 * Puts translations into the locale chunk the extracted corpus files each key under.
 * items: [{ key, byDir: { de: '...' } }]. Existing translations of a key in any file
 * of the locale are left alone unless `overwrite`.
 */
export function fileTranslations(root, items, { overwrite = true } = {}) {
  const i18n = path.join(root, 'website/i18n');
  const corpus = readJson(path.join(i18n, 'corpus.json'));
  const chunkOf = {};
  for (const [chunk, strings] of Object.entries(corpus)) for (const key of Object.keys(strings)) chunkOf[key] = chunk;
  const written = [];
  for (const { key, byDir, label } of items) {
    const chunk = chunkOf[key];
    if (!chunk) throw new Error(`not in the corpus after extract: ${label || key}`);
    for (const [dir, text] of Object.entries(byDir)) {
      const dirPath = path.join(i18n, 'locales', dir);
      if (!overwrite && fs.existsSync(dirPath) && fs.readdirSync(dirPath).some((f) => f.endsWith('.json') && readJson(path.join(dirPath, f))[key])) continue;
      const file = path.join(dirPath, `${chunk}.json`);
      const strings = fs.existsSync(file) ? readJson(file) : {};
      strings[key] = text;
      fs.mkdirSync(dirPath, { recursive: true });
      writeJson(file, strings);
      written.push(file);
    }
  }
  return written;
}

/** Applies the entries due at `version`; returns the English pages it changed (relative to website/). */
export function applyPending({ root, version, extract }) {
  const pendingPath = path.join(root, 'website/release-pending.json');
  if (!fs.existsSync(pendingPath)) return [];
  const pending = readJson(pendingPath);
  const due = dueEntries(pending.entries, version);
  if (!due.length) return [];
  const pages = {};
  for (const e of due) {
    pages[e.file] ??= fs.readFileSync(path.join(root, 'website', e.file), 'utf8');
    pages[e.file] = applyEntry(pages[e.file], e);
  }
  for (const [file, html] of Object.entries(pages)) fs.writeFileSync(path.join(root, 'website', file), html);
  writeJson(pendingPath, { ...pending, entries: pending.entries.filter((e) => !due.includes(e)) });
  extract();
  fileTranslations(root, due.filter((e) => e.block && e.translations)
    .map((e) => ({ key: keyOf(e.block), byDir: e.translations, label: e.block.slice(0, 80) })));
  return Object.keys(pages);
}

const numbers = (s) => s.match(/\d+/g) || [];
const shape = (s) => s.replace(/\d+/g, '#');

/**
 * A string whose only change is a number ("plus these 21 features" after a feature is
 * added) keeps its translations, with the old numbers swapped for the new ones.
 * oldCorpus: the corpus before the change. oldLocales: { dir: { key: text } } holding
 * the old keys' translations (defaults to the locale files as they are).
 */
export function carryNumberChanges(root, oldCorpus, oldLocales) {
  const i18n = path.join(root, 'website/i18n');
  const corpus = readJson(path.join(i18n, 'corpus.json'));
  const flat = (c) => Object.assign({}, ...Object.values(c));
  const before = flat(oldCorpus);
  const now = flat(corpus);
  const byShape = {};
  for (const [key, text] of Object.entries(before)) if (!(key in now) && numbers(text).length) (byShape[shape(text)] ??= []).push(key);
  const dirs = fs.readdirSync(path.join(i18n, 'locales')).filter((d) => fs.statSync(path.join(i18n, 'locales', d)).isDirectory());
  const current = Object.fromEntries(dirs.map((dir) => [dir, Object.assign({}, ...fs.readdirSync(path.join(i18n, 'locales', dir))
    .filter((f) => f.endsWith('.json')).map((f) => readJson(path.join(i18n, 'locales', dir, f))))]));
  const old = oldLocales || current;
  const items = [];
  for (const [key, text] of Object.entries(now)) {
    if (key in before) continue;
    const match = byShape[shape(text)];
    if (!match || match.length !== 1) continue;
    const from = numbers(before[match[0]]);
    const to = numbers(text);
    const byDir = {};
    for (const dir of dirs) {
      const t = old[dir]?.[match[0]];
      if (!t || current[dir][key]) continue;
      let i = 0;
      byDir[dir] = t.replace(/\d+/g, (n) => {
        const at = from.indexOf(n, i);
        if (at < 0) return n;
        i = at + 1;
        return to[at];
      });
    }
    if (Object.keys(byDir).length) items.push({ key, byDir, label: text.slice(0, 80) });
  }
  return fileTranslations(root, items);
}
