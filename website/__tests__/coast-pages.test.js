import { expect, it } from 'vitest';
import { load } from 'cheerio';
import { readFileSync } from 'node:fs';
import { render } from '../../scripts/build-coast.mjs';
import { prepare } from '../../scripts/prepare-home-test.mjs';

it.each(['help/index.html','de/help/views.html','blog.html','features.html','de/features.html','guides.html','faq.html','guides/backup-email-linux.html',
  'de/blog.html','ja/faq.html','pricing.html','get-started.html','billing-success.html'])(
  'keeps %s in the editorial site without altering the source', file => {
    const language = file.match(/^(de|ja)\//)?.[1] || 'en';
    const html = render(file,language);
    const $ = load(html);
    expect($('meta[name=robots]').attr('content')).toContain('noindex');
    expect($('.coast-head .mv-language a[hreflang]')).toHaveLength(9);
    expect($('.coast-foot .brand')).toHaveLength(1);
    expect($('.coast-head .brand').attr('href')).toBe(language === 'en' ? '/b/' : '/b/'+language+'/');
    expect($('script[src^="/gm.js"]').attr('data-tag')).toBe('coast-b');
    expect(prepare(html,'b/'+file,'coast-v1')).toContain('window.mvHomeTest');
    const hrefs = $('a[href]').map((_,el)=>el.attribs.href).get();
    expect(hrefs.filter(href=>href.startsWith('/') && href.includes('.html') && !href.startsWith('/b/'))).toEqual([]);
    if (file.endsWith('blog.html')) expect($('#help-directory section').first().attr('id')).toBe('articles');
    if (file === 'guides.html') expect($('#guides .mv-help-row a')).toHaveLength(28);
    if (file === 'pricing.html') expect($('[data-web-checkout]').attr('action')).toBe('/api/billing/checkout-session');
    const source = file === 'guides.html' ? 'docs.html' : file;
    expect(readFileSync('website/'+source,'utf8')).not.toContain('data-variant="b"');
  });

it.each(['en','fr','de','it','es','ja','ko','zh','pt-br'])(
  'keeps every %s entry reachable through one topic without search', language => {
    const dir = language === 'en' ? '' : language+'/';
    for (const [file,source,selector] of [
      ['guides.html','docs.html','#guides tbody a'],
      ['blog.html','blog.html','#articles tbody a'],
      ['faq.html','faq.html','#questions .mv-faq-q a'],
    ]) {
      const original = load(readFileSync('website/'+dir+source,'utf8'));
      const $ = load(render(dir+file,language));
      const expected = original(selector).map((_,a) => {
        const url = new URL(a.attribs.href, 'https://mailvaultapp.com/'+dir+source);
        return '/b'+url.pathname+url.hash;
      }).get();
      const links = $('.topic-list .mv-help-row a').map((_,a)=>a.attribs.href).get();
      expect(links.sort()).toEqual(expected.sort());
      expect($('#topic-other')).toHaveLength(0);
      expect($('#topics a').length).toBeGreaterThan(5);
      $('#topics a').each((_,a) => {
        const group = $(a.attribs.href);
        expect(group).toHaveLength(1);
        expect(group.find('.mv-help-row').length).toBe(Number($(a).find('span').text()));
      });
    }
  });

it('shows publication dates newest first and keeps topic browsing available', () => {
  const $ = load(render('blog.html','en'));
  const dates = $('#articles li time').map((_,el)=>el.attribs.datetime).get();
  expect(dates.length).toBeGreaterThan(60);
  expect(dates).toEqual([...dates].sort().reverse());
  expect($('#articles .mv-help-group').last().attr('id')).toBe('topic-undated');
  expect($('#topic-undated a[href*="local-email-storage-vs-cloud-email"]')).toHaveLength(1);
  expect($('.blog-order a').last().attr('href')).toBe('/b/blog-topics.html');
  const topic = load(render('blog-topics.html','en'));
  const links = doc => doc('#articles li a').map((_,a)=>a.attribs.href).get().sort();
  expect(links($)).toEqual(links(topic));
  expect(topic('#topic-security')).toHaveLength(1);
});

it('preserves feature anchors, capabilities and screenshots in five groups', () => {
  const source = load(readFileSync('website/features.html','utf8'));
  const $ = load(render('features.html','en'));
  expect($('.feature-group')).toHaveLength(5);
  for(const section of source('.mv-feature-content section')){
    const target = $('#'+section.attribs.id);
    expect(target.is('details')).toBe(true);
    expect(target.find('li')).toHaveLength(source(section).find('li').length);
    expect(target.find('picture')).toHaveLength(source(section).find('picture').length);
  }
  expect($('.feature-intro').text()).toContain('Manual backups are free');
  expect($('script[src*="features-page.js"]')).toHaveLength(0);
});

it('explains optional Premium alongside the download and distinguishes backup types', () => {
  const $ = load(readFileSync('website/b/index.html', 'utf8'));
  expect($('.hero .fine strong').text()).toBe('Free to use. Premium is optional.');
  expect($('details').text()).toContain('back up your mail manually');
  expect($('details').text()).toContain('Premium adds scheduled backups');
});

it('keeps the active language, article and editorial variant when switching languages', () => {
  const $ = load(render('de/guides/backup-email-linux.html','de'));
  const picker = $('.coast-head details.mv-language');
  expect(picker.find('summary .mv-language-name').text()).toBe('Deutsch');
  expect(picker.find('a[aria-current=page]').attr('hreflang')).toBe('de');
  expect(picker.find('a[hreflang="zh-Hans"]').attr('href')).toBe('/b/zh/guides/backup-email-linux.html');
  expect(picker.find('a[hreflang=en]').attr('href')).toBe('/b/guides/backup-email-linux.html');
});

import { publish } from '../../scripts/publish-blue.mjs';
it.each(['index.html','de/pricing.html','fr/blog.html','thank-you.html'])('publishes %s at the canonical URL', file => {
  const read = path => readFileSync('website/'+path,'utf8');
  const source = file === 'thank-you.html' ? 'install.html' : file;
  const html = ['index.html','install.html'].includes(source) ? read('b/'+source) : render(source,file.slice(0,2));
  const $ = load(publish(html,'b/'+source,read(file)));
  expect($('html[data-live-blue]')).toHaveLength(1);
  expect($('script[data-tag="blue-live-v1"][data-attribution]')).toHaveLength(1);
  expect($('a[href^="/b/"],form[action^="/b/"]')).toHaveLength(0);
  expect($('link[rel="alternate"][hreflang]').length).toBeGreaterThan(1);
  // Safari's Adaptive Dark Mode recolours a page that does not say this, and leaves the light pictures.
  expect($('meta[name="color-scheme"]').attr('content')).toBe('light only');
  expect($('meta[name=robots]').attr('content')).toBe(load(read(file))('meta[name=robots]').attr('content'));
  if (file === 'index.html' || file.includes('pricing')) {
    expect($('form[data-web-checkout] input[name=home_test]').first().val()).toBe('blue-live-v1');
  }
});

it.each(['b/index.html','b/install.html'])('%s keeps its own styles, without the old site\'s resets', file => {
  const $ = load(readFileSync('website/'+file,'utf8'));
  expect($('body').attr('class') || '').not.toContain('mv-site');
  expect($('link[href*="/assets/english-"]')).toHaveLength(0);
  expect($('.skip[href="#main"]')).toHaveLength(1);
});

it('leaves the Blue pages alone when a release restyles the English pages', () => {
  expect(readFileSync('scripts/style-english-pages.py','utf8')).toContain("root/'b' in p.parents");
});

it('styles the changelog without a third-party script', () => {
  for (const file of ['website/changelog.html','scripts/generate-changelog.cjs']) {
    const text = readFileSync(file,'utf8');
    expect(text).not.toContain('cdn.tailwindcss.com');
    expect(text).toContain('/assets/tailwind.css');
  }
});

it.each(['privacy.html','terms.html'])('%s has a contact link that leads somewhere', file => {
  const text = readFileSync('website/'+file,'utf8');
  expect(text).not.toContain('/#contact');
  expect(text).toContain('href="https://graphicmeat.com/contact"');
});

it.each([['en','','Help'],['de','de/','Hilfe'],['fr','fr/','Aide'],['it','it/','Guida'],['es','es/','Ayuda'],['ja','ja/','ヘルプ'],['ko','ko/','도움말'],['zh','zh/','帮助'],['pt-br','pt-br/','Ajuda']])(
  'links the step-by-step help from the %s header', (language, dir, label) => {
    const help = load(render(dir+'help/views.html',language))('#links a[href="/b/'+dir+'help/"]');
    expect(help.text()).toBe(label);
    expect(help.attr('aria-current')).toBeTruthy();
    expect(load(render(dir+'faq.html',language))('#links a[href="/b/'+dir+'help/"]').attr('aria-current')).toBeUndefined();
  });

it('links the step-by-step help from the English home header', () => {
  expect(load(readFileSync('website/b/index.html','utf8'))('#links a[href="/b/help/"]').text()).toBe('Help');
});
