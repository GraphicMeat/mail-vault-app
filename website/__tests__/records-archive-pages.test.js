import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JSDOM } from 'jsdom';

const root = resolve('website');
const slug = 'blog/tamper-evident-email-archive.html';
const faq = 'faq/backup-and-restore.html';
const answers = ['records-archive', 'prove-archive-unchanged', 'encrypt-records-archive', 'export-for-auditor'];
const locales = { de: 'de', fr: 'fr', es: 'es', it: 'it', ja: 'ja', ko: 'ko', zh: 'zh-Hans', 'pt-br': 'pt-BR' };
const read = (...parts) => new JSDOM(readFileSync(resolve(root, ...parts), 'utf8')).window.document;
const flat = (el) => el.textContent.replace(/\s+/g, ' ').trim();
const parts = 'h1, h2, .mv-lead, .prose p, .prose li, p, li, figcaption, td, th';
const app = (locale) => JSON.parse(readFileSync(resolve('src/i18n/locales', `${locale}.json`), 'utf8'));
// Every label the texts tell the reader to look for.
const LABELS = ['settings.mode.showAdvanced', 'settings.tab.backup', 'settings.backup.backupSchedule', 'settings.backup.mode.archive', 'records.title',
  'records.keep', 'records.enableDo', 'records.years', 'records.hold', 'records.stamping', 'records.check', 'records.log.show', 'records.log.save', 'records.passwordDo', 'records.export.open', 'records.export.find'];

const scopes = [['article', slug, (page) => [page.querySelector('.prose').closest('article')]], ['FAQ', faq, (page) => answers.map((id) => page.getElementById(id))]];

describe.each(scopes)('records archive %s', (name, file, pick) => {
  it('is fully translated, with screenshots in the same language', () => {
    const english = pick(read(file)).flatMap((el) => [...el.querySelectorAll(parts)].map(flat));
    for (const locale of Object.keys(locales)) {
      const found = pick(read(locale, file));
      const text = found.flatMap((el) => [...el.querySelectorAll(parts)].map(flat));
      expect(text.length, locale).toBe(english.length);
      expect(text.filter((line) => line.length > 25 && english.includes(line)), locale).toEqual([]);
      const shots = found.flatMap((el) => [...el.querySelectorAll('figure img')].map((img) => img.getAttribute('src')));
      expect(shots.length).toBeGreaterThan(0);
      for (const src of shots) {
        expect(src.startsWith(`/screenshots/${locale}/`), src).toBe(true);
        expect(existsSync(resolve(root, src.slice(1))), src).toBe(true);
      }
    }
  });

  it('no longer says that it is still to come', () => {
    for (const el of pick(read(file))) expect(flat(el)).not.toMatch(/next (MailVault )?version|planned for/);
  });
});

it('names each control as the app does, in every language', () => {
  for (const [folder, locale] of [['', 'en'], ...Object.entries(locales)]) {
    const text = flat(read(folder, slug).querySelector('main'));
    const words = app(locale);
    for (const key of LABELS) expect(text, `${locale} ${key}`).toContain(words[key].replace(/'/g, '’'));
  }
});

it('is listed in the blog index, the sitemap and llms.txt', () => {
  for (const file of ['blog.html', 'sitemap.xml', 'llms.txt']) expect(readFileSync(resolve(root, file), 'utf8'), file).toContain(`/${slug}`);
});

it('repeats each answer in the structured data', () => {
  const page = read(faq);
  const data = [...page.querySelectorAll('script[type="application/ld+json"]')].map((el) => JSON.parse(el.textContent)).find((d) => d['@type'] === 'FAQPage');
  for (const id of answers) expect(data.mainEntity.map((q) => q.name)).toContain(flat(page.getElementById(id).querySelector('h2')));
});

it('promises no more than the archive keeps', () => {
  const text = flat(read(slug).querySelector('main'));
  expect(text).toContain('MailVault is not certified');
  expect(text).toContain('can still delete files');
});
