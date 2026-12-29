// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { LOCALES } from '../i18n/i18n.mjs';
import { premiumPages } from '../i18n/premium-pages.mjs';
import { PREMIUM_FEATURES } from '../../src/data/premiumFeatures.js';
import { premiumFeatureUrl } from '../../src/services/premiumFeatureUrl.js';

const root = resolve(import.meta.dirname, '..');
const pages = premiumPages(LOCALES);

it('are the ones built from the pricing pages (cd website && node i18n/i18n.mjs build)', () => {
  expect(Object.keys(pages)).toHaveLength(9);
  for (const [rel, html] of Object.entries(pages)) {
    expect(existsSync(resolve(root, rel)) && readFileSync(resolve(root, rel), 'utf8') === html, rel).toBe(true);
  }
});

it('the app\'s link of every released feature lands on its section', () => {
  const pending = PREMIUM_FEATURES.filter((f) => f.releasedAfter).map((f) => f.id);
  for (const lang of ['en', ...LOCALES.map((l) => l.app)]) {
    for (const f of PREMIUM_FEATURES) {
      const url = new URL(premiumFeatureUrl(f.id, lang));
      const page = pages[url.pathname.slice(1)];
      expect(page, `${lang} ${url}`).toBeTruthy();
      if (!pending.includes(f.id)) expect(page, `${lang} ${f.id}`).toContain(`<section id="${url.hash.slice(1)}">`);
    }
  }
});

// The App Store builds link here: Apple allows no price, no way to buy and no page that leads to one.
it('sell nothing and lead nowhere', () => {
  for (const [rel, html] of Object.entries(pages)) {
    const { body } = new DOMParser().parseFromString(html, 'text/html');
    expect(body.querySelectorAll('a, button, form, iframe'), rel).toHaveLength(0);
    expect(body.textContent, rel).not.toMatch(/[$€£¥₩]\s?\d|\d\s?[€円원]|Stripe/);
    expect(html, rel).toContain('noindex');
    for (const img of body.querySelectorAll('section img')) {
      expect(img.alt, rel).toBeTruthy();
      expect(img.dataset.mailvaultVersion, rel).toBeTruthy();
      expect(existsSync(resolve(root, `.${img.getAttribute('src')}`)), img.getAttribute('src')).toBe(true);
    }
  }
});
