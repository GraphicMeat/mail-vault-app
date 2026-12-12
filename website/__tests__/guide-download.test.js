// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');
const LOCALES = ['', 'de', 'fr', 'es', 'it', 'ja', 'ko', 'zh', 'pt-br'];
const pages = dir => LOCALES.flatMap(locale => readdirSync(path.join(ROOT, locale, dir))
  .filter(file => file.endsWith('.html'))
  .map(file => path.join(locale, dir, file)));
const read = page => readFileSync(path.join(ROOT, page), 'utf8');
const textLength = html => html
  .replace(/<(script|style)\b[\s\S]*?<\/\1>/g, '')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ').trim().length;

describe('guide download links', () => {
  it.each(pages('guides'))('%s links to the download in the first quarter of its text', page => {
    const html = read(page);
    const main = html.slice(html.search(/<h1/), html.search(/<footer/));
    const link = main.search(/<a\b[^>]*href="[^"]*(?:#download|get-started\.html)/);
    expect(link).toBeGreaterThan(-1);
    expect(textLength(main.slice(0, link)) / textLength(main)).toBeLessThan(0.25);
  });

  // A bare GitHub button skips the download page, so the download is never counted.
  it.each([...pages('guides'), ...pages('compare'), ...pages('features'), ...LOCALES.map(l => path.join(l, 'use-cases.html'))])(
    '%s has no untracked GitHub release button', page => {
      expect(read(page)).not.toMatch(/<a href="[^"]*\/releases\/latest"[^>]*lamp-bg/);
    });
});
