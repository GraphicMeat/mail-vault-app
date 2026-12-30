/**
 * Website copy that is only true once a release ships (today: "MailVault cannot
 * read PST files", true for 2.27.0 and false for the next release) waits in
 * website/release-pending.json. bump-version.sh applies it with the version it
 * stamps, so the pages change in the release commit instead of whenever someone
 * remembers.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { versionGreater, dueEntries, applyEntry, applyPending, carryNumberChanges } from '../../scripts/release-pending.mjs';
import { collect, keyOf, LOCALES } from '../../website/i18n/i18n.mjs';

const tags = (s) => (s.match(/<\/?[a-z][a-z0-9]*/gi) || []).join(' ');

describe('versions', () => {
  it('compares numerically, not as text', () => {
    expect(versionGreater('2.28.0', '2.27.0')).toBe(true);
    expect(versionGreater('2.27.1', '2.27.0')).toBe(true);
    expect(versionGreater('2.27.0', '2.27.0')).toBe(false);
    expect(versionGreater('2.9.0', '2.10.0')).toBe(false);
    expect(versionGreater('3.0.0', '2.99.9')).toBe(true);
  });

  it('applies an entry only to a version after the one it waits on', () => {
    const entries = [{ after: '2.27.0', id: 'a' }, { after: '2.28.0', id: 'b' }];
    expect(dueEntries(entries, '2.27.0').map((e) => e.id)).toEqual([]);
    expect(dueEntries(entries, '2.28.0').map((e) => e.id)).toEqual(['a']);
    expect(dueEntries(entries, '2.29.0').map((e) => e.id)).toEqual(['a', 'b']);
  });
});

describe('applyEntry', () => {
  it('replaces the one occurrence', () => {
    expect(applyEntry('<p>old</p>', { file: 'x', find: 'old', replace: 'new' })).toBe('<p>new</p>');
  });
  it('refuses text that is gone or ambiguous, naming the page', () => {
    expect(() => applyEntry('<p>x</p>', { file: 'a.html', find: 'old', replace: 'new' })).toThrow(/a\.html/);
    expect(() => applyEntry('old old', { file: 'a.html', find: 'old', replace: 'new' })).toThrow(/a\.html/);
  });
});

const roots = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

describe('applyPending', () => {
  it('edits the due pages, drops what it applied, and files the translations under the extracted key', () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-pending-'));
    roots.push(root);
    const put = (rel, body) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); };
    put('website/blog/a.html', '<p>It cannot read PST files.</p>');
    put('website/blog/b.html', '<p>Later.</p>');
    put('website/i18n/locales/de/07.json', '{\n  "zzz": "bleibt"\n}\n');
    const block = 'It reads PST files with Premium.';
    put('website/release-pending.json', JSON.stringify({ entries: [
      { after: '2.27.0', file: 'blog/a.html', find: 'It cannot read PST files.', replace: block, block, translations: { de: 'Es liest PST-Dateien mit Premium.' } },
      { after: '2.28.0', file: 'blog/b.html', find: 'Later.', replace: 'Much later.' },
    ] }));
    let extracted = 0;
    const extract = () => {
      extracted++;
      put('website/i18n/corpus.json', JSON.stringify({ '07': { [keyOf(block)]: block } }));
    };
    const changed = applyPending({ root, version: '2.28.0', extract });
    expect(changed).toEqual(['blog/a.html']);
    expect(extracted).toBe(1);
    expect(readFileSync(join(root, 'website/blog/a.html'), 'utf8')).toBe(`<p>${block}</p>`);
    expect(readFileSync(join(root, 'website/blog/b.html'), 'utf8')).toBe('<p>Later.</p>');
    expect(JSON.parse(readFileSync(join(root, 'website/release-pending.json'), 'utf8')).entries.map((e) => e.file)).toEqual(['blog/b.html']);
    const de = JSON.parse(readFileSync(join(root, 'website/i18n/locales/de/07.json'), 'utf8'));
    expect(de).toEqual({ zzz: 'bleibt', [keyOf(block)]: 'Es liest PST-Dateien mit Premium.' });
  });

  it('does nothing before the release', () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-pending-'));
    roots.push(root);
    mkdirSync(join(root, 'website'), { recursive: true });
    writeFileSync(join(root, 'website/release-pending.json'), JSON.stringify({ entries: [{ after: '2.27.0', file: 'x.html', find: 'a', replace: 'b' }] }));
    expect(applyPending({ root, version: '2.27.0', extract: () => { throw new Error('no extract'); } })).toEqual([]);
  });
});

describe('carryNumberChanges', () => {
  it('keeps a translation when only a count changed, with the new count in it', () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-carry-'));
    roots.push(root);
    const put = (rel, body) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body); };
    const old = 'Everything in Free, plus these 21 features.';
    const now = 'Everything in Free, plus these 22 features.';
    const other = 'Up to 5 devices';
    put('website/i18n/locales/de/03.json', JSON.stringify({ [keyOf(old)]: 'Alles aus Free, dazu diese 21 Funktionen.', [keyOf(other)]: 'Bis zu 5 Geräte' }));
    put('website/i18n/corpus.json', JSON.stringify({ '03': { [keyOf(now)]: now, [keyOf(other)]: other } }));
    carryNumberChanges(root, { '03': { [keyOf(old)]: old, [keyOf(other)]: other } });
    const de = JSON.parse(readFileSync(join(root, 'website/i18n/locales/de/03.json'), 'utf8'));
    expect(de[keyOf(now)]).toBe('Alles aus Free, dazu diese 22 Funktionen.');
    expect(de[keyOf(other)]).toBe('Bis zu 5 Geräte');
  });
});

// The real queue: every entry must still apply cleanly, so a later edit to one
// of these pages cannot leave the release step stuck on text that is gone.
describe('website/release-pending.json', () => {
  const { entries } = JSON.parse(readFileSync('website/release-pending.json', 'utf8'));

  // An entry the current version has passed means a release went out without
  // bump-version.sh applying it: the pages still say what stopped being true.
  it('holds nothing the current version should already have applied', () => {
    const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
    for (const e of entries) expect(versionGreater(version, e.after), `${e.file} waits on ${e.after}`).toBe(false);
    for (const e of entries) expect(existsSync(`website/${e.file}`), e.file).toBe(true);
  });

  it('finds each piece of old text exactly once, and stays applicable as a whole', () => {
    const pages = {};
    for (const e of entries) {
      pages[e.file] ??= readFileSync(`website/${e.file}`, 'utf8');
      pages[e.file] = applyEntry(pages[e.file], e);
    }
    for (const [file, html] of Object.entries(pages)) {
      expect(html, file).not.toMatch(/cannot read PST|does not import PST|No PST;/);
    }
  });

  it('gives each new sentence a translation per locale, keyed as the page will extract it', () => {
    const pages = {};
    for (const e of entries) { pages[e.file] ??= readFileSync(`website/${e.file}`, 'utf8'); pages[e.file] = applyEntry(pages[e.file], e); }
    const keys = new Set(Object.values(pages).flatMap((html) => collect(html).map((x) => x.key)));
    for (const e of entries.filter((x) => x.block)) {
      expect(keys.has(keyOf(e.block)), e.block.slice(0, 60)).toBe(true);
      expect(Object.keys(e.translations).sort()).toEqual(LOCALES.map((l) => l.dir).sort());
      for (const [dir, t] of Object.entries(e.translations)) {
        expect(tags(t), `${dir}: ${e.block.slice(0, 40)}`).toBe(tags(e.block));
        expect(t).not.toBe(e.block);
      }
    }
  });

  // The pricing catalog is generated; the list on the home page variant is written by hand.
  it('adds every waiting Premium feature to the home page list at its release', () => {
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
    const { entries } = JSON.parse(readFileSync('website/release-pending.json', 'utf8'));
    const waiting = [...readFileSync('src/data/premiumFeatures.js', 'utf8').matchAll(/\{ id: '([^']+)'.*releasedAfter: '([^']+)'/g)]
      .filter(([, , after]) => !versionGreater(version, after));
    for (const [, id, after] of waiting) {
      expect(entries.find((e) => e.file === 'b/index.html' && e.replace.includes(`#premium-${id}"`))?.after, id).toBe(after);
    }
  });
});
