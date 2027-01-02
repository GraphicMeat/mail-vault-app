/**
 * The pricing page sells what the app locks. Its catalog is generated from
 * src/data/premiumFeatures.js by scripts/generate-premium-web.py; before this
 * guard, Privacy mode and Archive & Delete were Premium in the app and missing
 * from the page's "19 features".
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { PREMIUM_FEATURES } from '../../src/data/premiumFeatures.js';
import { keyOf, LOCALES } from '../../website/i18n/i18n.mjs';
import { versionGreater } from '../../scripts/release-pending.mjs';

const pricing = readFileSync('website/pricing.html', 'utf8');
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
const en = JSON.parse(readFileSync('src/i18n/locales/en.json', 'utf8'));
const corpus = JSON.parse(readFileSync('website/i18n/corpus.json', 'utf8'));
const chunkOf = {};
for (const [chunk, strings] of Object.entries(corpus)) for (const key of Object.keys(strings)) chunkOf[key] = chunk;
const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

// A locale's strings may sit in any of its files; the build reads them all.
const localeCache = {};
const localeStrings = (dir) => (localeCache[dir] ??= Object.assign({}, ...readdirSync(`website/i18n/locales/${dir}`)
  .filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(`website/i18n/locales/${dir}/${f}`, 'utf8')))));

const released = PREMIUM_FEATURES.filter((f) => !f.releasedAfter || versionGreater(version, f.releasedAfter));

describe('pricing page Premium catalog', () => {
  it('lists every released Premium feature of the app, in order, and nothing else', () => {
    const shown = [...pricing.matchAll(/<details class="mv-premium-detail" id="premium-([a-z-]+)"/g)].map((m) => m[1]);
    expect(shown).toEqual(released.map((f) => f.id));
    const links = [...pricing.matchAll(/<li><a href="#premium-([a-z-]+)">/g)].map((m) => m[1]);
    expect(links).toEqual(released.map((f) => f.id));
  });

  it('leaves out a feature until the release that ships it', () => {
    expect(PREMIUM_FEATURES.some((f) => f.id === 'mail-import')).toBe(true);
    if (!versionGreater(version, '2.27.0')) expect(pricing).not.toContain('id="premium-mail-import"');
  });

  it('states the same count everywhere on the page', () => {
    const n = released.length;
    expect(pricing).toContain(`Everything in Free, plus these ${n} features.`);
    expect(pricing).toContain(`The same ${n} features you’ll find in the app’s onboarding.`);
    expect(pricing).toContain(`All ${n} Premium features ↓`);
    expect(pricing.match(/\b(\d+) (?:Premium )?features\b/g).every((s) => s.startsWith(String(n)))).toBe(true);
  });

  it('states that count on the published homepage too', () => {
    const counts = [...readFileSync('website/b/index.html', 'utf8').matchAll(/plus (\d+) features|all (\d+) Premium features/g)].map((m) => Number(m[1] || m[2]));
    expect(counts).toEqual([released.length, released.length]);
  });

  it('has every catalog title and blurb translated in every locale', () => {
    for (const f of released) {
      for (const k of [f.titleKey, f.blurbKey]) {
        const key = keyOf(escape(en[k]));
        const chunk = chunkOf[key];
        expect(chunk, `${k} not in the corpus`).toBeTruthy();
        for (const { dir } of LOCALES) expect(localeStrings(dir)[key], `${dir} ${k}`).toBeTruthy();
      }
    }
  });
});
