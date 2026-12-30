import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';

const root = resolve('website');
const slugs = [
  'unplug-email-backup-drive.html',
  'deleted-gmail-emails-stay-in-archive.html',
  'free-up-mac-space-email-archive.html',
  'open-email-archive-without-mailvault.html',
];
const locales = ['de', 'fr', 'es', 'it', 'ja', 'ko', 'zh', 'pt-br'];
const read = (...parts) => new JSDOM(readFileSync(resolve(root, ...parts), 'utf8')).window.document;
const blocks = (document) => [...document.querySelectorAll('article h1, article .mv-lead, article .prose h2, article .prose p, article .prose li, article .prose td, article .prose th, article figcaption')]
  .map((el) => el.textContent.replace(/\s+/g, ' ').trim());

describe.each(slugs)('email archive question: %s', (slug) => {
  it('is listed in the blog index, the sitemap and llms.txt', () => {
    for (const file of ['blog.html', 'sitemap.xml', 'llms.txt']) {
      expect(readFileSync(resolve(root, file), 'utf8'), file).toContain(`/blog/${slug}`);
    }
  });

  it('is fully translated, with screenshots in the same language', () => {
    const english = blocks(read('blog', slug));
    for (const locale of locales) {
      const page = read(locale, 'blog', slug);
      const localized = blocks(page);
      expect(localized.length, locale).toBe(english.length);
      expect(localized.filter((text) => text.length > 25 && english.includes(text)), locale).toEqual([]);
      const shots = [...page.querySelectorAll('article figure img')].map((img) => img.getAttribute('src'));
      expect(shots.length).toBeGreaterThan(0);
      for (const src of shots) {
        expect(src.startsWith(`/screenshots/${locale}/`), src).toBe(true);
        expect(existsSync(resolve(root, src.slice(1))), src).toBe(true);
      }
    }
  });
});

it('says what happens while the drive is away, in 2.28 and in the next version', () => {
  const text = read('blog', slugs[0]).querySelector('article').textContent.replace(/\s+/g, ' ');
  expect(text).toContain('Version 2.28 waits.');
  expect(text).toContain('The next version goes on without the drive.');
});

it('describes archive mode as coming with the next version', () => {
  const text = (slug) => read('blog', slug).querySelector('article').textContent.replace(/\s+/g, ' ');
  expect(text(slugs[2])).toContain('Way 3, from the next version: archive mode');
  expect(text(slugs[0])).toContain('Archive mode waits.');
  expect(text(slugs[1])).toContain('From the next version on, archive mode is the exception.');
});
