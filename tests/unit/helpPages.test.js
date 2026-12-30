import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { FEATURES } from '../../src/mobile/featureParity.js';
import { loadHelp, renderPage, renderHub, lint, labels, isDue, texts, lintWords, LANGUAGES } from '../../scripts/build-help.mjs';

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

  // Live since 2.28.2, before the version they describe: `liveFrom` in map.json.
  it('has every page on the website as its source says', () => {
    for (const dir of ['', ...LANGUAGES]) for (const page of pages) {
      const file = `website/${dir && dir + '/'}help/${page.slug}.html`;
      expect(readFileSync(file, 'utf8')).toBe(renderPage(page, dir));
    }
  });

  it('links the help from the help center, the sitemap and llms.txt', () => {
    const file = f => readFileSync(`website/${f}`, 'utf8');
    expect(file('docs.html')).toContain('href="/help/"');
    // The deploy writes docs.html again with this script.
    expect(readFileSync('scripts/build-help-center.mjs', 'utf8')).toContain('href="/help/"');
    expect(file('sitemap.xml')).toContain('<loc>https://mailvaultapp.com/help/</loc>');
    expect(file('llms.txt')).toContain('https://mailvaultapp.com/help/');
  });

  it.each(LANGUAGES)('is complete in %s, pictures included', dir => {
    expect(lintWords(dir, [...new Set([...texts(), ...pages.flatMap(p => texts(p))])])).toEqual([]);
    for (const html of [renderHub(dir), ...pages.map(p => renderPage(p, dir))]) {
      expect(html).toContain(`href="/${dir}/help/`);
      for (const [, src] of html.matchAll(/(?:src|srcset)="(\/assets\/help\/[^"]+)"/g)) expect(existsSync('website' + src), src).toBe(true);
    }
  });

  it('names the version a page describes, for readers on an older one', () => {
    expect(isDue('2.28.2')).toBe(true);
    expect(renderPage(pages[0])).toContain(`These steps and pictures are for MailVault ${map.nextVersion}.`);
    expect(renderHub()).toContain(`These steps and pictures are for MailVault ${map.nextVersion}.`);
  });

  it('knows when a version is due', () => {
    expect(isDue('2.28.9', '2.29.0')).toBe(false);
    expect(isDue('2.29.0', '2.29.0')).toBe(true);
    expect(isDue('2.100.0', '2.29.0')).toBe(true);
  });

  it('fails on a label the app does not have', () => {
    expect(() => labels('Select {no.such.key}.')).toThrow(/no\.such\.key/);
  });

  it('catches a selector that only works in English', () => {
    const steps = text => ({ ...pages[0], tasks: [{ title: 'Save', steps: [{ text: 'Save it.', do: [{ selector: `button:has-text("${text}")` }] }] }] });
    expect(lint(steps('Save')).join()).toMatch(/common\.save/);
    expect(lint(steps('{common.save}'))).toEqual([]);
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

  it('puts the pages of every language in the release commit', () => {
    // git matches a pathspec with a star against whole paths: 'website/*/help' finds no file.
    expect(readFileSync('scripts/bump-version.sh', 'utf8')).toContain("add -A -- website/help 'website/*/help/*'");
  });
});
