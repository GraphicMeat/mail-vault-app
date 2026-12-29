import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';

const root = resolve('website');
const slug = 'email-archiving-for-pharmacies.html';
const locales = ['de', 'fr', 'es', 'it', 'ja', 'ko', 'zh', 'pt-br'];
const read = (...parts) => new JSDOM(readFileSync(resolve(root, ...parts), 'utf8')).window.document;
const blocks = (document) => [...document.querySelectorAll('article h1, article .prose p, article .prose li, article .prose td:not(:has(> a:only-child)), article .prose th')]
  .map((el) => el.textContent.replace(/\s+/g, ' ').trim());

describe('pharmacy email archiving article', () => {
  it('is listed in the blog index, the sitemap and llms.txt', () => {
    for (const file of ['blog.html', 'sitemap.xml', 'llms.txt']) {
      expect(readFileSync(resolve(root, file), 'utf8'), file).toContain(`/blog/${slug}`);
    }
  });

  it('gives an official source for every retention period', () => {
    const rows = [...read('blog', slug).querySelectorAll('article tbody tr')];
    expect(rows.length).toBeGreaterThan(5);
    for (const row of rows) expect(row.querySelector('a[href^="https://"]'), row.textContent).not.toBeNull();
  });

  it('is fully translated in every locale', () => {
    const english = blocks(read('blog', slug));
    for (const locale of locales) {
      const localized = blocks(read(locale, 'blog', slug));
      expect(localized.length, locale).toBe(english.length);
      expect(localized.filter((text) => text.length > 25 && english.includes(text)), locale).toEqual([]);
    }
  });
});
