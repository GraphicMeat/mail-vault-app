/**
 * The website says what the app does. Each rule here was broken once: a page kept an old
 * label, denied a feature that had shipped, or offered an app that is not out yet.
 */
import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync, readdirSync } from 'node:fs';
import { LANGUAGES, STORES_LIVE, loadHelp, renderHub } from '../../scripts/build-help.mjs';

const read = (file) => readFileSync(file, 'utf8');
const en = JSON.parse(read('src/i18n/locales/en.json'));
const english = ['', 'faq/', 'guides/', 'blog/', 'compare/'].flatMap((dir) => readdirSync(`website/${dir}`)
  .filter((f) => f.endsWith('.html') && f !== 'changelog.html').map((f) => `website/${dir}${f}`));

// A picture's description names what an older version showed.
const words = (file) => read(file).replace(/ (?:alt|aria-label|title|content)="[^"]*"/g, '');
const pagesWith = (pattern) => english.filter((file) => pattern.test(words(file)));

describe('labels on the website are the ones in the app', () => {
  it('names the download modes as Settings does', () => {
    expect(pagesWith(/(?<!search )\bindex only\b/i)).toEqual([]);
    for (const file of ['website/faq/storage-and-vault.html', 'website/guides/free-up-email-storage.html', 'website/blog/offline-email-search-for-mac.html']) {
      expect(read(file), file).toContain(en['settings.storage.modeIndexOnly']);
      expect(read(file), file).toContain('Keep everything (Hoarder');
    }
    expect(en['settings.storage.modeHoarder']).toBe('Keep everything (Hoarder)');
  });

  it('names the commands that remove a vault copy and clean up', () => {
    expect(pagesWith(/<strong>Unarchive<\/strong>/)).toEqual([]);
    expect(read('website/guides/free-up-space-hotmail-outlook-com.html')).toContain(`<strong>${en['rowMenu.unarchive']}</strong>`);
    expect(read('website/ai-setup.html')).toContain(en['settings.cleanup.archiveAction']);
  });
});

describe('claims about MailVault', () => {
  it('does not deny what Premium does', () => {
    expect(pagesWith(/no PST import|has no retention policies|no retention policies(?: and|,) (?:no )?legal hold/i)).toEqual([]);
  });

  it('calls the app a mail client, not a basic one', () => {
    expect(pagesWith(/Basic &mdash; read, reply, compose|MailVault is not a full replacement/)).toEqual([]);
  });

  it('says how a plan bought from the app gets into it: nothing turns it on by itself', () => {
    const signIn = en['settings.billing.signPremium'];
    expect(read('website/help/premium.html').match(/Pay there.*?<\/li>/s)[0]).toContain(signIn);
    expect(read('website/billing-success.html').match(/data-welcome-app hidden>([^<]*)/)[1]).toContain(signIn);
  });

  it('offers no phone app before the stores have it', () => {
    if (STORES_LIVE) return;
    for (const dir of ['', ...LANGUAGES]) for (const { slug, platforms } of loadHelp().pages) {
      const facts = read(`website/${dir && dir + '/'}help/${slug}.html`).match(/<dl class="hp-facts">.*?<\/dl>/s)[0];
      if (!platforms.includes('iPhone')) continue;
      expect(facts, `${dir} ${slug}`).not.toContain('Mac App Store');
      expect(facts, `${dir} ${slug}`).not.toMatch(/Linux, iPhone/);
    }
    expect(read('website/help/search.html')).toContain('iPhone and Android: coming soon');
    expect(read('website/help/phone-setup.html')).toContain('The phone app is coming soon.');
    expect(read('website/help/premium.html')).toContain('The phone apps and the Mac App Store version are coming soon.');
    expect(read('website/privacy.html')).toContain('These apps are not in the App Store or on Google Play yet.');
    expect(read('website/faq/getting-started.html').match(/The phone app is coming soon\./g)).toHaveLength(2);
  });
});

describe('help search', () => {
  const found = (text) => {
    const { window } = new JSDOM(`<body>${renderHub().match(/<main[\s\S]*<\/main>/)[0]}</body>`, { runScripts: 'outside-only' });
    window.eval(read('website/assets/help-pages.js'));
    const field = window.document.querySelector('.hp-search input');
    field.value = text;
    field.dispatchEvent(new window.Event('input'));
    return [...window.document.querySelectorAll('.hp-sections li')].filter((row) => !row.hidden).map((row) => row.querySelector('a').getAttribute('href'));
  };

  it.each([['tags', 'tags'], ['signatures', 'signatures'], ['views', 'views'], ['shortcuts', 'keyboard-shortcuts'],
    ['drafts', 'compose'], ['alias', 'signatures'], ['spam', 'quick-actions'], ['login', 'add-account'], ['password', 'add-account']])('%s finds %s', (text, slug) => {
    expect(found(text)).toContain(`/help/${slug}.html`);
  });
});
