import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { FEATURES } from '../../src/mobile/featureParity.js';
import { versionGreater } from '../../scripts/release-pending.mjs';
import { loadHelp, renderPage, renderHub, lint, labels, isDue } from '../../scripts/build-help.mjs';

const { map, pages } = loadHelp();
const slugs = map.sections.flatMap(s => s.pages.map(p => p.slug));

describe('help pages', () => {
  it('gives every feature a place in the help', () => {
    const placed = map.sections.flatMap(s => s.pages.flatMap(p => p.features));
    expect(Object.keys(FEATURES).filter(key => !placed.includes(key))).toEqual([]);
    expect(placed.filter(key => !FEATURES[key])).toEqual([]);
  });

  it('uses each address once, and has a source only for pages on the map', () => {
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(pages.map(p => p.slug).filter(slug => !slugs.includes(slug))).toEqual([]);
  });

  it.each(pages.map(p => [p.slug, p]))('%s follows the writing rules', (_, page) => {
    expect(lint(page)).toEqual([]);
  });

  it.each(pages.map(p => [p.slug, p]))('%s has its pictures', (_, page) => {
    for (const [, src] of renderPage(page).matchAll(/(?:src|srcset)="(\/assets\/help\/[^"]+)"/g)) expect(existsSync('website' + src), src).toBe(true);
  });

  // The pages tell of the next version, so bump-version.sh builds them into the website at that release.
  it('keeps the pages off the website until the version they describe', () => {
    const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
    for (const page of pages) {
      const file = `website/help/${page.slug}.html`;
      if (isDue(version)) expect(readFileSync(file, 'utf8')).toBe(renderPage(page));
      else expect(existsSync(file), file).toBe(false);
    }
  });

  it('links the help from the help center no earlier than the pages exist', () => {
    const file = f => readFileSync(`website/${f}`, 'utf8');
    const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
    const waiting = JSON.parse(file('release-pending.json')).entries.filter(e => e.replace.includes('/help/'));
    if (isDue(version)) {
      expect(file('docs.html')).toContain('href="/help/"');
      expect(file('sitemap.xml')).toContain('<loc>https://mailvaultapp.com/help/</loc>');
      expect(file('llms.txt')).toContain('https://mailvaultapp.com/help/');
    } else {
      expect(waiting.map(e => e.file).sort()).toEqual(['docs.html', 'llms.txt']);
      for (const e of waiting) {
        expect(versionGreater('2.28.9', e.after), e.file).toBe(false);
        expect(versionGreater(map.nextVersion, e.after), e.file).toBe(true);
      }
    }
  });

  it('knows when a version is due', () => {
    expect(isDue('2.28.9', '2.29.0')).toBe(false);
    expect(isDue('2.29.0', '2.29.0')).toBe(true);
    expect(isDue('2.100.0', '2.29.0')).toBe(true);
  });

  it('fails on a label the app does not have', () => {
    expect(() => labels('Select {no.such.key}.')).toThrow(/no\.such\.key/);
  });

  it('catches wording the rules forbid', () => {
    const bad = { ...pages[0], tasks: [{ title: 'How do I search?', steps: [{ text: 'Simply click it.' }] }] };
    expect(lint(bad).join('\n')).toMatch(/question[\s\S]*simply[\s\S]*click/i);
  });

  it('lists every page on the hub', () => {
    const hub = renderHub();
    for (const page of pages) expect(hub).toContain(`href="/help/${page.slug}.html"`);
    expect(hub).toMatch(/data-k="[^"]*remind me later/);
  });
});
